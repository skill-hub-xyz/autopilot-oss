import {
  EVENT_LIMITS,
  LOG_LIMITS,
  PHASES,
  TRANSCRIPT_SAVED,
  isRecord,
  parseRunEventLine,
  plainText,
  type CiStatus,
  type EndStatus,
  type LogLine,
  type LogMark,
  type LogStep,
  type RunEvent,
  type RunLog,
  type RunnerRow,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import type { RunLogsPort } from "../runs/port";
import { AGENT_DAYS, agentRowFromStream, workerTrigger, type AgentTask } from "./agents";
import { HIDDEN, KeyGuard, cleanLine, fitSteps, splitLines, stepsBytes } from "./log-lines";
import { DAY_MS, repoNames, shortSha, targetOf } from "./words";

/**
 * An agent worker's run, opened as a log: one job, "worker", whose steps are the phases the
 * run reached, each with its events as lines, worded as the live run page words them. A
 * command Claude Code ran is a fold with its output, which the worker's events leave out but
 * for a command that failed: once the run is over and its transcript is kept, the output comes
 * from the transcript, matched to its command.
 */

/** A finished worker's log, as the store of finished logs keeps it: all but when it was made. */
export type AgentLog = Omit<RunLog, "generatedAt">;

/** An agent worker's id on Runners: "agent-<ECS task id>". */
export const AGENT_ID = /^agent-([0-9a-f]{32})$/;

/** The one job of an agent worker. */
export const WORKER_JOB = "worker";

/**
 * Reads of a worker's stream for one log, at most, of 3,000 lines each. A run prints a few
 * hundred lines; a long one a few thousand.
 */
const STREAM_READS = 10;

/** A worker's stream, read whole. Null when it has none: it has not printed yet, or its log is gone. */
async function readStream(logs: RunLogsPort, taskId: string): Promise<{ message: string; at: number }[] | null> {
  const lines: { message: string; at: number }[] = [];
  let token: string | undefined;
  for (let read = 0; read < STREAM_READS; read++) {
    const page = await logs.read(taskId, token);
    if (!page) return read === 0 ? null : lines;
    for (const line of page.lines) lines.push(line);
    if (page.lines.length === 0 || !page.next || page.next === token) break;
    token = page.next;
  }
  return lines;
}

/** The run's events in its stream, in order, once each. A line that only looks like one of its events is not. */
function eventsOf(lines: readonly { message: string }[], runId: string | null): RunEvent[] {
  const bySeq = new Map<number, RunEvent>();
  let run = runId;
  for (const line of lines) {
    const event = parseRunEventLine(line.message.trimEnd());
    if (!event) continue;
    run ??= event.runId;
    if (event.runId !== run || bySeq.has(event.seq)) continue;
    bySeq.set(event.seq, event);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** What the worker says of a command it showed as running, and only of one, once it has ended (as the live run page reads it). */
const ENDED_COMMAND = /^(?:finished in |failed after )/;
/** What it says of any command that ended so. Of one it showed as running, without the command. */
const ENDED_ANY = new Set(["did not finish", "nothing found", "not allowed"]);

/**
 * The events as the live run page shows them (its stepsShown): a command that took a while is
 * printed when it starts and when it ends, and the two are one, where it started, saying how it
 * ended. They carry the same id; a worker from before the ids is joined by the command's name.
 */
export function joinedEvents(events: readonly RunEvent[]): RunEvent[] {
  const shown: RunEvent[] = [];
  const open: number[] = [];
  for (const event of events) {
    const isCommand = event.kind === "run" || event.kind === "search" || event.kind === "read";
    if (isCommand && event.meta === "running") {
      open.push(shown.length);
      shown.push(event);
      continue;
    }
    const ends =
      isCommand && event.meta !== undefined && (ENDED_COMMAND.test(event.meta) || (ENDED_ANY.has(event.meta) && event.code === undefined));
    const at = !ends
      ? -1
      : event.call !== undefined
        ? open.findIndex((index) => shown[index]?.call === event.call)
        : open.findIndex(
            (index) => shown[index]?.call === undefined && shown[index]?.kind === event.kind && shown[index]?.title === event.title,
          );
    if (at === -1) {
      shown.push(event);
      continue;
    }
    const index = open[at]!;
    open.splice(at, 1);
    const started = shown[index]!;
    const ended: RunEvent = { ...started, meta: event.meta ?? "", doing: event.doing };
    if (event.bad === true) ended.bad = true;
    if (event.code !== undefined) ended.code = event.code;
    shown[index] = ended;
  }
  return shown;
}

/** A command Claude Code ran, as its transcript has it. */
export interface BashCall {
  command: string;
  /** Its first line, as the worker's event shows it after "$ ". */
  first: string;
  /** The title the worker gives its event (claude-stream.ts): its description, or "Ran <first line>". */
  title: string;
  /** What it printed. Null when the transcript has no result for it. */
  output: string | null;
}

const capitalised = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const cutTitle = (value: string) =>
  value.length <= EVENT_LIMITS.title ? value : `${value.slice(0, EVENT_LIMITS.title - 1)}…`;

/** A tool's result as text: a string, or a list of parts of which the text ones count. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * The Bash commands of a transcript, in the order Claude Code asked for them, each with its
 * result. A transcript is Claude Code's stream, one JSON message a line; a line that is not
 * one is passed over.
 */
export function bashCalls(transcript: string): BashCall[] {
  const calls: BashCall[] = [];
  const byId = new Map<string, BashCall>();
  for (const raw of transcript.split("\n")) {
    if (raw.trim() === "") continue;
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(message) || !isRecord(message.message) || !Array.isArray(message.message.content)) continue;
    for (const block of message.message.content as unknown[]) {
      if (!isRecord(block)) continue;
      if (message.type === "assistant" && block.type === "tool_use" && block.name === "Bash" && typeof block.id === "string") {
        const input = isRecord(block.input) ? block.input : {};
        const command = typeof input.command === "string" ? input.command.trim() : "";
        const description = typeof input.description === "string" ? input.description.trim() : "";
        const first = command.split("\n")[0] ?? "";
        const call: BashCall = {
          command,
          first,
          title: cutTitle(description ? capitalised(description) : `Ran ${first || "a command"}`),
          output: null,
        };
        calls.push(call);
        byId.set(block.id, call);
      } else if (message.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const call = byId.get(block.tool_use_id);
        if (call && call.output === null) call.output = resultText(block.content);
      }
    }
  }
  return calls;
}

/** Whether an event is a command Claude Code or the worker ran, shown as a fold. */
const isFold = (event: RunEvent) => event.kind === "run" && event.code !== undefined && event.code !== "";

/**
 * Each command's call in the transcript: the first not taken yet with the same first line, or
 * else the same title. Commands come in the order they were asked for, but for those that ran
 * at once, which may end in another order: the first one free is the right one. A command the
 * worker ran itself (its run of the tests) has no call there, even when Claude Code ran the same
 * command before or after it.
 */
export function pairCalls(events: readonly RunEvent[], calls: readonly BashCall[]): Map<RunEvent, BashCall> {
  const paired = new Map<RunEvent, BashCall>();
  const taken = calls.map(() => false);
  for (const event of events) {
    if (!isFold(event) || event.worker === true) continue;
    const first = event.code!.startsWith("$ ") ? (event.code!.slice(2).split("\n")[0] ?? "") : null;
    const at = calls.findIndex((call, i) => !taken[i] && ((first !== null && call.first === first) || call.title === event.title));
    if (at === -1) continue;
    taken[at] = true;
    paired.set(event, calls[at]!);
  }
  return paired;
}

/** A line before it is numbered and cleaned. */
interface Draft {
  text: string;
  at?: string;
  mark?: LogMark;
  meta?: string;
  /** Part of a private key: shown as hidden. */
  hidden?: boolean;
}

/** The lines of a text, each one known to be part of a private key or not. */
function textLines(text: string): Draft[] {
  const keys = new KeyGuard();
  return splitLines(text).map((line) => (keys.hides(plainText(line)) ? { text: line, hidden: true } : { text: line }));
}

const STATUS_WORDS: Record<EndStatus, string> = {
  done: "Done",
  needs_input: "Needs input",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** The lines of one event, worded as the live run page words it. */
function eventLines(event: RunEvent, call: BashCall | undefined): Draft[] {
  const at = event.ts;
  const meta = event.meta !== undefined && event.meta !== "" ? event.meta : undefined;
  if (isFold(event)) {
    // The command, then its output: the transcript's, or what the event kept of a failed one.
    const shown = call ? `$ ${call.command}` : event.code!;
    const [first, ...rest] = textLines(shown);
    const lines: Draft[] = [{ text: event.title, at, mark: "group", ...(meta ? { meta } : {}) }];
    if (first) lines.push({ ...first, mark: "command" }, ...rest);
    if (call?.output) {
      lines.push(...textLines(call.output.trimEnd()).slice(-LOG_LIMITS.outputLines));
    }
    lines.push({ text: "", mark: "endgroup" });
    return lines;
  }
  const notes = event.note !== undefined && event.note !== "" ? textLines(event.note) : [];
  if (event.kind === "note" && event.title === "Claude") {
    const [first, ...rest] = notes;
    if (!first) return [{ text: event.title, at }];
    return [{ ...first, text: `Claude: ${first.text}`, at }, ...rest];
  }
  const bad = event.bad === true ? { mark: "error" as const } : {};
  if (event.kind === "end") {
    const words = event.status ? STATUS_WORDS[event.status] : meta;
    return [{ text: event.title, at, ...bad, ...(words ? { meta: words } : {}) }, ...notes];
  }
  const lines: Draft[] = [{ text: event.title, at, ...bad, ...(meta ? { meta } : {}) }];
  if (event.kind === "plan") {
    for (const item of event.items ?? []) lines.push({ text: `${item.status === "done" ? "[x]" : "[ ]"} ${item.text}` });
  }
  lines.push(...notes);
  return lines;
}

const cleanDraft = (draft: Draft, n: number): LogLine => {
  const line: LogLine = { n, text: draft.hidden ? HIDDEN : cleanLine(draft.text) };
  if (draft.at !== undefined) line.at = draft.at;
  if (draft.mark !== undefined) line.mark = draft.mark;
  if (draft.meta !== undefined) line.meta = cleanLine(draft.meta);
  return line;
};

const phaseOf = (event: RunEvent) => Math.min(Math.max(0, Math.trunc(event.phase)), PHASES.length - 1);

/**
 * The phases the run reached, in order, each with its events' lines. The phase of the run's
 * last event stands as the run does; the phases before it passed. A phase ends when the next
 * begins, and the last when the run ended.
 */
export function workerSteps(
  events: readonly RunEvent[],
  status: CiStatus,
  endedAt: string | null,
  calls: readonly BashCall[],
): LogStep[] {
  const shown = joinedEvents(events);
  const paired = pairCalls(shown, calls);
  const byPhase = new Map<number, RunEvent[]>();
  for (const event of shown) {
    const phase = phaseOf(event);
    const same = byPhase.get(phase);
    if (same) same.push(event);
    else byPhase.set(phase, [event]);
  }
  const last = events[events.length - 1];
  const lastPhase = last ? phaseOf(last) : -1;
  const phases = [...byPhase.keys()].sort((a, b) => a - b);
  const drafts = phases.map((phase) => {
    const lines = byPhase.get(phase)!.flatMap((event) => eventLines(event, paired.get(event)));
    return lines.map((draft, i) => cleanDraft(draft, i + 1));
  });
  const statuses = phases.map((phase): CiStatus => (phase === lastPhase ? status : "passed"));
  const fitted = fitSteps(
    drafts.map((lines, i) => ({ lines, total: lines.length, failed: statuses[i] === "failed" })),
  );
  return phases.map((phase, i) => ({
    number: phase + 1,
    name: PHASES[phase]!,
    status: statuses[i]!,
    startedAt: byPhase.get(phase)![0]!.ts,
    completedAt: i + 1 < phases.length ? byPhase.get(phases[i + 1]!)![0]!.ts : endedAt,
    lines: fitted[i]!.lines,
    cut: fitted[i]!.cut,
  }));
}

/** The commit the run last pushed, as its event names it. */
function pushedCommit(events: readonly RunEvent[]): string | null {
  let commit: string | null = null;
  for (const event of events) {
    if (event.kind === "run" && event.title.startsWith("Pushed ") && /^[0-9a-f]{7,40}$/i.test(event.meta ?? "")) {
      commit = shortSha(event.meta);
    }
  }
  return commit;
}

/** The pull request the run opened or added to: as its end names it, or as it said it opened one. */
function pullOf(events: readonly RunEvent[], row: RunnerRow): RunLog["pr"] {
  const end = [...events].reverse().find((event) => event.kind === "end");
  const url = end?.pr ?? row.url;
  const number = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d{1,7})$/.exec(url ?? "")?.[1];
  if (url && number) return { number: Number(number), url };
  if (!row.repo) return null;
  for (const event of [...events].reverse()) {
    const opened = /^Opened pull request #(\d{1,7})$/.exec(event.title);
    if (!opened) continue;
    const target = targetOf(row.repo);
    return { number: Number(opened[1]), url: `https://github.com/${target.owner}/${target.name}/pull/${opened[1]}` };
  }
  return null;
}

/** The transcript's commands, read once the run is over. What cannot be read now is asked for again later. */
async function transcriptCalls(
  deps: Deps,
  task: AgentTask | null,
  events: readonly RunEvent[],
  what: string,
): Promise<{ calls: BashCall[]; final: boolean }> {
  const runId = task?.runId ?? events[0]?.runId ?? null;
  const saved = events.some((event) => event.kind === "run" && event.title === TRANSCRIPT_SAVED);
  const transcripts = deps.ui.ops.transcripts ?? null;
  if (!saved || !runId || !transcripts) return { calls: [], final: true };
  try {
    const text = await transcripts.read(runId);
    return { calls: text === null ? [] : bashCalls(text), final: true };
  } catch (error) {
    deps.recent.note(what, `The transcript of run ${runId} could not be read: ${safeReason(error)}`);
    return { calls: [], final: false };
  }
}

/**
 * How long after ECS says a worker stopped its last lines may still be on their way to
 * CloudWatch. ECS often says so first. A worker that died without its end line is over after
 * this, and its log is kept as it is.
 */
export const LAST_LINES_MS = 2 * 60_000;

const msOf = (iso: string | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

/**
 * An agent worker's run as a log, or "not found": no such worker, or one older than the 30
 * days Runners lists. A finished worker's log never changes, so it is kept: once its end line
 * is there, or LAST_LINES_MS after it stopped without one. Until then the page keeps asking.
 */
export async function agentRunLog(deps: Deps, taskId: string, what: string): Promise<RunLog | "not found"> {
  const logs = deps.ui.runs.logs;
  if (!logs) return "not found";
  const generatedAt = new Date(deps.now()).toISOString();
  const memory = deps.ui.ops.memory.agentLogs;
  const kept = memory.get(taskId);
  if (kept) return { ...kept, generatedAt };
  const [lines, ecs] = await Promise.all([readStream(logs, taskId), deps.launcher.recentTasks().catch(() => null)]);
  const now = deps.now();
  const found = agentRowFromStream(taskId, lines ?? [], ecs, now, workerTrigger(deps.env.runtime));
  if (!found || Date.parse(found.row.startedAt) < now - AGENT_DAYS * DAY_MS) return "not found";
  const { row, task } = found;
  const events = eventsOf(lines ?? [], task?.runId ?? null);
  const stopped = row.status !== "running" && row.status !== "queued";
  const end = [...events].reverse().find((event) => event.kind === "end");
  // ECS says it stopped, and its end line is not in CloudWatch yet: it may be on its way.
  const listed = ecs?.find((one) => one.taskId === taskId);
  const stoppedAt = listed?.lastStatus === "STOPPED" ? msOf(listed.stoppedAt) ?? lines?.at(-1)?.at ?? now : null;
  const over = stopped && (end !== undefined || stoppedAt === null || now - stoppedAt >= LAST_LINES_MS);
  const endedAt = over ? (end?.ts ?? events[events.length - 1]?.ts ?? null) : null;
  const transcript = over ? await transcriptCalls(deps, task, events, what) : { calls: [], final: false };
  const log: AgentLog = {
    runnerId: row.id,
    kind: "agent",
    title: row.title,
    repo: row.repo,
    repoName: row.repo === null ? null : repoNames()[row.repo],
    branch: row.branch,
    commit: pushedCommit(events),
    trigger: row.trigger,
    status: row.status,
    startedAt: row.startedAt,
    durationSeconds: row.durationSeconds,
    runAttempt: null,
    url: null,
    ticketKey: row.ticketKey,
    pr: pullOf(events, row),
    jobs: [
      {
        id: WORKER_JOB,
        name: "Agent worker",
        status: row.status,
        startedAt: row.startedAt,
        completedAt: endedAt,
        url: null,
        steps: workerSteps(events, row.status, endedAt, transcript.calls),
        log: "read",
      },
    ],
    job: WORKER_JOB,
    live: !over,
  };
  if (over && transcript.final) memory.set(taskId, log, stepsBytes(log.jobs[0]!.steps) + 4_096);
  return { ...log, generatedAt };
}
