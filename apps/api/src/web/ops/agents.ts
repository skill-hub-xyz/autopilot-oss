import {
  cleanTail,
  parseRunEventLine,
  type CiStatus,
  type EndStatus,
  type RepoKey,
  type RunEvent,
  type RunnerRow,
  type SourceState,
} from "@autopilot/core";
import { ADVISORIES_TITLE, SCAN_TITLE } from "@autopilot/core/security";
import type { TaskSummary } from "@autopilot/connectors/aws";
import type { LogLine, LogSearchResult } from "@autopilot/connectors/aws-readonly";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { DAY_MS, HOUR_MS, MINUTE_MS, repoOfName, repoOfPullUrl, sameCommit } from "./words";

/**
 * Autopilot's own runs, as the worker's log group tells them. ECS writes each worker task's
 * output to its own stream, run/worker/<task id>. Three events say what a task was, one JSON
 * line each:
 *
 * - its first, written as it begins, which names the ticket, the repository and the branch a
 *   run works on. A task that is not a ticket's run names none: what it does is in its title;
 * - its second, which says more of such a task: the pull request a review is of, the server a
 *   test connects to;
 * - its `end`, with how it ended, which names them again.
 *
 * A run from before the worker named them says so in its start line instead, which is still
 * read: "12:04:31 Run 0123456789ab: ENG-616 in acme/site, branch autopilot/eng-616-…"
 * or "12:04:31 Run 0123456789ab: planning ENG-616 over api, site". Its search
 * can go once the 30 days hold no such run.
 *
 * Only those are searched for, a day at a time, the newest day first, and each day only once:
 * the 30 days are read over the first reads, and then a few minutes at a time. A day too long
 * to search in one read is gone on with in the next, from where CloudWatch stopped.
 */

export const AGENT_DAYS = 30;
export const AGENTS_TTL_MS = 20_000;
/** A search counts only this far back from its own time: CloudWatch takes a moment to file a line. */
const OVERLAP_MS = 5 * MINUTE_MS;
/** A task with no end that began longer ago than this is not running any more. */
const RUN_LIMIT_MS = 2 * HOUR_MS;
/** The log is searched in spans of a day at most, the newest first. */
export const WINDOW_MS = DAY_MS;
/** One read searches for at most this long; the next read goes on where it stopped. */
export const SCAN_BUDGET_MS = 8_000;
/** Pages of one span's search in one read, at most. */
export const WINDOW_PAGES = 10;
/** CloudWatch's tokens last a day. One older than this is not used: its span is searched again. */
export const TOKEN_MS = 20 * HOUR_MS;

/** Lines with either piece of a start line. The rest of the check is START_LINE, here. */
export const START_PATTERN = '?", branch " ?": planning "';
/** A run's first two events and its end. */
export const EVENT_PATTERN = '{ $.kind = "end" || $.seq = 1 || $.seq = 2 }';
/** Phase 4 is "CI checks": the fix loop's events. */
export const CHECKS_PATTERN = "{ $.phase = 4 }";

const STREAM = /^run\/worker\/([A-Za-z0-9-]{1,64})$/;
const KEY = "[A-Z][A-Z0-9]{0,9}-\\d{1,6}";
const START_LINE = new RegExp(
  `^\\d{2}:\\d{2}:\\d{2} Run ([0-9a-f]{12}): (?:planning (${KEY}) over (.{1,400})|(${KEY}) in ([\\w.-]{1,100}/[\\w.-]{1,100}), branch ([\\w./-]{1,200}))$`,
);

/** One worker task, as far as its log says. */
export interface AgentTask {
  stream: string;
  taskId: string;
  runId: string | null;
  /** "run": a coding run. "plan": a planning run. "task": something else, such as a review. */
  kind: "run" | "plan" | "task";
  ticketKey: string | null;
  repo: RepoKey | null;
  branch: string | null;
  /** When it began, in ms: when its first event or its start line was written. */
  startedAt: number | null;
  /** When the line that named its ticket was written, in ms. The first one in its stream is its own. */
  namedAt: number | null;
  /** Its first event's title, such as "Drafting the ticket". */
  firstTitle: string | null;
  /** Its second event's title, such as "Connecting to Figma". */
  secondTitle: string | null;
  /** When its end event was written, in ms. */
  endedAt: number | null;
  status: EndStatus | null;
  /** The end event's title, such as "Opened a pull request". */
  endTitle: string | null;
  /** The pull request it opened or added to. */
  pr: string | null;
}

/** A span of time, in ms: from, to. */
export type Span = readonly [number, number];

/** A span's searches that stopped before its end, to go on with in the next read. */
export interface PendingSearch {
  span: Span;
  /** What the span counts as searched once its searches are done: a moment before it was begun. */
  upTo: number;
  /** The searches not done yet, each with CloudWatch's token to go on from. */
  left: { pattern: string; token?: string }[];
  /** When the tokens were given, in ms. */
  at: number;
}

export interface AgentScan {
  /** By stream. */
  tasks: Map<string, AgentTask>;
  /** The spans of time searched all through, oldest first, none touching another. */
  covered: Span[];
  /** Spans searched part of the way. */
  pending: PendingSearch[];
  /** When a search last reached the present, in ms. */
  freshAt: number | null;
  /**
   * Some of the 30 days up to the last search that reached the present are still to be
   * searched: runs may be missing from the list, not only newer ones.
   */
  partial: boolean;
}

/** The spans with one more, merged where they meet. */
export function withSpan(spans: readonly Span[], add: Span): Span[] {
  const merged: [number, number][] = [];
  for (const [from, to] of [...spans, add].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** The parts of [from, to] that no span covers, newest first, in pieces of at most `size`. */
export function spansToSearch(covered: readonly Span[], from: number, to: number, size: number): Span[] {
  const gaps: Span[] = [];
  let cursor = to;
  for (const [start, end] of [...covered].sort((a, b) => b[1] - a[1])) {
    if (cursor <= from) break;
    if (end < cursor) gaps.push([Math.max(end, from), cursor]);
    cursor = Math.min(cursor, start);
  }
  if (cursor > from) gaps.push([from, cursor]);
  const pieces: Span[] = [];
  for (const [start, end] of gaps) {
    for (let at = end; at > start; at -= size) pieces.push([Math.max(start, at - size), at]);
  }
  return pieces;
}

/** Whether one of the spans covers all of [from, to]. */
const coversAll = (covered: readonly Span[], from: number, to: number) =>
  covered.some(([start, end]) => start <= from && end >= to);


/** What a run says it is. */
type Said = Pick<AgentTask, "runId" | "kind" | "ticketKey" | "repo" | "branch">;

/** What a start line says, or null when the line is not one. */
export function readStartLine(message: string): Said | null {
  const match = START_LINE.exec(message.trimEnd());
  if (!match) return null;
  if (match[2]) {
    return { runId: match[1]!, kind: "plan", ticketKey: match[2], repo: null, branch: null };
  }
  return {
    runId: match[1]!,
    kind: "run",
    ticketKey: match[4]!,
    repo: repoOfName(match[5]!),
    branch: match[6]!,
  };
}

/**
 * What an event says its run works on, or null when it names no ticket. A planning run, which
 * reads several repositories, names none.
 */
export function readEventNames(event: RunEvent): Said | null {
  if (!event.ticket) return null;
  return {
    runId: event.runId,
    kind: event.repo ? "run" : "plan",
    ticketKey: event.ticket,
    repo: event.repo ? repoOfName(event.repo) : null,
    branch: event.branch ?? null,
  };
}

function blank(stream: string, taskId: string): AgentTask {
  return {
    stream,
    taskId,
    runId: null,
    kind: "task",
    ticketKey: null,
    repo: null,
    branch: null,
    startedAt: null,
    namedAt: null,
    firstTitle: null,
    secondTitle: null,
    endedAt: null,
    status: null,
    endTitle: null,
    pr: null,
  };
}

/**
 * Lays what a search found over what is kept: start lines, and a run's first events and ends.
 * The same line read twice changes nothing.
 */
export function mergeLines(tasks: Map<string, AgentTask>, starts: readonly LogLine[], events: readonly LogLine[]): void {
  const taskOf = (stream: string): AgentTask | null => {
    const id = STREAM.exec(stream)?.[1];
    if (!id) return null;
    let task = tasks.get(stream);
    if (!task) tasks.set(stream, (task = blank(stream, id)));
    return task;
  };
  const started = (task: AgentTask, at: number) => {
    if (task.startedAt === null || at < task.startedAt) task.startedAt = at;
  };
  const begin = (line: LogLine, said: Said) => {
    const task = taskOf(line.stream);
    if (!task) return;
    started(task, line.at);
    // The worker prints its own start before any program's output, so the first one in a
    // stream is its own. A later line that looks like one is output, and changes nothing.
    if (task.namedAt !== null && task.namedAt <= line.at) return;
    task.runId = said.runId;
    task.kind = said.kind;
    task.ticketKey = said.ticketKey;
    task.repo = said.repo ?? (task.pr ? repoOfPullUrl(task.pr) : null);
    task.branch = said.branch;
    task.namedAt = line.at;
  };
  // Events first: where a run has both, its first event is read before its start line.
  for (const line of events) {
    const event = parseRunEventLine(line.message.trimEnd());
    if (!event) continue;
    const said = readEventNames(event);
    if (event.kind !== "end") {
      if (said) begin(line, said);
      if (event.seq !== 1 && event.seq !== 2) continue;
      const task = taskOf(line.stream);
      if (!task) continue;
      task.runId ??= event.runId;
      if (event.seq === 1) {
        // Written as the task begins, whatever the task is: a draft or a review names no ticket.
        started(task, line.at);
        task.firstTitle = event.title;
      } else {
        task.secondTitle = event.title;
        // A review says the repository of the pull request it is asked about, as an explanation does.
        if ((REVIEW_TITLE.test(event.title) || EXPLAIN_TITLE.test(event.title) || CONFLICTS_TITLE.test(event.title)) && event.meta) {
          task.repo ??= repoOfName(event.meta);
        }
      }
      continue;
    }
    if (!event.status) continue;
    const task = taskOf(line.stream);
    if (!task) continue;
    // The newest end is the one that stands, in whatever order the searches found them.
    const written = Date.parse(event.ts);
    const at = Number.isFinite(written) ? written : line.at;
    if (task.endedAt !== null && at < task.endedAt) continue;
    task.runId ??= event.runId;
    task.status = event.status;
    task.endTitle = event.title;
    task.endedAt = at;
    // The end names the run again: one whose start is not found yet still says what it was.
    if (said && task.ticketKey === null) {
      task.kind = said.kind;
      task.ticketKey = said.ticketKey;
      task.repo ??= said.repo;
      task.branch ??= said.branch;
    }
    if (event.pr) {
      task.pr = event.pr;
      task.repo ??= repoOfPullUrl(event.pr);
    }
  }
  for (const line of starts) {
    const said = readStartLine(line.message);
    if (said) begin(line, said);
  }
}

/** When a task was first seen, in ms. */
const firstSeen = (task: AgentTask) => task.startedAt ?? task.endedAt ?? 0;

/** A span a read before had begun, which keeps its tokens when this read does not get to it. */
const isPending = (search: Search | PendingSearch): search is PendingSearch => "at" in search;

/** One span to search in a read: a new one, or one a read before stopped in. */
interface Search {
  span: Span;
  upTo: number;
  left: { pattern: string; token?: string }[];
}

/**
 * Autopilot's runs of the last 30 days. Off until the worker's log group is set.
 *
 * The log is searched a day at a time, the newest day first, and a day that was searched all
 * through is not searched again. A read stops at its limit on pages or time and keeps what it
 * found, and a span's search that stopped is gone on with in the next read from where it
 * stopped, lines or none: CloudWatch's token says where, as no line can. Until every day is
 * searched, the list says it is partial, and its age is that of the last search that reached
 * the present.
 */
export async function scanAgents(deps: Deps, what: string): Promise<{ scan: AgentScan | null; state: SourceState }> {
  const ops = deps.ui.ops;
  const logs = ops.workerLogs;
  if (!logs) return { scan: null, state: { at: null, failed: false, off: true } };
  const slot = ops.memory.agents;
  const now = deps.now();
  const oldest = now - AGENT_DAYS * DAY_MS;
  await slot.read(
    now,
    AGENTS_TTL_MS,
    async () => {
      const kept = slot.value;
      const tasks = new Map<string, AgentTask>();
      for (const [stream, task] of kept?.tasks ?? []) {
        if (firstSeen(task) >= oldest) tasks.set(stream, { ...task });
      }
      let covered = (kept?.covered ?? [])
        .map(([from, to]): Span => [Math.max(from, oldest), to])
        .filter(([from, to]) => to > from);
      let freshAt = kept?.freshAt ?? null;
      // A span still being searched is not searched anew, unless its tokens are too old to use.
      const going = (kept?.pending ?? []).filter((one) => one.span[1] > oldest && now - one.at < TOKEN_MS);
      const begun = going.reduce<Span[]>((spans, one) => withSpan(spans, [one.span[0], one.upTo]), covered);
      const searches: Search[] = [
        ...going,
        ...spansToSearch(begun, oldest, now, WINDOW_MS).map((span) => ({
          span,
          upTo: Math.min(span[1], now - OVERLAP_MS),
          left: [{ pattern: START_PATTERN }, { pattern: EVENT_PATTERN }],
        })),
      ].sort((a, b) => b.span[1] - a.span[1]);

      const pending: PendingSearch[] = [];
      const started = Date.now();
      let searched = 0;
      for (const [index, search] of searches.entries()) {
        const left = SCAN_BUDGET_MS - (Date.now() - started);
        // The spans it does not get to wait as they were.
        if (left <= 0) {
          pending.push(...searches.slice(index).filter(isPending));
          break;
        }
        let found: LogSearchResult[];
        try {
          found = await Promise.all(
            search.left.map((one) =>
              logs.search({
                pattern: one.pattern,
                since: search.span[0],
                until: search.span[1],
                maxPages: WINDOW_PAGES,
                budgetMs: left,
                ...(one.token === undefined ? {} : { startToken: one.token }),
              }),
            ),
          );
        } catch (error) {
          // Nothing searched yet: the read failed, and the last answer stays. Else it keeps what
          // it found, and this span and the rest wait as they were.
          if (searched === 0) throw error;
          deps.recent.note(what, `The worker's log could not be searched all through: ${safeReason(error)}`);
          pending.push(...searches.slice(index).filter(isPending));
          break;
        }
        searched += 1;
        const lines = (pattern: string) =>
          found.flatMap((result, i) => (search.left[i]!.pattern === pattern ? result.lines : []));
        mergeLines(tasks, lines(START_PATTERN), lines(EVENT_PATTERN));
        const still = search.left.flatMap((one, i) => {
          const result = found[i]!;
          if (result.complete) return [];
          return [{ pattern: one.pattern, ...(result.nextToken === null ? {} : { token: result.nextToken }) }];
        });
        if (still.length > 0) {
          pending.push({ span: search.span, upTo: search.upTo, left: still, at: now });
          continue;
        }
        if (search.upTo > search.span[0]) covered = withSpan(covered, [search.span[0], search.upTo]);
        if (search.span[1] === now) freshAt = now;
      }
      const partial = !coversAll(covered, oldest, (freshAt ?? now) - OVERLAP_MS);
      return { tasks, covered, pending, freshAt, partial };
    },
    (error) => deps.recent.note(what, `The worker's log could not be searched: ${safeReason(error)}`),
    undefined,
    // A run that started or ended since is not in the last search (stamp.ts).
    deps.webMemory.changedAt,
  );
  const scan = slot.value;
  const state = slot.state();
  if (!scan) return { scan: null, state };
  return {
    scan,
    state: {
      at: scan.freshAt === null ? null : new Date(scan.freshAt).toISOString(),
      // The last read did not reach the present: what is shown is from `at`.
      failed: state.failed || scan.freshAt === null || scan.freshAt !== slot.at,
      off: false,
      ...(scan.partial ? { partial: true } : {}),
    },
  };
}

const END_TO_STATUS: Record<EndStatus, CiStatus> = {
  done: "passed",
  needs_input: "needs_input",
  failed: "failed",
  cancelled: "cancelled",
};

/** "ENG-42" from the startedBy ECS keeps for a task, "autopilot/eng-42". */
function ticketOfStartedBy(startedBy: string | undefined): string | null {
  const match = /^autopilot\/([a-z][a-z0-9]{0,9})-(\d{1,6})$/i.exec(startedBy ?? "");
  return match ? `${match[1]!.toUpperCase()}-${match[2]}` : null;
}

/** The kind of task ECS keeps in a worker's startedBy, "autopilot/task-draft". Null: a ticket's run, or a name it is not. */
const taskKindOf = (startedBy: string | undefined): string | null => /^autopilot\/task-([a-z-]{1,40})$/.exec(startedBy ?? "")?.[1] ?? null;

/** What a draft's worker did, on Runners. */
const DRAFTING = "Drafting tickets";

/** What a review's events say of the pull request it is about. */
const REVIEW_TITLE = /^(?:Asked Codex to review|Reviewed|Could not review) pull request #(\d{1,7})$/;
const EXPLAIN_TITLE = /^(?:Explaining|Explained|Could not explain) pull request #(\d{1,7})$/;
const CONFLICTS_TITLE = /^(?:Fixing|Fixed|Could not fix) the conflicts in pull request #(\d{1,7})$/;
const CONNECTING = /^Connecting to (.{1,80})$/;
/** A security scan's second event names its repository (scanTitle in @autopilot/core/security). */
const SCANNING = /^Scanning ([\w.-]{1,100}\/[\w.-]{1,100})$/;

/**
 * What a task that is not a ticket's run did, in a few words, from the titles its worker
 * gives its first two events and its end (the worker's modes). Null for one it does not say.
 */
/** The first step a check of tickets' order says (apps/worker's queue-order mode). */
const ORDERING_TITLE = "Working out the order of tickets";

function whatOf(task: Pick<AgentTask, "firstTitle" | "secondTitle" | "endTitle">): string | null {
  const review = REVIEW_TITLE.exec(task.secondTitle ?? "") ?? REVIEW_TITLE.exec(task.endTitle ?? "");
  if (review) return `Reviewing PR #${review[1]}`;
  if (task.firstTitle === "Reading the pull request") return "Reviewing a pull request";
  const explain = EXPLAIN_TITLE.exec(task.secondTitle ?? "") ?? EXPLAIN_TITLE.exec(task.endTitle ?? "");
  if (explain) return `Explaining PR #${explain[1]}`;
  if (task.firstTitle === "Explaining the fix") return "Explaining a fix";
  const conflicts = CONFLICTS_TITLE.exec(task.secondTitle ?? "") ?? CONFLICTS_TITLE.exec(task.endTitle ?? "");
  if (conflicts) return `Fixing conflicts in PR #${conflicts[1]}`;
  if (task.firstTitle === "Fixing merge conflicts") return "Fixing merge conflicts";
  const server = CONNECTING.exec(task.secondTitle ?? "");
  if (server) return `${server[1]} test`;
  if (task.firstTitle === "Started the test") return "MCP test";
  const scan = SCANNING.exec(task.secondTitle ?? "");
  if (scan) return `Scanning ${scan[1]}`;
  if (task.firstTitle === SCAN_TITLE) return "Security scan";
  if (task.firstTitle === ADVISORIES_TITLE) return "Vulnerability data";
  if (task.firstTitle === ORDERING_TITLE) return "Ordering tickets";
  if (task.firstTitle === "Drafting the ticket" || task.endTitle === "The draft is ready" || task.endTitle === "The draft failed") {
    return DRAFTING;
  }
  return null;
}

/** "ENG-617", "Planning ENG-617", or what the task did: "Drafting tickets", "Figma test". */
function titleOf(task: Pick<AgentTask, "kind" | "ticketKey" | "firstTitle" | "secondTitle" | "endTitle">): string {
  if (task.ticketKey) return task.kind === "plan" ? `Planning ${task.ticketKey}` : task.ticketKey;
  return whatOf(task) ?? "Agent worker";
}

const msOf = (iso: string | null | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** Where the Runs list says a worker ran: Fargate on AWS, or the runtime of an install without AWS. */
export function workerTrigger(runtime: "aws" | "docker" | "kubernetes" | undefined): string {
  return runtime === "docker" ? "Docker" : runtime === "kubernetes" ? "Kubernetes" : "Fargate";
}

/**
 * One worker's row, as far as its log says, with what ECS says of it: `ecs` is the worker
 * tasks ECS still remembers, by id, or null when ECS could not be asked. A task ECS says is
 * running is running. Without ECS, a task with no end is taken to be running for two hours.
 * How long it took needs a start and an end: its log's, or else ECS's, which keeps a task for
 * an hour after it stopped.
 */
export function agentRowOf(task: AgentTask, ecs: ReadonlyMap<string, TaskSummary> | null, now: number, trigger = "Fargate"): RunnerRow | null {
  const started = firstSeen(task);
  if (!started) return null;
  const listed = ecs?.get(task.taskId);
  let status: CiStatus;
  if (task.status) status = END_TO_STATUS[task.status];
  else if (ecs ? listed !== undefined && listed.lastStatus !== "STOPPED" : now - started < RUN_LIMIT_MS) status = "running";
  else status = "unknown";
  const from = task.startedAt ?? msOf(listed?.createdAt);
  const to = task.endedAt ?? (listed?.lastStatus === "STOPPED" ? msOf(listed.stoppedAt) : null);
  return {
    id: `agent-${task.taskId}`,
    kind: "agent",
    title: titleOf(task),
    repo: task.repo,
    trigger,
    branch: task.branch,
    status,
    durationSeconds: status !== "running" && from !== null && to !== null && to >= from ? Math.round((to - from) / 1000) : null,
    startedAt: new Date(started).toISOString(),
    url: task.pr,
    flaky: false,
    ticketKey: task.ticketKey,
  };
}

/** The row of a task that ECS lists and the log has no line of yet: it has just started. Null for one that stopped. */
export function startingRowOf(task: TaskSummary, trigger = "Fargate"): RunnerRow | null {
  if (task.lastStatus === "STOPPED" || !task.createdAt) return null;
  const ticketKey = ticketOfStartedBy(task.startedBy);
  return {
    id: `agent-${task.taskId}`,
    kind: "agent",
    title: titleOf({ kind: "run", ticketKey, firstTitle: null, secondTitle: null, endTitle: null }),
    repo: null,
    trigger,
    branch: null,
    status: task.lastStatus === "RUNNING" ? "running" : "queued",
    durationSeconds: null,
    startedAt: task.createdAt,
    url: null,
    flaky: false,
    ticketKey,
  };
}

const byTaskId = (ecs: readonly TaskSummary[] | null) => (ecs ? new Map(ecs.map((task) => [task.taskId, task])) : null);

/**
 * The rows of Runners for Autopilot's own workers, newest first. `ecs` is the worker tasks
 * ECS still remembers: a task it says is running is running, and one that has just started
 * shows before its first line is in the log.
 */
export function agentRows(scan: AgentScan | null, ecs: readonly TaskSummary[] | null, now: number, trigger = "Fargate"): RunnerRow[] {
  const rows: RunnerRow[] = [];
  const listed = byTaskId(ecs);
  const seen = new Set<string>();
  for (const task of scan?.tasks.values() ?? []) {
    const row = agentRowOf(task, listed, now, trigger);
    if (!row) continue;
    seen.add(task.taskId);
    rows.push(row);
  }
  for (const task of ecs ?? []) {
    const row = seen.has(task.taskId) ? null : startingRowOf(task, trigger);
    if (row) rows.push(row);
  }
  return rows.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/**
 * The run of each worker row that may be a draft (New task), by the row's id: one ECS started as a
 * draft or whose events say it drafts, and one of no ticket whose kind neither tells. A draft is its
 * person's (team/run-door.ts): Runners cuts these rows by the draft kept under the run's id
 * (team/shown.ts). A row of a ticket, or of a task of another kind, is not here.
 */
export function draftRunsOf(scan: AgentScan | null, ecs: readonly TaskSummary[] | null): Map<string, string> {
  const listed = byTaskId(ecs);
  const runs = new Map<string, string>();
  const seen = new Set<string>();
  const maybe = (taskId: string, runId: string | null | undefined, what: string | null, startedBy: string | undefined) => {
    if (!runId || ticketOfStartedBy(startedBy) !== null) return;
    const kind = taskKindOf(startedBy);
    if (kind !== null ? kind !== "draft" : what !== null && what !== DRAFTING) return;
    runs.set(`agent-${taskId}`, runId);
  };
  for (const task of scan?.tasks.values() ?? []) {
    seen.add(task.taskId);
    if (task.ticketKey) continue;
    const ecsTask = listed?.get(task.taskId);
    maybe(task.taskId, task.runId ?? ecsTask?.runId, whatOf(task), ecsTask?.startedBy);
  }
  for (const task of ecs ?? []) if (!seen.has(task.taskId)) maybe(task.taskId, task.runId, null, task.startedBy);
  return runs;
}

/** Whether a line of a worker's stream is one the list's search finds (START_PATTERN, EVENT_PATTERN). */
function searched(message: string): "start" | "event" | null {
  const event = parseRunEventLine(message.trimEnd());
  if (event) return event.kind === "end" || event.seq === 1 || event.seq === 2 ? "event" : null;
  return message.includes(", branch ") || message.includes(": planning ") ? "start" : null;
}

/**
 * One worker's row from its own stream, read whole, as the list makes it from what its search
 * finds: the same lines, read the same way. Null when the stream says nothing of the task and
 * ECS does not list it as started.
 */
export function agentRowFromStream(
  taskId: string,
  lines: readonly { message: string; at: number }[],
  ecs: readonly TaskSummary[] | null,
  now: number,
  trigger = "Fargate",
): { row: RunnerRow; task: AgentTask | null } | null {
  const stream = `run/worker/${taskId}`;
  const starts: LogLine[] = [];
  const events: LogLine[] = [];
  for (const line of lines) {
    const kind = searched(line.message);
    if (kind === "start") starts.push({ stream, at: line.at, message: line.message });
    else if (kind === "event") events.push({ stream, at: line.at, message: line.message });
  }
  const tasks = new Map<string, AgentTask>();
  mergeLines(tasks, starts, events);
  const task = tasks.get(stream) ?? null;
  const row = task ? agentRowOf(task, byTaskId(ecs), now, trigger) : null;
  if (row) return { row, task };
  const listed = ecs?.find((one) => one.taskId === taskId);
  const starting = listed ? startingRowOf(listed, trigger) : null;
  return starting ? { row: starting, task: null } : null;
}

// --- The fix loop ---------------------------------------------------------------------

/** What an agent's fix loop did about one failed run. */
export interface FixRead {
  attempt: { number: number; of: number } | null;
  diagnosis: string | null;
}

const NO_FIX: FixRead = { attempt: null, diagnosis: null };
const FIX_TTL_MS = 60_000;
const DIAGNOSIS_CHARS = 1_200;

interface FixSpan {
  number: number;
  of: number;
  /** The commit the fix pushed, as its event names it. */
  pushed: string | null;
  notes: string[];
}

/**
 * Which fix worked on a failure, from one task's "CI checks" events in order. A failure on a
 * commit that fix N pushed is fix N+1's to work on; any other failure is the first fix's.
 */
export function fixFor(events: readonly RunEvent[], sha: string): FixRead {
  const spans: FixSpan[] = [];
  let current: FixSpan | null = null;
  for (const event of events) {
    const fixing = event.title === "Claude Code is fixing the failed checks" ? /^fix (\d+) of (\d+)$/.exec(event.meta ?? "") : null;
    if (fixing) {
      current = { number: Number(fixing[1]), of: Number(fixing[2]), pushed: null, notes: [] };
      spans.push(current);
      continue;
    }
    if (!current) continue;
    if (/^Pushed fix \d+ of \d+$/.test(event.title)) current.pushed = event.meta ?? null;
    else if (event.kind === "note" && event.title === "Claude" && event.note) current.notes.push(event.note);
  }
  if (spans.length === 0) return NO_FIX;
  const after = spans.findIndex((span) => sameCommit(span.pushed, sha));
  const span = after === -1 ? spans[0] : spans[after + 1];
  if (!span) return NO_FIX;
  const said = span.notes[span.notes.length - 1];
  return {
    attempt: { number: span.number, of: span.of },
    diagnosis: said ? cleanTail(said.trim(), DIAGNOSIS_CHARS) || null : null,
  };
}

/**
 * What Autopilot's fix loop did about a failed run on one of its branches: the worker task
 * that worked on the branch before the run began is searched for its "CI checks" events.
 * Null when that cannot be known: no log group, or the log could not be searched.
 */
export async function fixLoopFor(
  deps: Deps,
  run: { repo: RepoKey; branch: string | null; sha: string; createdAt: string },
  what: string,
): Promise<FixRead | null> {
  if (!run.branch) return NO_FIX;
  const logs = deps.ui.ops.workerLogs;
  if (!logs) return null;
  const { scan } = await scanAgents(deps, what);
  if (!scan) return null;
  const created = Date.parse(run.createdAt);
  const task = [...scan.tasks.values()]
    .filter((t) => t.repo === run.repo && t.branch === run.branch && t.startedAt !== null && t.startedAt <= created)
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
  if (!task || task.startedAt === null) return NO_FIX;

  const key = `${task.stream} ${run.sha}`;
  const memory = deps.ui.ops.memory.fixes;
  const kept = memory.get(key);
  if (kept && deps.now() - kept.at < FIX_TTL_MS) return kept.value;
  try {
    const found = await logs.search({
      pattern: CHECKS_PATTERN,
      since: task.startedAt - MINUTE_MS,
      until: deps.now(),
      streams: [task.stream],
      maxPages: 5,
      budgetMs: 5_000,
    });
    const events = found.lines
      .map((line) => parseRunEventLine(line.message.trimEnd()))
      .filter((event): event is RunEvent => event !== null)
      .sort((a, b) => a.seq - b.seq);
    const value = fixFor(events, run.sha);
    if (memory.size >= 200) memory.clear();
    memory.set(key, { at: deps.now(), value });
    return value;
  } catch (error) {
    deps.recent.note(what, `The fix loop's log could not be searched: ${safeReason(error)}`);
    return kept?.value ?? null;
  }
}
