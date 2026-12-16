import { SKILL_NAME, isRecord, type PlanItem } from "@autopilot/core";
import type { EventInput, Events } from "../emit";
import { limitOf, rateLimitOf, type PlanLimit, type RateLimit } from "../limits";
import type { RunLog } from "../log";

/**
 * Turns what Claude Code prints with `--output-format stream-json` into the live run
 * screen's events, as it prints it.
 *
 * Claude Code prints one JSON message per line: what the model said, each tool it called,
 * and each tool's result. Every event here is built from those, never copied from them:
 *
 * - a file read, a search, a list of files: what was asked, never what came back;
 * - an edit: the file's path and how many lines it added and removed, never its content;
 * - a command: the command, and when it failed, the last lines of its output. A command
 *   that only searches (rg, grep, find) shows as a search, one that only reads (cat, ls) as a
 *   read: Claude Code 2.1 has no search tools of its own and searches with commands;
 * - what Claude said between steps, as a note;
 * - its checklist, whole, each time it changes: written as text (the prompt asks for "- [ ]"
 *   and "- [x]" lines; see CHECKLIST_RULE), or kept with the TodoWrite tool where a version
 *   of Claude Code offers it. 2.1.337 does not.
 *
 * Everything the agent prints is untrusted: it is only ever text on the screen. Each text
 * passes through RunEvents, which takes the run's credentials out and cuts it to size. A
 * command's output is cut here first, by the run log, so no credential is cut in two.
 *
 * A command that takes a while shows when it starts, so the screen is not still for
 * minutes, and again when it ends. A quick one shows once, when it is done.
 */

/** A command still running after this long is shown before it ends. */
export const SLOW_COMMAND_MS = 4_000;
/** The lines of a failed command's output that are shown, from its end. */
const OUTPUT_LINES = 20;
const OUTPUT_CHARS = 3_000;
/** A line longer than this is skipped, not read: no message the screen needs is that long. */
const MAX_LINE_BYTES = 8_000_000;

export interface StreamTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const NODE_TIMERS: StreamTimers = {
  set: (run, ms) => {
    const timer = setTimeout(run, ms);
    // A command's timer never keeps the worker alive.
    timer.unref();
    return timer;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface ClaudeStreamOptions {
  events: Events;
  log: RunLog;
  /** Where Claude Code runs. Paths under it are shown relative to it. */
  cwd: string;
  /** The now bar's words while no step of its own says more. */
  doing?: string;
  now?: () => number;
  timers?: StreamTimers;
  /**
   * Called once, when the result comes: Claude Code has finished its work. A session closes
   * Claude Code's input then, which ends it (see runClaude).
   */
  onResult?: () => void;
  /**
   * Called instead, each time a turn ends at the Claude plan's usage limit (limits.ts): Claude
   * Code is still there, and a session tells it to carry on once the limit resets. Without it,
   * such a turn is a result like any other.
   */
  onLimit?: (limit: PlanLimit) => void;
  /** Each message as it is read, before anything else is done with it: what it used is counted from them (usage.ts). */
  onMessage?: (message: unknown) => void;
}

/** How the result's line starts: Claude Code prints its type first. A line too long to read is still known by it. */
const RESULT_START = Buffer.from('{"type":"result"');
/** The tools of the session's own MCP server: the session shows its asks and answers itself. */
const SESSION_TOOL = /^mcp__autopilot__/;

interface Call {
  name: string;
  input: Record<string, unknown>;
  startedAt: number;
  /** Shown already, when it started. */
  shown: boolean;
  /** The id its start and its end share on the screen, once it is shown: "c1", "c2"… */
  ref?: string;
  timer?: unknown;
}

interface Outcome {
  error: boolean;
  text: string;
  /** What Claude Code adds about a tool's result, when it does: an edit's patch, for one. */
  extra?: Record<string, unknown>;
}

export class ClaudeStream {
  private parts: Buffer[] = [];
  private size = 0;
  private skipping = false;
  private over = false;
  /** The start of the line being read, to know a result line that is too long to read. */
  private lineStart = Buffer.alloc(0);
  private resulted = false;
  /** The plan's state, as Claude Code last gave it. */
  private rateLimit: RateLimit | null = null;
  private readonly calls = new Map<string, Call>();
  private planned = false;
  /** How many commands have been shown while they ran: their ids count from 1. */
  private shownCalls = 0;
  /** What the checklist says is under way. */
  private planDoing = "";
  private readonly now: () => number;
  private readonly timers: StreamTimers;

  constructor(private readonly options: ClaudeStreamOptions) {
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? NODE_TIMERS;
  }

  /** Takes the next piece of standard output, wherever its lines begin and end. */
  push(chunk: Buffer): void {
    if (this.over) return;
    let start = 0;
    for (let end = chunk.indexOf(0x0a, start); end !== -1; end = chunk.indexOf(0x0a, start)) {
      this.take(chunk.subarray(start, end));
      this.line();
      start = end + 1;
    }
    if (start < chunk.length) this.take(chunk.subarray(start));
  }

  /** Claude Code has exited. A command it left running is shown as not finished. */
  end(): void {
    if (this.over) return;
    if (this.size > 0) this.line();
    this.over = true;
    for (const call of this.calls.values()) {
      this.timers.clear(call.timer);
      if (call.name === "Bash") {
        const { kind, title, code } = this.command(call.input);
        this.emit({ kind, title, meta: "did not finish", ...(call.shown || kind === "read" ? {} : { code }), ...ref(call) });
      }
    }
    this.calls.clear();
  }

  private take(piece: Buffer): void {
    if (this.lineStart.length < RESULT_START.length) {
      this.lineStart = Buffer.concat([this.lineStart, piece.subarray(0, RESULT_START.length - this.lineStart.length)]);
    }
    if (this.skipping) return;
    if (this.size + piece.length > MAX_LINE_BYTES) {
      this.skipping = true;
      this.parts = [];
      this.size = 0;
      return;
    }
    this.parts.push(piece);
    this.size += piece.length;
  }

  private line(): void {
    const skipped = this.skipping;
    const bytes = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts);
    const resultLine = this.lineStart.equals(RESULT_START);
    this.parts = [];
    this.size = 0;
    this.skipping = false;
    this.lineStart = Buffer.alloc(0);
    if (skipped) {
      if (resultLine) this.result();
      return;
    }
    if (bytes.length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(bytes.toString("utf8"));
    } catch {
      // A line that is not JSON is not a message: Claude Code prints nothing else on purpose.
      return;
    }
    try {
      this.options.onMessage?.(message);
    } catch {
      // What the listener does with it is its own affair.
    }
    try {
      this.read(message);
    } catch {
      // One odd message costs its own event, never the stream.
    }
  }

  /** The result has come: said once. */
  private result(): void {
    if (this.resulted) return;
    this.resulted = true;
    try {
      this.options.onResult?.();
    } catch {
      // What the listener does with it is its own affair.
    }
  }

  private read(message: unknown): void {
    const rateLimit = rateLimitOf(message);
    if (rateLimit) {
      this.rateLimit = rateLimit;
      return;
    }
    if (isRecord(message) && message.type === "result") {
      // The plan's state belongs to the turn it came in: a later turn that ends in an error
      // before Claude Code says the plan's state again is not taken for the limit once more.
      const last = this.rateLimit;
      this.rateLimit = null;
      const limit = this.options.onLimit ? limitOf(message, last) : null;
      if (limit) {
        try {
          this.options.onLimit?.(limit);
        } catch {
          // What the listener does with it is its own affair.
        }
        return;
      }
      this.result();
      return;
    }
    if (!isRecord(message) || !isRecord(message.message)) return;
    const content = message.message.content;
    if (!Array.isArray(content)) return;
    if (message.type === "assistant") {
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") this.said(block.text);
        if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          this.started(block.id, block.name, isRecord(block.input) ? block.input : {});
        }
      }
    } else if (message.type === "user") {
      const results = content.filter(
        (block): block is Record<string, unknown> =>
          isRecord(block) && block.type === "tool_result" && typeof block.tool_use_id === "string",
      );
      // Claude Code says more about a result beside the message. It belongs to the message's
      // one result, so it is read only when there is exactly one.
      const extra =
        results.length === 1 && isRecord(message.tool_use_result) ? message.tool_use_result : undefined;
      for (const block of results) {
        this.finished(block.tool_use_id as string, {
          error: block.is_error === true,
          text: resultText(block.content),
          extra,
        });
      }
    }
  }

  private said(said: string): void {
    const items: PlanItem[] = [];
    const rest: string[] = [];
    for (const line of said.split("\n")) {
      const step = CHECK_LINE.exec(line);
      if (step) items.push({ text: step[2]!, status: step[1] === " " ? "todo" : "done" });
      else rest.push(line);
    }
    const note = rest.join("\n").trim();
    if (note) this.emit({ kind: "note", title: "Claude", note });
    if (items.length > 0) {
      // The first step not done is the one under way.
      const next = items.find((item) => item.status === "todo");
      if (next) next.status = "active";
      this.showPlan(items, next?.text);
    }
  }

  private started(id: string, name: string, input: Record<string, unknown>): void {
    if (name === "TodoWrite") {
      this.plan(input);
      return;
    }
    // The report Claude Code hands back at the end, where it comes as a tool call: the run's
    // own next step says what happens with it.
    if (/^structured_?output$/i.test(name)) return;
    // Looking up a tool's description is not a step of the work.
    if (name === "ToolSearch") return;
    // The session says its own asks and answers, with what was asked.
    if (SESSION_TOOL.test(name)) return;
    const call: Call = { name, input, startedAt: this.now(), shown: false };
    this.calls.set(id, call);
    if (name === "Skill") {
      // A skill of the repository's, such as its way of working a ticket: the screen names it.
      call.shown = true;
      const skill = skillOf(input);
      this.emit({
        kind: "run",
        title: skill ? `Using the ${skill} skill` : "Using a skill",
        ...(skill ? { skill } : {}),
      });
    } else if (name === "Bash") {
      call.timer = this.timers.set(() => this.slow(id), SLOW_COMMAND_MS);
    } else if (name === "Task" || name === "Agent") {
      call.shown = true;
      const what = text(input.description) || "a part of the work";
      this.emit({ kind: "run", title: `Handed ${what} to a helper agent`, doing: sentence(what) });
    }
  }

  /** A command still running: shown now, and again when it ends. */
  private slow(id: string): void {
    const call = this.calls.get(id);
    if (this.over || !call || call.shown) return;
    call.shown = true;
    call.ref = `c${++this.shownCalls}`;
    const { kind, title, code, doing } = this.command(call.input);
    this.emit({ kind, title, meta: "running", ...(kind === "read" ? {} : { code }), doing, call: call.ref });
  }

  private finished(id: string, outcome: Outcome): void {
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    this.timers.clear(call.timer);
    const { name, input } = call;
    const failed = outcome.error;
    switch (name) {
      case "Bash":
        this.ranCommand(call, outcome);
        return;
      case "Read":
      case "NotebookRead": {
        const file = this.path(input.file_path ?? input.notebook_path);
        const lines = range(input.offset, input.limit);
        this.emit(
          failed
            ? { kind: "read", title: `Could not read ${file}`, ...failure(outcome) }
            : { kind: "read", title: `Read ${file}`, ...(lines ? { meta: lines } : {}) },
        );
        return;
      }
      case "LS":
        this.emit({ kind: "read", title: `Listed ${this.path(input.path)}`, ...(failed ? failure(outcome) : {}) });
        return;
      case "Grep": {
        const pattern = text(input.pattern);
        const where = input.path === undefined ? "" : ` in ${this.path(input.path)}`;
        this.emit({
          kind: "search",
          title: `Searched for ${quoted(pattern)}${where}`,
          ...(failed ? failure(outcome) : { meta: found(outcome.text) }),
        });
        return;
      }
      case "Glob":
        this.emit({
          kind: "search",
          title: `Looked for files named ${text(input.pattern)}`,
          ...(failed ? failure(outcome) : { meta: found(outcome.text) }),
        });
        return;
      case "WebSearch":
        this.emit({ kind: "search", title: `Searched the web for ${quoted(text(input.query))}`, ...(failed ? failure(outcome) : {}) });
        return;
      case "WebFetch":
        this.emit({ kind: "read", title: `Read ${text(input.url) || "a web page"}`, ...(failed ? failure(outcome) : {}) });
        return;
      case "Edit":
      case "MultiEdit":
      case "Write":
      case "NotebookEdit":
        this.edited(call, outcome);
        return;
      case "Task":
      case "Agent":
        if (failed) this.emit({ kind: "run", title: "The helper agent did not finish", meta: "failed", bad: true });
        return;
      case "Skill":
        if (failed) {
          const skill = skillOf(input);
          this.emit({
            kind: "run",
            title: skill ? `Could not use the ${skill} skill` : "Could not use a skill",
            ...(skill ? { skill } : {}),
            ...failure(outcome),
          });
        }
        return;
    }
    const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
    if (mcp) {
      // An MCP server was asked something. What it answered is not shown.
      this.emit({ kind: "read", title: `Asked ${mcp[1]}: ${mcp[2]}`, ...(failed ? failure(outcome) : {}) });
      return;
    }
    this.emit({ kind: "run", title: `Used ${name}`, ...(failed ? failure(outcome) : {}) });
  }

  private ranCommand(call: Call, outcome: Outcome): void {
    const { kind, title, code } = this.command(call.input);
    const took = duration(this.now() - call.startedAt);
    // grep and rg end with status 1 when they find nothing. That is an answer, not a failure.
    if (kind === "search" && outcome.error && NOTHING_FOUND.test(outcome.text.trim())) {
      this.emit({ kind, title, meta: "nothing found", ...(call.shown ? {} : { code }), ...ref(call) });
      return;
    }
    if (denied(outcome)) {
      this.emit({ kind, title, ...failure(outcome), ...(call.shown ? {} : { code }), ...ref(call) });
      return;
    }
    if (outcome.error) {
      const output = this.output(outcome.text);
      this.emit({
        kind,
        title,
        meta: call.shown ? `failed after ${took}` : "failed",
        bad: true,
        code: output ? `${code}\n${output}` : code,
        ...ref(call),
      });
    } else if (call.shown) {
      this.emit({ kind, title, meta: `finished in ${took}`, ...ref(call) });
    } else if (kind === "search") {
      this.emit({ kind, title, meta: found(outcome.text), code });
    } else if (kind === "read") {
      // What a read brought back is never shown, so neither is the command's output.
      this.emit({ kind, title, meta: took });
    } else {
      this.emit({ kind, title, meta: took, code });
    }
  }

  private edited(call: Call, outcome: Outcome): void {
    const { name, input } = call;
    const file = this.path(input.file_path ?? input.notebook_path);
    if (outcome.error) {
      // Write makes a file or replaces one whole: it did not edit one.
      const verb = name === "Write" ? "write" : "edit";
      this.emit({ kind: "edit", title: `Could not ${verb} ${file}`, ...failure(outcome) });
      return;
    }
    const counted = counts(name, input, outcome.extra);
    const verb = name === "Write" ? (outcome.extra?.type === "create" ? "Created" : "Wrote") : "Edited";
    this.emit({
      kind: "edit",
      title: `${verb} ${file}`,
      file,
      ...(counted.add === undefined ? {} : { add: counted.add }),
      ...(counted.del === undefined ? {} : { del: counted.del }),
      meta: [counted.add === undefined ? "" : `+${counted.add}`, counted.del === undefined ? "" : `−${counted.del}`]
        .filter(Boolean)
        .join(" "),
    });
  }

  /** The TodoWrite tool's list, where a version of Claude Code has the tool. */
  private plan(input: Record<string, unknown>): void {
    const todos = Array.isArray(input.todos) ? input.todos : [];
    const items: PlanItem[] = [];
    let active: string | undefined;
    for (const todo of todos) {
      if (!isRecord(todo) || typeof todo.content !== "string" || !todo.content.trim()) continue;
      const status = todo.status === "completed" ? "done" : todo.status === "in_progress" ? "active" : "todo";
      items.push({ text: todo.content.trim(), status });
      if (status === "active" && active === undefined) active = text(todo.activeForm) || todo.content.trim();
    }
    this.showPlan(items, active);
  }

  private showPlan(items: PlanItem[], active: string | undefined): void {
    if (items.length === 0 && !this.planned) return;
    const done = items.filter((item) => item.status === "done").length;
    this.planDoing = active ?? "";
    const title = !this.planned
      ? `Made a checklist of ${items.length} ${items.length === 1 ? "step" : "steps"}`
      : items.length === 0
        ? "Cleared its checklist"
        : `Updated its checklist: ${done} of ${items.length} done`;
    this.emit({ kind: "plan", title, items });
    this.planned = true;
  }

  /** What a command is called on the screen, what kind of step it is, and the command itself. */
  private command(input: Record<string, unknown>): {
    kind: "run" | "search" | "read";
    title: string;
    code: string;
    doing: string;
  } {
    const command = typeof input.command === "string" ? input.command.trim() : "";
    const first = command.split("\n")[0] ?? "";
    const said = text(input.description);
    const kind = commandKind(command);
    const verb = kind === "search" ? "Searched with" : kind === "read" ? "Looked at" : "Ran";
    return {
      kind,
      title: said ? sentence(said) : `${verb} ${first || "a command"}`,
      code: `$ ${command}`,
      doing: said ? sentence(said) : `Running ${first || "a command"}`,
    };
  }

  /** The end of a command's output, cleaned before it is cut. */
  private output(raw: string): string {
    const lines = raw.replace(/\r\n?/g, "\n").trimEnd().split("\n");
    const last = lines.slice(-OUTPUT_LINES).join("\n");
    // Cleaned whole, then cut: a credential cut in two would no longer be recognised.
    return this.options.log.cleanTail(last, OUTPUT_CHARS);
  }

  /** A path as the screen shows it: relative to the folder Claude Code works in. */
  private path(value: unknown): string {
    const given = text(value);
    if (!given) return "a file";
    const root = this.options.cwd.replace(/\/+$/, "");
    if (given === root) return ".";
    return given.startsWith(`${root}/`) ? given.slice(root.length + 1) : given;
  }

  private emit(event: EventInput): void {
    const doing = event.doing ?? (this.planDoing || this.options.doing);
    this.options.events.emit(doing === undefined ? event : { ...event, doing });
  }
}

const failedMeta = { meta: "failed", bad: true } as const;
const deniedMeta = { meta: "not allowed", bad: true } as const;

/**
 * Claude Code refused the tool before it ran: the run's settings do not allow it. Its own
 * words, in "don't ask" mode and when a permission is missing.
 */
const DENIED = /^(?:Error: )?(?:Permission to use \S+ (?:with [^]*? )?has been denied|Claude requested permissions? to )/;

const denied = (outcome: Outcome): boolean => outcome.error && DENIED.test(outcome.text.trimStart());

/** The id a shown command's end shares with its start. A command not shown has none. */
const ref = (call: Call) => (call.ref === undefined ? {} : { call: call.ref });

/** How a step that went wrong says so: refused before it ran, or failed. */
const failure = (outcome: Outcome) => (denied(outcome) ? deniedMeta : failedMeta);

/** A checklist line: "- [ ] step" or "- [x] step", as the prompt asks for. */
const CHECK_LINE = /^\s*(?:[-*+]|\d{1,2}[.)])\s+\[([ xX])\]\s+(\S.*?)\s*$/;

/** What Claude Code says of a command that ended with status 1 and printed nothing. */
const NOTHING_FOUND = /^(?:Error: )?Exit code 1$/;

const SEARCHES = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack", "fd", "find", "locate"]);
const READS = new Set(["cat", "head", "tail", "less", "more", "ls", "tree", "wc", "stat", "file", "nl", "pwd"]);
const GIT_SEARCHES = new Set(["grep", "ls-files"]);
const GIT_READS = new Set(["log", "show", "diff", "status", "blame"]);

/**
 * Whether a command only searches, only reads, or does something else, from the program it
 * starts with. A "cd somewhere &&" in front, and variables set in front, are looked past.
 * Only the screen's icon and wording depend on it.
 */
export function commandKind(command: string): "run" | "search" | "read" {
  let first = (command.trim().split("\n")[0] ?? "").trim();
  first = first.replace(/^(?:cd\s+\S+\s*(?:&&|;)\s*)+/, "");
  first = first.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "");
  const [program = "", next = ""] = first.split(/\s+/);
  const name = program.split("/").pop() ?? program;
  if (name === "git") return GIT_SEARCHES.has(next) ? "search" : GIT_READS.has(next) ? "read" : "run";
  if (SEARCHES.has(name)) return "search";
  if (READS.has(name) || (name === "sed" && /\s-n\s/.test(first))) return "read";
  return "run";
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The skill a Skill call names, when it is a name a skill can have. A leading slash is dropped. */
function skillOf(input: Record<string, unknown>): string | null {
  const named = text(input.skill) || text(input.command) || text(input.name);
  const name = named.replace(/^\//, "").split(/\s/)[0] ?? "";
  return SKILL_NAME.test(name) ? name : null;
}

const sentence = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

const quoted = (value: string): string => `“${value}”`;

/** The text of a tool's result: a string, or a list of parts of which the text ones count. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** "lines 10–60" for a read of part of a file. */
function range(offset: unknown, limit: unknown): string {
  const from = typeof offset === "number" && offset > 0 ? Math.trunc(offset) : 1;
  if (typeof limit !== "number" || limit <= 0) return from > 1 ? `from line ${from}` : "";
  return `lines ${from}–${from + Math.trunc(limit) - 1}`;
}

/** How many a search found, as Claude Code's own answer says it. */
export function found(answer: string): string {
  const said = /^Found (\d+) (file|match|line|occurrence)/i.exec(answer.trim());
  if (said) {
    const count = Number(said[1]);
    const what = said[2]!.toLowerCase();
    const plural = what === "match" ? "matches" : `${what}s`;
    return `${count} ${count === 1 ? what : plural}`;
  }
  if (/^No (files|matches) found/i.test(answer.trim())) return "nothing found";
  const lines = answer.split("\n").filter((line) => line.trim() !== "").length;
  return lines === 0 ? "nothing found" : lines === 1 ? "1 result" : `${lines} results`;
}

/** "0.4 s", "12 s", "2 min 5 s", "1 h 3 min". */
export function duration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)} s`;
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  if (minutes < 60) return rest > 0 ? `${minutes} min ${rest} s` : `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * How many lines an edit added and removed. Claude Code's own patch, when it gives one, is
 * exact. Without it the count is worked out from what was replaced and what replaced it.
 */
export function counts(
  tool: string,
  input: Record<string, unknown>,
  extra?: Record<string, unknown>,
): { add?: number; del?: number } {
  const patch = extra?.structuredPatch;
  if (Array.isArray(patch)) {
    let add = 0;
    let del = 0;
    for (const hunk of patch) {
      if (!isRecord(hunk) || !Array.isArray(hunk.lines)) continue;
      for (const line of hunk.lines) {
        if (typeof line !== "string") continue;
        if (line.startsWith("+")) add++;
        else if (line.startsWith("-")) del++;
      }
    }
    if (add > 0 || del > 0 || extra?.type !== "create") return { add, del };
  }
  if (tool === "Write") {
    const lines = lineCount(typeof input.content === "string" ? input.content : "");
    // A new file has nothing to remove. Over an old one, what it held is not known here.
    return extra?.type === "create" ? { add: lines, del: 0 } : { add: lines };
  }
  if (tool === "Edit") return lineDiff(input.old_string, input.new_string);
  if (tool === "MultiEdit" && Array.isArray(input.edits)) {
    let add = 0;
    let del = 0;
    for (const edit of input.edits) {
      if (!isRecord(edit)) continue;
      const one = lineDiff(edit.old_string, edit.new_string);
      add += one.add;
      del += one.del;
    }
    return { add, del };
  }
  return {};
}

function lineCount(value: string): number {
  if (value === "") return 0;
  const lines = value.split("\n");
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

/** The lines that differ between two texts, once what they begin and end with alike is left out. */
function lineDiff(before: unknown, after: unknown): { add: number; del: number } {
  const a = typeof before === "string" && before !== "" ? before.split("\n") : [];
  const b = typeof after === "string" && after !== "" ? after.split("\n") : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { add: endB - start, del: endA - start };
}
