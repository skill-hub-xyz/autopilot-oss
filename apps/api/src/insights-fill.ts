import {
  repositories,
  foldSteps,
  nextRev,
  parseRunEventLine,
  pullMergeKey,
  readPullMerge,
  readRunRecord,
  repoFullName,
  rowRunOf,
  runFilled,
  runRecordKey,
  withAssignees,
  withRowMerge,
  withRowRun,
  readInsightsRows,
  INSIGHTS_TICKETS_KEY,
  type EndReason,
  type FilledFacts,
  type FoldEvent,
  type InsightsRow,
  type InsightsRows,
  type TicketLinear,
  type LimitWait,
  type PullMerge,
  type RowMerge,
  type RunRecord,
} from "@autopilot/core";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import { safeReason } from "./errors";
import { questionsIn } from "./home";
import { changeRows } from "./insights-rows";
import { NOTE_MARKER, readNote, readNotes, type NoteKind } from "./messages";
import type { Deps } from "./ports";
import { keptRepoToken } from "./repo-tokens";
import { appLoginOf } from "./web/development/facts";
import { runRecords, type RunRecord as NoteRun } from "./web/runs/notes";
import { AGAIN, untilWritten } from "./web/tickets/record";

/**
 * Insights' fill of the past (docs/how-it-works.md, "What it keeps"): once, by the tick, in small
 * slices, the runs from before records began are given records from what is still known of them,
 * and the records that lack their ending, pull request or steps are completed. Never what a record
 * already says is changed (core's runFilled).
 *
 * Three services, each with its own small budget a tick, each stopped for FILL_BACKOFF_MS by any
 * refusal or failure, and nothing started past FILL_MS of the tick or with under FILL_RESERVE_MS
 * of the function's time left. An item that fails FILL_TRIES times running (a ticket gone, a
 * stream that cannot be read, a pull request the App cannot see) is dropped with a note, so one
 * bad item never holds the past back. A run younger than LIVE_ENDED_MS since its end, or still
 * going and started within LIVE_STARTED_MS, is the live path's: the fill leaves it alone.
 * - Linear (LINEAR_PER_TICK requests): the team's tickets with Autopilot's notes, changed within
 *   FILL_DAYS days, a page at a time, and once more from when the listing began, for tickets
 *   that changed meanwhile. Each run its notes name gets a record (start, end, repository,
 *   model, how it ended, who stopped it, its pull request, what it used).
 * - CloudWatch Logs (LOG_READS_PER_TICK reads, each up to three pages): the runs started within
 *   the log group's 30 days, the oldest first, as they are the next to go. Their events are folded
 *   into steps by the fold the worker uses. A run in whose events the fold knows nothing is kept
 *   plain (working and waiting).
 * - GitHub (GITHUB_PER_TICK requests): each pull request the notes name, for when it was opened,
 *   merged, and by whom. A merge GitHub says the App's bot made was a press of Merge before the
 *   person was kept: its person is not recorded. Once the past is done, each open pull request of
 *   the rows is looked at once in WATCH_EVERY_MS at most, for merges made on GitHub from now on;
 *   when none is due the fill reads its place and nothing else.
 *
 * - Linear again (ASSIGNEES_PER_TICK tickets a tick, 50 to a request): whose each row's ticket is
 *   (its assignee now and who created it: for a ticket from before rows kept them, the best that can be known), for the
 *   one rule of whose a ticket is (core's whose.ts). Done once no row is left without it, after the
 *   past is filled; from then on a run's start and Home's board keep it.
 *
 * It keeps its place in config/insights/fill.json, can be run again safely (a run with what it
 * needs is left as it is), writes each big document (the rows, the daily lines) at most once a
 * tick, and ends the past by itself. It never fails the tick, and does nothing while the team is
 * not known.
 */

export const FILL_KEY = "config/insights/fill.json";
export const FILL_DAYS = 190;
export const LINEAR_PER_TICK = 3;
export const LOG_READS_PER_TICK = 2;
export const GITHUB_PER_TICK = 4;
/** Rows asked whose they are, a tick: two of Linear's requests of 50. */
export const ASSIGNEES_PER_TICK = 100;
/** After a refusal or a failure, a service is not asked again by the fill for this long. */
export const FILL_BACKOFF_MS = 15 * 60_000;
/** The share of the tick's minute the fill may take: nothing new is started after it. */
export const FILL_MS = 10_000;
/** Nothing is started with less than this of the function's time left. */
export const FILL_RESERVE_MS = 20_000;
/** An item that fails this many times running is dropped. */
export const FILL_TRIES = 3;
/** A run that ended within this is left to the live path. */
export const LIVE_ENDED_MS = 30 * 60_000;
/** A run with no end in its notes is taken once it started this long ago. */
export const LIVE_STARTED_MS = 2 * 86_400_000;
/** Once the past is done, an open pull request is looked at no more often than this. */
export const WATCH_EVERY_MS = 15 * 60_000;
/** The log group keeps 30 days; a run a day younger than that is still worth a read. */
const LOG_DAYS = 29;
const TICKETS_PER_PAGE = 25;
const NOTES_PER_TICKET = 50;
const QUEUE_MAX = 3_000;
const PARTIAL_EVENTS_MAX = 2_000;
const CLOSED_MAX = 500;
const DAY_MS = 86_400_000;

type Service = "linear" | "logs" | "github";

interface LogItem {
  runId: string;
  taskId: string;
  startedAt: number;
}
interface PullItem {
  url: string;
  ticket: string;
  runIds: string[];
}

export interface FillState {
  v: 1;
  /**
   * The Linear listing: its next page, and whether it is done. Pass 1 lists from FILL_DAYS ago;
   * pass 2 once more from when pass 1 began (`began`), for tickets that changed meanwhile.
   */
  linear: { after: string | null; done: boolean; since: string; pass: 1 | 2; began: string };
  /** Tickets read alone: their notes did not all come with the page (no `notes`), or time ran out on the page. */
  notes: { id: string; key: string; title: string; notes?: BoardNote[] }[];
  logs: LogItem[];
  /** The run whose stream is being read, across ticks. */
  partial: { runId: string; taskId: string; token: string; events: FoldEvent[] } | null;
  pulls: PullItem[];
  retry: Partial<Record<Service, number>>;
  /** Failures running of the item at the head of a service's queue. */
  fails: Partial<Record<Service, { id: string; n: number }>>;
  /** When the past was done. Null: not yet. */
  doneAt: number | null;
  /**
   * Once done: when each open pull request of the rows is next due a look, when the next look of
   * any is due (epoch ms), and those found closed unmerged.
   */
  watch: { due: Record<string, number>; nextAt: number; closed: string[] };
  /** When every row had whose it is (its assignee) filled from Linear. Null: not yet. */
  assigneesAt: number | null;
}

const emptyFill = (nowMs: number): FillState => ({
  v: 1,
  linear: { after: null, done: false, since: new Date(nowMs - FILL_DAYS * DAY_MS).toISOString(), pass: 1, began: new Date(nowMs).toISOString() },
  notes: [],
  logs: [],
  partial: null,
  pulls: [],
  retry: {},
  fails: {},
  doneAt: null,
  watch: { due: {}, nextAt: 0, closed: [] },
  assigneesAt: null,
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The fill's place as kept, or a new one when there is none or it cannot be read. */
export function readFill(value: unknown, nowMs: number): FillState {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.linear)) return emptyFill(nowMs);
  const fresh = emptyFill(nowMs);
  const linear = value.linear;
  return {
    v: 1,
    linear: {
      after: typeof linear.after === "string" ? linear.after : null,
      done: linear.done === true,
      since: typeof linear.since === "string" ? linear.since : fresh.linear.since,
      pass: linear.pass === 2 ? 2 : 1,
      began: typeof linear.began === "string" ? linear.began : fresh.linear.began,
    },
    notes: Array.isArray(value.notes) ? (value.notes as FillState["notes"]).filter((one) => isRecord(one) && typeof one.id === "string").slice(0, 200) : [],
    logs: Array.isArray(value.logs) ? (value.logs as LogItem[]).filter((one) => isRecord(one) && typeof one.runId === "string" && typeof one.taskId === "string").slice(0, QUEUE_MAX) : [],
    partial:
      isRecord(value.partial) && typeof value.partial.runId === "string" && Array.isArray(value.partial.events)
        ? (value.partial as FillState["partial"])
        : null,
    pulls: Array.isArray(value.pulls) ? (value.pulls as PullItem[]).filter((one) => isRecord(one) && typeof one.url === "string").slice(0, QUEUE_MAX) : [],
    retry: isRecord(value.retry) ? (value.retry as FillState["retry"]) : {},
    fails: isRecord(value.fails) ? (value.fails as FillState["fails"]) : {},
    doneAt: typeof value.doneAt === "number" ? value.doneAt : null,
    watch: isRecord(value.watch)
      ? {
          due: isRecord(value.watch.due) ? (value.watch.due as Record<string, number>) : {},
          nextAt: typeof value.watch.nextAt === "number" ? value.watch.nextAt : 0,
          closed: Array.isArray(value.watch.closed) ? (value.watch.closed as string[]).slice(-CLOSED_MAX) : [],
        }
      : fresh.watch,
    assigneesAt: typeof value.assigneesAt === "number" ? value.assigneesAt : null,
  };
}

/** Why a run ended, as far as its note on the ticket tells: never guessed past it. */
export function reasonFromNote(kind: NoteKind, body: string, stoppedBy: string | null): EndReason | null {
  if (stoppedBy !== null && kind !== "pr_opened" && kind !== "no_changes" && kind !== "planned") return "stopped";
  switch (kind) {
    case "pr_opened":
      return "pr_opened";
    case "no_changes":
      return "no_changes";
    case "planned":
      return "planned";
    case "pull_over":
      return "pull_over";
    case "stopped":
      return "stopped";
    case "timed_out":
      return "time_limit";
    case "interrupted":
    case "worker_quiet":
    case "worker_not_started":
      return "lost";
    case "blocked":
    case "no_plan": {
      const headline = readNote(body)?.headline ?? "";
      if (/^paused for your answers/.test(headline) || questionsIn(body).length > 0) return "question";
      if (/conflict markers/.test(body)) return "conflict";
      return null;
    }
    case "failed":
      return "error";
    default:
      return null;
  }
}

const iso = (at: string | null): number | null => {
  const ms = at === null ? NaN : Date.parse(at);
  return Number.isFinite(ms) ? ms : null;
};

/** What a ticket's notes say of each of its runs, as the fill keeps it. */
export function factsFromNotes(issue: Pick<BoardIssue, "identifier" | "title" | "notes">): { runId: string; taskId: string | null; facts: FilledFacts }[] {
  const bodies = issue.notes.map((note) => note.body);
  const read = readNotes(bodies);
  return runRecords(issue.notes).map((run: NoteRun) => {
    const endIndex = read.findIndex((note) => note?.runId === run.runId && note.state === "ended");
    const body = endIndex === -1 ? "" : bodies[endIndex]!;
    const stoppedBy = run.stoppedBy === "" ? null : run.stoppedBy;
    const repo = run.repo === null ? null : repositories().find((one) => one.key === run.repo);
    const facts: FilledFacts = {
      ticket: issue.identifier,
      title: issue.title,
      kind: run.planning ? "plan" : run.repo !== null ? "code" : null,
      repos: repo ? [repoFullName(repo)] : [],
      model: run.claude?.model ?? null,
      effort: run.claude?.effort ?? null,
      startedAt: iso(run.startedAt),
      endedAt: iso(run.endedAt),
      ending: run.ending === null ? null : { note: run.ending, reason: reasonFromNote(run.ending, body, stoppedBy) },
      stoppedBy,
      pr: run.pullUrl === null ? null : { url: run.pullUrl, openedAt: null, added: run.addsTo !== null },
      noteUsage: run.usage,
    };
    return { runId: run.runId, taskId: run.taskId, facts };
  });
}

/** What one tick of the fill did, for the tick's line. */
interface Slice {
  records: Map<string, RunRecord>;
  merges: { ticket: string; merge: RowMerge }[];
  /** Whose each ticket is in Linear, by key: its assignee's and its creator's ids, or null. */
  assignees: Map<string, TicketLinear>;
  said: string[];
  /** Whether there is time to start another request. */
  inTime: () => boolean;
  /** The item being worked on, and how to drop it from its queue. */
  head: { service: Service; id: string; drop: () => void } | null;
}

async function changeRecordAlone(deps: Deps, runId: string, change: (record: RunRecord | null) => RunRecord | null): Promise<RunRecord | null> {
  const objects = deps.ui.development.writes!;
  const key = runRecordKey(runId);
  return untilWritten(deps, async () => {
    const there = await objects.getJsonTagged(key);
    const read = there === null ? null : readRunRecord(there.value, runId);
    const changed = change(read);
    if (changed === null) return null;
    const next = nextRev(read, changed);
    const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
    return (await objects.putJsonIf(key, next, condition)) !== null ? next : AGAIN;
  });
}

/** Completes a run's record from what the fill learned, and keeps it for the slice's one write of the rows. */
async function fillRecord(deps: Deps, slice: Slice, runId: string, facts: FilledFacts): Promise<RunRecord | null> {
  if (!/^[\w-]{1,64}$/.test(runId)) return null;
  const written = await changeRecordAlone(deps, runId, (record) => runFilled(record, runId, deps.now(), facts));
  if (written !== null) slice.records.set(runId, written);
  return written;
}

/**
 * The fill's part of the tick. Returns a few words when it did something, else "". Never throws.
 * `timeLeft`: how much of the function's time is left, when Lambda says.
 */
export async function fillTick(deps: Deps, options: { teamKnown?: boolean; timeLeft?: () => number } = {}): Promise<string> {
  if (options.teamKnown === false) return "";
  const objects = deps.ui.development.writes;
  if (!objects) return "";
  const began = deps.now();
  const inTime = () => deps.now() - began < FILL_MS && (options.timeLeft === undefined || options.timeLeft() >= FILL_RESERVE_MS);
  if (!inTime()) return "";
  try {
    const there = await objects.getJsonTagged(FILL_KEY);
    const state = readFill(there?.value, deps.now());
    // Done, whose each row is known, and no open pull request due a look: its place is all it reads.
    if (state.doneAt !== null && state.assigneesAt !== null && state.watch.nextAt > deps.now()) return "";
    const before = JSON.stringify(state);
    const slice: Slice = { records: new Map(), merges: [], assignees: new Map(), said: [], inTime, head: null };
    const may = (service: Service) => (state.retry[service] ?? 0) <= deps.now();
    const failed = (service: Service, error: unknown) => {
      const head = slice.head?.service === service ? slice.head : null;
      slice.head = null;
      if (head) {
        const kept = state.fails[service];
        const n = kept?.id === head.id ? kept.n + 1 : 1;
        if (n >= FILL_TRIES) {
          head.drop();
          delete state.fails[service];
          deps.recent.note("insights fill", `${service}: left out ${head.id} after ${FILL_TRIES} failures running: ${safeReason(error)}`);
          return;
        }
        state.fails[service] = { id: head.id, n };
      }
      state.retry[service] = deps.now() + FILL_BACKOFF_MS;
      deps.recent.note("insights fill", `${service} refused or failed; tried again after ${FILL_BACKOFF_MS / 60_000} min: ${safeReason(error)}`);
    };

    if (state.doneAt === null) {
      if (may("linear")) await linearSlice(deps, state, slice).catch((error) => failed("linear", error));
      if (may("logs")) await logsSlice(deps, state, slice).catch((error) => failed("logs", error));
      if (may("github")) await pullsSlice(deps, state, slice).catch((error) => failed("github", error));
      if (state.linear.done && state.notes.length === 0 && state.logs.length === 0 && state.partial === null && state.pulls.length === 0) {
        state.doneAt = deps.now();
        deps.recent.note("insights fill", "the past is filled");
      }
    } else if (may("github") && state.watch.nextAt <= deps.now()) {
      await watchSlice(deps, state, slice).catch((error) => failed("github", error));
    }
    if (state.assigneesAt === null && may("linear")) await assigneesSlice(deps, state, slice).catch((error) => failed("linear", error));

    // The rows, once.
    if (slice.records.size > 0 || slice.merges.length > 0 || slice.assignees.size > 0) {
      await changeRows(deps, (doc) => {
        let next: InsightsRows | null = doc;
        let changed = false;
        for (const record of slice.records.values()) {
          if (record.ticket === null) continue;
          const one = withRowRun(next, record.ticket, record.title, rowRunOf(record), deps.now());
          if (one !== null) [next, changed] = [one, true];
        }
        for (const { ticket, merge } of slice.merges) {
          const one = withRowMerge(next, ticket, merge, deps.now());
          if (one !== null) [next, changed] = [one, true];
        }
        const whose = withAssignees(next, slice.assignees);
        if (whose !== null) [next, changed] = [whose, true];
        return changed ? next : null;
      });
    }
    if (JSON.stringify(state) !== before) {
      const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
      // Another copy wrote its place meanwhile: this slice is done again later, which changes nothing.
      await objects.putJsonIf(FILL_KEY, state, condition);
    }
    if (slice.records.size > 0) slice.said.unshift(`${slice.records.size} run${slice.records.size === 1 ? "" : "s"} filled`);
    if (slice.assignees.size > 0) slice.said.push(`whose ${slice.assignees.size} ticket${slice.assignees.size === 1 ? " is" : "s are"} known`);
    return slice.said.length > 0 ? `insights: ${slice.said.join(", ")}` : "";
  } catch (error) {
    deps.recent.note("insights fill", `the fill did nothing this minute: ${safeReason(error)}`);
    return "";
  }
}

/**
 * Whose each row's ticket is, for the rows that do not say: its assignee and who created it, asked
 * of Linear, ASSIGNEES_PER_TICK a tick. A ticket Linear does not have is nobody's. Done once the
 * past is filled and every row says. A port that gives assignees alone fills those.
 */
async function assigneesSlice(deps: Deps, state: FillState, slice: Slice): Promise<void> {
  const linear = await deps.linear();
  if (!linear.ticketPeople && !linear.assignees) {
    if (state.doneAt !== null) state.assigneesAt = deps.now();
    return;
  }
  if (!slice.inTime()) return;
  const rows = readInsightsRows((await deps.ui.development.writes!.getJsonTagged(INSIGHTS_TICKETS_KEY))?.value)?.rows ?? [];
  // The rows not yet saying, and those this tick's records are about to make.
  const says = (row: InsightsRow) => row.assignee !== undefined && (row.creator !== undefined || !linear.ticketPeople);
  const known = new Set(rows.filter(says).map((row) => row.key));
  const unknown = [...new Set([...rows.map((row) => row.key), ...[...slice.records.values()].flatMap((record) => (record.ticket ? [record.ticket] : []))])].filter((key) => !known.has(key));
  const some = unknown.slice(0, ASSIGNEES_PER_TICK);
  if (some.length > 0) {
    if (linear.ticketPeople) {
      const asked = await linear.ticketPeople(deps.env.teamKey, some);
      for (const key of some) {
        const one = asked.get(key);
        slice.assignees.set(key, { assignee: one?.assignee?.id ?? null, creator: one?.creator ?? null });
      }
    } else {
      const asked = await linear.assignees!(deps.env.teamKey, some);
      for (const key of some) slice.assignees.set(key, { assignee: asked.get(key)?.id ?? null });
    }
  }
  if (unknown.length <= some.length && state.doneAt !== null) state.assigneesAt = deps.now();
}

/** Whether the live path still has the run: ended under LIVE_ENDED_MS ago, or going and started under LIVE_STARTED_MS ago. */
export function isLive(facts: Pick<FilledFacts, "startedAt" | "endedAt">, nowMs: number): boolean {
  if (facts.endedAt !== null) return nowMs - facts.endedAt <= LIVE_ENDED_MS;
  return facts.startedAt === null || nowMs - facts.startedAt <= LIVE_STARTED_MS;
}

/** The runs a ticket's notes name: records filled, and their streams and pull requests queued. A live run is left alone. */
async function takeTicket(deps: Deps, state: FillState, slice: Slice, issue: Pick<BoardIssue, "identifier" | "title" | "notes">): Promise<void> {
  const logsFrom = deps.now() - LOG_DAYS * DAY_MS;
  for (const { runId, taskId, facts } of factsFromNotes(issue)) {
    if (isLive(facts, deps.now())) continue;
    const record = (await fillRecord(deps, slice, runId, facts)) ?? readRunRecord((await deps.ui.development.writes!.getJsonTagged(runRecordKey(runId)))?.value, runId);
    if (record === null) continue;
    const started = record.startedAt ?? facts.startedAt;
    if (record.stepsFrom === null && taskId !== null && started !== null && started >= logsFrom && !state.logs.some((one) => one.runId === runId)) {
      state.logs.push({ runId, taskId, startedAt: started });
    }
    const url = record.pr?.url ?? facts.pr?.url;
    if (url && facts.ticket) {
      const kept = state.pulls.find((one) => one.url === url);
      if (kept) {
        if (!kept.runIds.includes(runId)) kept.runIds.push(runId);
      } else state.pulls.push({ url, ticket: facts.ticket, runIds: [runId] });
    }
  }
  // The oldest first: they are the next to leave the log group.
  state.logs.sort((a, b) => a.startedAt - b.startedAt);
  state.logs = state.logs.slice(0, QUEUE_MAX);
  state.pulls = state.pulls.slice(0, QUEUE_MAX);
}

async function linearSlice(deps: Deps, state: FillState, slice: Slice): Promise<void> {
  const linear = await deps.linear();
  let asked = 0;
  // Tickets to read alone, first: those whose notes did not all come with their page, and the
  // rest of a page time ran out on.
  while (state.notes.length > 0 && asked < LINEAR_PER_TICK && slice.inTime()) {
    const one = state.notes[0]!;
    slice.head = { service: "linear", id: one.key, drop: () => state.notes.shift() };
    const notes = one.notes ?? (asked++, await linear.notes(one.id, NOTE_MARKER));
    await takeTicket(deps, state, slice, { identifier: one.key, title: one.title, notes });
    state.notes.shift();
    slice.head = null;
    if (state.fails.linear?.id === one.key) delete state.fails.linear;
  }
  if (!linear.pastTickets) {
    state.linear.done = true;
    return;
  }
  while (!state.linear.done && asked < LINEAR_PER_TICK && slice.inTime()) {
    asked += 1;
    const page = await linear.pastTickets({
      teamKey: deps.env.teamKey,
      marker: NOTE_MARKER,
      since: state.linear.since,
      first: TICKETS_PER_PAGE,
      notes: NOTES_PER_TICKET,
      after: state.linear.after,
    });
    // The cursor moves on: what this tick has no time for is read alone later.
    state.linear.after = page.next;
    for (const issue of page.issues) {
      const whole = issue.notes.length < NOTES_PER_TICKET;
      if (whole && slice.inTime()) await takeTicket(deps, state, slice, issue);
      else state.notes.push({ id: issue.id, key: issue.identifier, title: issue.title, ...(whole ? { notes: issue.notes } : {}) });
    }
    if (page.next === null) {
      if (state.linear.pass === 1) {
        // Once more from when the listing began: a ticket changed meanwhile slipped past the cursor.
        state.linear = { ...state.linear, pass: 2, after: null, since: state.linear.began };
      } else state.linear.done = true;
    }
  }
}

async function logsSlice(deps: Deps, state: FillState, slice: Slice): Promise<void> {
  if (state.logs.length === 0 && state.partial === null) return;
  const logs = deps.ui.runs.logs;
  if (!logs) {
    state.logs = [];
    state.partial = null;
    return;
  }
  const oldest = deps.now() - 30 * DAY_MS;
  let reads = 0;
  while (reads < LOG_READS_PER_TICK && slice.inTime()) {
    if (state.partial === null) {
      // Gone from the log group already: those keep their plain bar.
      while (state.logs.length > 0 && state.logs[0]!.startedAt < oldest) state.logs.shift();
      const next = state.logs.shift();
      if (!next) return;
      state.partial = { runId: next.runId, taskId: next.taskId, token: "", events: [] };
    }
    const partial = state.partial;
    slice.head = { service: "logs", id: partial.runId, drop: () => (state.partial = null) };
    reads += 1;
    const page = await logs.read(partial.taskId, partial.token || undefined);
    slice.head = null;
    if (state.fails.logs?.id === partial.runId) delete state.fails.logs;
    let ended = page === null;
    for (const line of page?.lines ?? []) {
      const event = parseRunEventLine(line.message);
      if (!event || event.runId !== partial.runId) continue;
      if (partial.events.length < PARTIAL_EVENTS_MAX) {
        partial.events.push({
          seq: event.seq,
          ts: event.ts,
          phase: event.phase,
          kind: event.kind,
          title: event.title,
          ...(event.step ? { step: event.step } : {}),
          ...(event.verdict ? { verdict: event.verdict } : {}),
          ...(event.round ? { round: event.round } : {}),
          ...(event.by ? { by: event.by } : {}),
          ...(event.auto ? { auto: true } : {}),
          ...(event.askId ? { askId: event.askId } : {}),
          ...(event.ask ? { ask: { askId: event.ask.askId, kind: event.ask.kind } } : {}),
        });
      }
      if (event.kind === "end") ended = true;
    }
    if (page !== null && !ended && page.lines.length > 0 && page.next && page.next !== partial.token) {
      partial.token = page.next;
      continue;
    }
    // The stream is read: its steps, when the fold knows something of them.
    state.partial = null;
    const folded = foldSteps(partial.events);
    if (!folded.known) continue;
    const waits: LimitWait[] = folded.limits.map((one) => ({ step: "work", from: one.from, to: one.to, window: null }));
    await fillRecord(deps, slice, partial.runId, {
      ...NO_FACTS,
      steps: { steps: folded.steps, cut: folded.cut, waits, prOpenedAt: folded.prOpenedAt },
    });
  }
}

const NO_FACTS: FilledFacts = { ticket: null, kind: null, repos: [], model: null, effort: null, startedAt: null, endedAt: null, ending: null, stoppedBy: null, pr: null, noteUsage: null };

/** A pull request as GitHub has it: its opening onto its runs' records, its merge onto its row. */
async function lookAtPull(deps: Deps, slice: Slice, item: PullItem, bot: string | null): Promise<"open" | "merged" | "closed" | null> {
  const found = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/i.exec(item.url);
  if (!found) return null;
  const [, owner, name, number] = found as unknown as [string, string, string, string];
  const token = await keptRepoToken(deps, owner, name, "pulls");
  const pull = await deps.repo(token, owner, name).pull(Number(number));
  if (pull === null) return null;
  const opened = pull.openedAt ? Date.parse(pull.openedAt) : NaN;
  if (Number.isFinite(opened)) {
    for (const runId of item.runIds) await fillRecord(deps, slice, runId, { ...NO_FACTS, prOpenedAt: opened });
  }
  if (pull.state === "merged" && pull.endedAt) {
    const objects = deps.ui.development.writes!;
    const key = pullMergeKey(owner, name, Number(number));
    const kept = key === null ? null : readPullMerge((await objects.getJsonTagged(key))?.value);
    const byBot = pull.mergedBy !== null && bot !== null && pull.mergedBy.toLowerCase() === `${bot}[bot]`.toLowerCase();
    const merge: PullMerge = kept ?? {
      v: 1,
      repo: `${owner}/${name}`,
      number: Number(number),
      ticket: item.ticket,
      mergedAt: Date.parse(pull.endedAt),
      // Merged by the App's bot: a press of Merge in Autopilot before the person was kept.
      mergedBy: byBot ? null : pull.mergedBy,
      how: byBot ? "autopilot" : "github",
    };
    if (kept === null && key !== null) await objects.putJsonIf(key, merge, { ifNoneMatch: "*" });
    slice.merges.push({ ticket: item.ticket, merge: { url: item.url, at: merge.mergedAt, by: merge.mergedBy, how: merge.how } });
  }
  return pull.state;
}

async function pullsSlice(deps: Deps, state: FillState, slice: Slice): Promise<void> {
  if (state.pulls.length === 0) return;
  const bot = await appLoginOf(deps);
  let asked = 0;
  while (state.pulls.length > 0 && asked < GITHUB_PER_TICK && slice.inTime()) {
    asked += 1;
    const item = state.pulls[0]!;
    slice.head = { service: "github", id: item.url, drop: () => state.pulls.shift() };
    await lookAtPull(deps, slice, item, bot);
    state.pulls.shift();
    slice.head = null;
    if (state.fails.github?.id === item.url) delete state.fails.github;
  }
}

/** Once the past is done: each open pull request of the rows, at most once in WATCH_EVERY_MS, for merges made on GitHub. */
async function watchSlice(deps: Deps, state: FillState, slice: Slice): Promise<void> {
  const objects = deps.ui.development.writes!;
  const rows = readInsightsRows((await objects.getJsonTagged(INSIGHTS_TICKETS_KEY))?.value);
  const now = deps.now();
  const open: PullItem[] = [];
  for (const row of rows?.rows ?? []) {
    for (const run of row.runs) {
      const url = run.pr?.url;
      if (!url || row.merges.some((one) => one.url.toLowerCase() === url.toLowerCase()) || state.watch.closed.includes(url)) continue;
      if (!open.some((one) => one.url === url)) open.push({ url, ticket: row.key, runIds: [] });
    }
  }
  // Only the open ones are kept.
  const due: Record<string, number> = {};
  for (const item of open) due[item.url] = state.watch.due[item.url] ?? 0;
  state.watch.due = due;
  const bot = open.some((item) => due[item.url]! <= now) ? await appLoginOf(deps) : null;
  let asked = 0;
  for (const item of open.sort((a, b) => due[a.url]! - due[b.url]!)) {
    if (due[item.url]! > now || asked >= GITHUB_PER_TICK || !slice.inTime()) break;
    asked += 1;
    due[item.url] = now + WATCH_EVERY_MS;
    const state_ = await lookAtPull(deps, slice, item, bot);
    if (state_ === "closed") state.watch.closed = [...state.watch.closed, item.url].slice(-CLOSED_MAX);
    if (state_ !== "open") delete due[item.url];
  }
  // A new pull request on the rows is found within WATCH_EVERY_MS.
  state.watch.nextAt = Math.min(now + WATCH_EVERY_MS, ...Object.values(due).map((at) => Math.max(at, now + 1)));
  if (Object.values(due).some((at) => at <= now)) state.watch.nextAt = now;
}
