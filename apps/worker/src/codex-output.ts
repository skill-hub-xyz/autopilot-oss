import { isRecord } from "@autopilot/core";

/**
 * What `codex exec --json` prints on standard output, read as it comes: one JSON event a line
 * (`thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.*`, `error`).
 *
 * Read from it: what Codex used, summed over the turns that said (`turn.completed`, and a
 * `turn.failed` that carries `usage`), and its last `agent_message`, the answer when the answer
 * file is empty. The model's name when a line carries one. A line that does not parse is skipped,
 * and so is a line too long to keep whole: the events that say usage are short.
 *
 * Read from OpenAI's documentation of `codex exec --json` (2026-12-12), whose sample is
 * `{"type":"turn.completed","usage":{"input_tokens":24763,"cached_input_tokens":24448,"output_tokens":122,"reasoning_output_tokens":0}}`,
 * and from a real call (Codex 0.169, 2026-12-13): Codex's own record of a call,
 * `{"input_tokens":449281,"cached_input_tokens":383616,"cache_write_input_tokens":0,"output_tokens":3326,"reasoning_output_tokens":1944,"total_tokens":452607}`,
 * has total = input + output, so the cached input is part of `input_tokens` and the reasoning is
 * part of `output_tokens` (not added again). `cache_write_input_tokens` is read when it is there,
 * and is assumed to be part of `input_tokens` too.
 *
 * In this mode Codex names no model, and says why it failed only in `error` and `turn.failed`
 * events (its standard error is empty): those words are kept for the failure. `thread.started`'s
 * `thread_id` names its session file, where the model is (codex-session.ts).
 *
 * The commands Codex ran are counted, never kept: one `item.completed` event each, whose item's
 * type is `command_execution`. Read on 2026-12-13 from OpenAI's documentation of `codex exec
 * --json`, which lists command executions among the item types and samples one as
 * `{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"bash -lc ls","status":"in_progress"}}`,
 * and from OpenAI's public Codex SDK for TypeScript (sdk/typescript/src/items.ts, "based on item
 * types from codex-rs/exec/src/exec_events.rs"): `exit_code?: number`, "set when the command
 * exits", and `status`: "in_progress" | "completed" | "failed". So: `exit_code` 0 succeeded,
 * another number failed, else a `status` of "failed" failed, else no outcome said. Such an event
 * carries the command's output and can be longer than a line kept whole: it is still counted,
 * from its start alone, with no outcome said.
 */

/** What Codex said it used, summed over its turns. */
export interface CodexUsed {
  /** All the input, cached or not. */
  input: number;
  /** The part of the input read from the cache. */
  cachedInput: number;
  /** The part of the input written to the cache. */
  cacheWrite: number;
  output: number;
  /** Turns that ended, with usage or without. */
  turns: number;
}

/** The commands Codex ran, by outcome. */
export interface CodexCommands {
  succeeded: number;
  failed: number;
  /** Neither an exit code nor a failed status said, or a line too long to read whole. */
  unknown: number;
}

/**
 * The start of an `item.completed` event whose item is a command, read from its plain leading
 * fields only (id, type), as Codex prints them before the command and its output: for a line too
 * long to keep whole. Anything else at its start is not taken for one.
 */
const COMMAND_HEAD = /^\s*\{\s*"type"\s*:\s*"item\.completed"\s*,\s*"item"\s*:\s*\{((?:\s*"(?:id|type|item_type)"\s*:\s*"[^"\\]*"\s*,)*)/;
const COMMAND_KIND = /"(?:type|item_type)"\s*:\s*"command_execution"/;

/** The longest line kept whole: an answer is at most about 200 KB. */
const MAX_LINE = 1_000_000;

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);

/** A model's name as Codex may give it. */
const MODEL_NAME = /^[A-Za-z0-9][\w.:-]{0,59}$/;

export class CodexStream {
  private pending = "";
  private dropping = false;
  private used: CodexUsed | null = null;
  private turns = 0;
  private answer: string | null = null;
  private named: string | null = null;
  private thread: string | null = null;
  private failed: string | null = null;
  private recent: string[] = [];
  private ran: CodexCommands = { succeeded: 0, failed: 0, unknown: 0 };
  /** Lines that parsed as JSON events. None: Codex did not print --json events (plain mode). */
  events = 0;
  /** Bytes taken. */
  bytes = 0;

  /** A chunk of standard output. Never throws. */
  take(chunk: Buffer | string): void {
    try {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.bytes += text.length;
      let rest = text;
      for (;;) {
        const end = rest.indexOf("\n");
        if (end < 0) break;
        const line = rest.slice(0, end);
        rest = rest.slice(end + 1);
        if (this.dropping) this.dropping = false;
        else this.line(this.pending + line);
        this.pending = "";
      }
      if (this.dropping) return;
      this.pending += rest;
      if (this.pending.length > MAX_LINE) {
        // Too long to keep: a command's event (its output is in it) is still counted.
        const lead = COMMAND_HEAD.exec(this.pending.slice(0, 4_096))?.[1];
        if (lead !== undefined && COMMAND_KIND.test(lead)) this.ran.unknown++;
        this.pending = "";
        this.dropping = true;
      }
    } catch {
      // What cannot be read is not counted; the review goes on.
    }
  }

  /** The end of the output: a last line without its newline is read too. */
  finish(): void {
    if (!this.dropping && this.pending.trim() !== "") this.line(this.pending);
    this.pending = "";
    this.dropping = false;
  }

  private line(raw: string): void {
    const line = raw.trim();
    if (!line.startsWith("{")) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    this.events++;
    // The last events, short, for the log of a call that was stopped.
    this.recent.push(line.length > 1_000 ? `${line.slice(0, 1_000)}…` : line);
    if (this.recent.length > 12) this.recent.shift();
    this.noteModel(event);
    const type = event.type;
    if (type === "thread.started" && typeof event.thread_id === "string") {
      this.thread = event.thread_id;
      return;
    }
    if (type === "error" && typeof event.message === "string" && event.message.trim() !== "") {
      this.failed = event.message.trim();
      return;
    }
    if (type === "turn.completed" || type === "turn.failed") {
      this.turns++;
      if (type === "turn.failed" && isRecord(event.error) && typeof event.error.message === "string" && event.error.message.trim() !== "") {
        this.failed = event.error.message.trim();
      }
      const usage = event.usage;
      if (isRecord(usage)) {
        const was = this.used ?? { input: 0, cachedInput: 0, cacheWrite: 0, output: 0, turns: 0 };
        this.used = {
          input: was.input + count(usage.input_tokens),
          cachedInput: was.cachedInput + count(usage.cached_input_tokens),
          cacheWrite: was.cacheWrite + count(usage.cache_write_input_tokens),
          output: was.output + count(usage.output_tokens),
          turns: 0,
        };
      }
      return;
    }
    if (type === "item.completed" && isRecord(event.item)) {
      const item = event.item;
      const kind = item.type ?? item.item_type;
      if (kind === "agent_message" && typeof item.text === "string") this.answer = item.text;
      if (kind === "command_execution") {
        const code = item.exit_code;
        if (typeof code === "number" && Number.isFinite(code)) {
          if (code === 0) this.ran.succeeded++;
          else this.ran.failed++;
        } else if (item.status === "failed") this.ran.failed++;
        else this.ran.unknown++;
      }
    }
  }

  /** A `model` on the event, or on what it carries one level down (the thread, the turn). */
  private noteModel(event: Record<string, unknown>): void {
    const found = [event.model, ...Object.values(event).map((value) => (isRecord(value) ? value.model : undefined))].find(
      (value): value is string => typeof value === "string" && MODEL_NAME.test(value),
    );
    if (found !== undefined) this.named = found;
  }

  /** What it used, or null when no turn said. */
  usage(): CodexUsed | null {
    return this.used === null ? null : { ...this.used, turns: this.turns };
  }

  /** The last agent message, or null when there was none. */
  lastMessage(): string | null {
    return this.answer;
  }

  /** The session's id, from `thread.started`, or null. */
  threadId(): string | null {
    return this.thread;
  }

  /** Why Codex said it failed: the last `error` or `turn.failed` message. Null when none said. */
  failure(): string | null {
    return this.failed;
  }

  /** The last events read, for a log. */
  tail(): string {
    return this.recent.join("\n");
  }

  /** The commands Codex ran, counted from their events as they came. */
  commands(): CodexCommands {
    return { ...this.ran };
  }

  /** The model a JSON event named, or null. */
  model(): string | null {
    return this.named;
  }
}

/** The model's name from Codex's plain header on standard error ("model: gpt-5.6-sol"), or null. */
export function headerModel(stderr: string): string | null {
  const found = /^model:\s*(\S+)\s*$/m.exec(stderr)?.[1];
  return found !== undefined && MODEL_NAME.test(found) ? found : null;
}

/** The commands a call ran, in Autopilot's words: counts only, never a command or its output. */
export function commandsSentence(ran: CodexCommands): string {
  const total = ran.succeeded + ran.failed + ran.unknown;
  if (total === 0) return "Codex ran no command.";
  const unknown = ran.unknown > 0 ? `, ${ran.unknown} gave no outcome` : "";
  return `Codex ran ${total} ${total === 1 ? "command" : "commands"}: ${ran.succeeded} succeeded, ${ran.failed} failed${unknown}.`;
}
