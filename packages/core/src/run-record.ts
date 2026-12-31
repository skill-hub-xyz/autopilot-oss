import { keptTitle } from "./usage-rollup";
import { readLimitReadings, readLimitWaits, type LimitReading, type LimitWait, type RunBilling } from "./plan-limit";
import { USAGE_MAX_SESSIONS, readUsage, readUsageTotal, type SessionUsage, type UsageTotal } from "./usage";
import { boundSteps, readRunSteps, type RunStep } from "./insights-steps";
import type { AskKind } from "./ask";
import type { ReviewVerdict } from "./events";
import type { RunOwner } from "./screens/team";
import { readClaudePlan, type ClaudePlan } from "./claude-plan";
import { RECORD_READS, readRunRead, type RunRead } from "./run-context";

/**
 * A run's own record (docs/how-it-works.md, "What runs used"): one small document per run in the
 * bucket's config/ folder, written by the control function as the run's task starts and again as
 * the run hands in its result. It is what the Usage page reads for one run or ticket; the daily
 * roll-up (usage-rollup.ts) is what it reads for a period, so the page never reads every record.
 *
 * At the start: the ticket, the repositories, the model and effort, who sent it and when (from
 * the Send, when a person sent it), how its Claude Code signed in (so old figures keep their
 * meaning if the sign-in changes later), and when it started.
 * At the end: when it ended, what it used by company, model and step (each session and call as
 * it was handed in), each wait on the plan's limit as a step with its start, end and window, and
 * the plan's limit as its sessions read it.
 *
 * A run that never hands in its result (stopped hard, or its worker lost) keeps a record with a
 * start and no end. A run from before part 2 has none.
 *
 * For Insights, besides (each may be missing, whatever else the record holds: a record from
 * before them has a start and an end and none of these):
 * - `ending`: how the run ended, as the note on its ticket says (its kind) and finer (`reason`).
 * - `stoppedBy`: who pressed Stop, as they pressed it. `lostAt`: when its worker was found gone
 *   without a result.
 * - `pr`: the pull request it opened or added to, and when it opened it.
 * - `steps`: who had the ball, folded from the run's events (insights-steps.ts), without the waits
 *   on the plan's limit, which `waits` holds. `stepsFrom` says whose fold: the worker's, or the
 *   log group's read back by the fill. Null: not recorded.
 * - `answers`: each answer to the run's questions or plan, with who gave it and when, kept by the
 *   control function as it takes it, also when it comes after the run ended (a paused question).
 *   One Autopilot gave by itself (Settings, Runs) is marked `auto`.
 * - `reads`: each read of another repository the run was given (run-context.ts), kept before its
 *   token was handed out: which repository, at what, why and when. Left out when there are none.
 * Nothing about money by person is kept here or anywhere else for Insights.
 *
 * Bounded besides: RUN_STEPS_MAX steps (insights-steps.ts) and RECORD_ANSWERS answers.
 *
 * Bounded: at most USAGE_MAX_SESSIONS sessions, LIMIT_WAITS_PER_RUN waits and RECORD_READINGS
 * readings, so a record stays under 40 KB. Only Put and Get: nothing is deleted.
 */

export const runRecordKey = (runId: string): string => `config/insights/runs/${runId}.json`;

/** Readings a record keeps: a session's few, for each of a run's sessions, up to this. */
export const RECORD_READINGS = 60;
/** Answers a record keeps: a run asks a few times at most. */
export const RECORD_ANSWERS = 50;

/**
 * Why a run ended, finer than its note on the ticket:
 * - `pr_opened`, `no_changes`, `planned`: it did its work.
 * - `question`: it stopped with Claude's questions, or its plan, for a person.
 * - `limit`: it ended while it waited on the Claude plan's usage limit.
 * - `conflict`: commits that came in while it worked left conflicts it could not settle.
 * - `pull_over`: the pull request it added to was merged or closed on GitHub meanwhile.
 * - `stopped`: a person stopped it (`stoppedBy` says who, when they pressed Stop in Autopilot).
 * - `time_limit`: it reached a time limit.
 * - `lost`: it never handed in a result (its worker stopped without a word).
 * - `error`: anything else.
 */
export const END_REASONS = ["pr_opened", "no_changes", "planned", "question", "limit", "conflict", "pull_over", "stopped", "time_limit", "lost", "error"] as const;
export type EndReason = (typeof END_REASONS)[number];
/** What a worker may say of its own ending: the rest the control function tells from its result. */
export const WORKER_END_REASONS: readonly EndReason[] = ["question", "conflict"];
export const isEndReason = (value: unknown): value is EndReason => (END_REASONS as readonly unknown[]).includes(value);

/** How a run ended: the kind of the note on its ticket (messages.ts's NoteKind), and why. */
export interface RunEnding {
  note: string | null;
  reason: EndReason | null;
}

/** The pull request a run opened, or added to (`added`), and when it opened it. */
export interface RunPull {
  url: string;
  /** Epoch ms. Null: not known, or the run added to a pull request opened before it. */
  openedAt: number | null;
  added: boolean;
}

/** A person's answer to a run's question or plan, or one Autopilot gave by itself (`auto`). */
export interface RunAnswer {
  askId: string;
  turn: AskKind;
  /** Epoch ms. */
  at: number;
  by: string;
  /** For a plan: approved, or sent back. */
  verdict?: Extract<ReviewVerdict, "approved" | "changes">;
  /**
   * Autopilot gave it by itself, by a switch in Settings, Runs: no person's answer and no person's
   * turn (`by` is ask.ts's AUTO_BY). Insights counts it apart (insights-rows.ts).
   */
  auto?: true;
}

export interface RunRecord {
  v: 1;
  runId: string;
  /** The ticket's key, when the run is a ticket's. */
  ticket: string | null;
  /** The ticket's title as the run started, cut as the daily sums keep it. Null when not recorded. */
  title: string | null;
  /** "code" or "plan". Null when not recorded (a record begun at the end). */
  kind: "code" | "plan" | null;
  /** The repositories it may work in: one for a coding run, every one for a planning run. */
  repos: string[];
  /** Claude's model and effort as the task was started with them. Null when not recorded. */
  model: string | null;
  effort: string | null;
  /** Who pressed Send, and when, epoch ms. Null for a ticket labelled in Linear, or a run from before. */
  sentBy: string | null;
  sentAt: number | null;
  /**
   * Whose run it is (Team, step 2): the ticket's assignee as it started, and the person linked to
   * that Linear account. Null: the ticket was unassigned, or the run is from before.
   */
  owner: RunOwner | null;
  /**
   * Linear's id for the account that created the ticket, as the run started: whose the ticket is
   * when nobody has it and nobody sent it (whose.ts). Null: no person. Left out: not recorded.
   */
  creator?: string | null;
  /** Epoch ms, as the control function started it. Null when the start was not recorded (a run from before). */
  startedAt: number | null;
  /** How its Claude Code signed in, as it started. Null when not recorded. */
  billing: RunBilling | null;
  /**
   * Whose Claude plan it used (Team, step 3): as it started, then as its worker handed it in.
   * Null when not recorded (a run from before).
   */
  plan: ClaudePlan | null;
  /** Epoch ms, as it handed in its result. Null while it goes, and for a run that never handed it in. */
  endedAt: number | null;
  /** What it used: each session and call, with its company, model, effort and step. */
  used: SessionUsage[];
  /** Each wait on the plan's limit, in order. */
  waits: LimitWait[];
  /** The plan's limit as its sessions read it, in order. */
  readings: LimitReading[];
  /** How it ended. Null: not recorded (it goes, it was lost, or it is from before). */
  ending: RunEnding | null;
  /** Who pressed Stop on it in Autopilot, by GitHub login, and when. */
  stoppedBy: string | null;
  stoppedAt: number | null;
  /** Epoch ms: its worker was found stopped without handing in a result. */
  lostAt: number | null;
  pr: RunPull | null;
  /** Its steps, without its waits on the plan's limit. Empty with `stepsFrom` null: not recorded. */
  steps: RunStep[];
  /** Steps left out in the middle to keep the bound. */
  stepsCut: number;
  stepsFrom: "worker" | "log" | null;
  answers: RunAnswer[];
  /** Each read of another repository it was given, oldest first (run-context.ts). Left out when there are none. */
  reads?: RunRead[];
  /**
   * For a run filled from the past (Insights' fill): what its note on the ticket says it used,
   * when its record has no sessions of its own. Null otherwise.
   */
  noteUsage: UsageTotal | null;
  /** Epoch ms: when the fill of the past completed this record. Null: it did not. */
  filledAt: number | null;
  /**
   * How many times the record was written: one more at each write. Its ticket's row keeps the run
   * as the record with the highest count said it, so a copy written late never undoes a newer one.
   */
  rev: number;
}

/** What the control function knows of a run as it starts it. */
export interface RunStartFacts {
  ticket: string | null;
  title?: string | null;
  kind: "code" | "plan";
  repos: readonly string[];
  model: string | null;
  effort: string | null;
  sentBy: string | null;
  sentAt: number | null;
  /** Whose run it is, as the ticket's assignee was at the start. Left out: not known. */
  owner?: RunOwner | null;
  /** Linear's id for who created the ticket. Left out: not known. */
  creator?: string | null;
  /** Whose Claude plan it uses. Left out: not known. */
  plan?: ClaudePlan | null;
}

const LINEAR_ID = /^[\w-]{1,64}$/;

/** A run's owner as kept, checked. Null when it is not one. */
export function ownerOf(value: unknown): RunOwner | null {
  if (!isRecord(value) || typeof value.linear !== "string" || !LINEAR_ID.test(value.linear)) return null;
  const person = typeof value.person === "number" && Number.isSafeInteger(value.person) && value.person > 0 ? value.person : null;
  return { linear: value.linear, person, login: person === null ? null : textOf(value.login, LOGIN) };
}

const RUN_ID = /^[\w-]{1,64}$/;
const TICKET = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const NAME = /^[\w.:-]{1,60}$/;
const LOGIN = /^[\w.@-]{1,100}$/;

const PULL_URL = /^https:\/\/github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/pull\/\d{1,9}$/;
const NOTE_KIND = /^[a-z_]{1,30}$/;
const ASK_ID = /^[\w-]{1,64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const timeOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
const textOf = (value: unknown, shape: RegExp): string | null => (typeof value === "string" && shape.test(value) ? value : null);
const reposOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === "string" && REPO.test(one)).slice(0, 20) : [];
/** The sessions as kept: their readings are kept apart, once. */
const withoutReadings = (sessions: readonly SessionUsage[]): SessionUsage[] =>
  sessions.slice(0, USAGE_MAX_SESSIONS).map(({ limits: _readings, ...one }) => one);

/** A record as kept, checked. Null when it is not one of run `runId`. A record from part 2 reads with the rest empty. */
export function readRunRecord(value: unknown, runId: string): RunRecord | null {
  if (!RUN_ID.test(runId) || !isRecord(value) || value.v !== 1 || value.runId !== runId) return null;
  return {
    v: 1,
    runId,
    ticket: textOf(value.ticket, TICKET),
    title: keptTitle(value.title),
    kind: value.kind === "code" || value.kind === "plan" ? value.kind : null,
    repos: reposOf(value.repos),
    model: textOf(value.model, NAME),
    effort: textOf(value.effort, NAME),
    sentBy: textOf(value.sentBy, LOGIN),
    sentAt: timeOf(value.sentAt),
    owner: ownerOf(value.owner),
    ...(value.creator === null ? { creator: null } : typeof value.creator === "string" && LINEAR_ID.test(value.creator) ? { creator: value.creator } : {}),
    startedAt: timeOf(value.startedAt),
    billing: value.billing === "subscription" || value.billing === "tokens" ? value.billing : null,
    plan: readClaudePlan(value.plan),
    endedAt: timeOf(value.endedAt),
    used: withoutReadings(readUsage(value.used) ?? []),
    waits: readLimitWaits(value.waits) ?? [],
    readings: readLimitReadings(value.readings, RECORD_READINGS) ?? [],
    ending: endingOf(value.ending),
    stoppedBy: textOf(value.stoppedBy, LOGIN),
    stoppedAt: timeOf(value.stoppedAt),
    lostAt: timeOf(value.lostAt),
    pr: pullOf(value.pr),
    steps: readRunSteps(value.steps) ?? [],
    stepsCut: typeof value.stepsCut === "number" && Number.isInteger(value.stepsCut) && value.stepsCut > 0 ? value.stepsCut : 0,
    stepsFrom: value.stepsFrom === "worker" || value.stepsFrom === "log" ? value.stepsFrom : null,
    noteUsage: readUsageTotal(value.noteUsage),
    filledAt: timeOf(value.filledAt),
    rev: typeof value.rev === "number" && Number.isSafeInteger(value.rev) && value.rev >= 0 ? value.rev : 0,
    answers: Array.isArray(value.answers)
      ? value.answers.map(answerOf).filter((one): one is RunAnswer => one !== null).slice(-RECORD_ANSWERS)
      : [],
    ...readsOf(value.reads),
  };
}

/** The reads as kept: left out when there are none. */
function readsOf(value: unknown): { reads?: RunRead[] } {
  const reads = Array.isArray(value) ? value.map(readRunRead).filter((one): one is RunRead => one !== null).slice(-RECORD_READS) : [];
  return reads.length > 0 ? { reads } : {};
}

/**
 * The record with a read of another repository the run is about to be given (run-context.ts): kept
 * before the token is handed out. Null when it does not read as one.
 */
export function runReadIn(record: RunRecord | null, runId: string, read: RunRead): RunRecord | null {
  const checked = readRunRead(read);
  if (checked === null) return null;
  const kept = record ?? empty(runId);
  return { ...kept, reads: [...(kept.reads ?? []), checked].slice(-RECORD_READS) };
}

function endingOf(value: unknown): RunEnding | null {
  if (!isRecord(value)) return null;
  const note = textOf(value.note, NOTE_KIND);
  const reason = isEndReason(value.reason) ? value.reason : null;
  return note === null && reason === null ? null : { note, reason };
}

function pullOf(value: unknown): RunPull | null {
  if (!isRecord(value) || typeof value.url !== "string" || !PULL_URL.test(value.url)) return null;
  return { url: value.url, openedAt: timeOf(value.openedAt), added: value.added === true };
}

function answerOf(value: unknown): RunAnswer | null {
  if (!isRecord(value)) return null;
  const askId = textOf(value.askId, ASK_ID);
  const by = textOf(value.by, LOGIN);
  const at = timeOf(value.at);
  const turn = value.turn === "plan" || value.turn === "questions" ? value.turn : null;
  if (askId === null || by === null || at === null || turn === null) return null;
  const verdict = value.verdict === "approved" || value.verdict === "changes" ? value.verdict : undefined;
  return { askId, turn, at, by, ...(verdict ? { verdict } : {}), ...(value.auto === true ? { auto: true as const } : {}) };
}

const empty = (runId: string): RunRecord => ({
  v: 1,
  runId,
  ticket: null,
  title: null,
  kind: null,
  repos: [],
  model: null,
  effort: null,
  sentBy: null,
  sentAt: null,
  owner: null,
  startedAt: null,
  billing: null,
  plan: null,
  endedAt: null,
  used: [],
  waits: [],
  readings: [],
  ending: null,
  stoppedBy: null,
  stoppedAt: null,
  lostAt: null,
  pr: null,
  steps: [],
  stepsCut: 0,
  stepsFrom: null,
  answers: [],
  noteUsage: null,
  filledAt: null,
  rev: 0,
});

/** A record begun as the run starts. A record there already is kept as it is: the first start wins. */
/**
 * The record with the run's start. When the end was written first (its start found late), the
 * start is filled into it, its end, use, waits and readings kept. Null when a start is there.
 */
export function runStartedIn(record: RunRecord | null, runId: string, atMs: number, billing: RunBilling, facts: RunStartFacts): RunRecord | null {
  if (record !== null && record.startedAt !== null) return null;
  const start = runStarted(runId, atMs, billing, facts);
  if (record === null) return start;
  return { ...record, ticket: start.ticket, title: start.title, kind: start.kind, repos: start.repos, model: start.model, effort: start.effort, sentBy: start.sentBy, sentAt: start.sentAt, owner: start.owner, ...(start.creator !== undefined ? { creator: start.creator } : {}), startedAt: start.startedAt, billing: start.billing, plan: start.plan ?? record.plan };
}

export function runStarted(runId: string, atMs: number, billing: RunBilling, facts: RunStartFacts): RunRecord {
  return {
    ...empty(runId),
    ticket: textOf(facts.ticket, TICKET),
    title: keptTitle(facts.title),
    kind: facts.kind,
    repos: reposOf(facts.repos),
    model: textOf(facts.model, NAME),
    effort: textOf(facts.effort, NAME),
    sentBy: textOf(facts.sentBy, LOGIN),
    sentAt: timeOf(facts.sentAt),
    owner: ownerOf(facts.owner ?? null),
    ...(facts.creator === null ? { creator: null } : typeof facts.creator === "string" && LINEAR_ID.test(facts.creator) ? { creator: facts.creator } : {}),
    startedAt: atMs,
    billing,
    plan: readClaudePlan(facts.plan ?? null),
  };
}

/**
 * The record with the run's end added: what it used, its waits and its readings. A run with no
 * record (from before, or whose start could not be written) gets one, its start not known. Null
 * when there is nothing to change: the end is there already (a result handed in twice).
 */
export function runEnded(
  record: RunRecord | null,
  runId: string,
  atMs: number,
  ended: {
    used?: readonly SessionUsage[];
    waits?: readonly LimitWait[];
    ending?: RunEnding;
    pr?: RunPull | null;
    /** The worker's steps, as it folded them: those on the plan's limit are `waits`' alone. */
    steps?: readonly RunStep[];
    stepsCut?: number;
    /** How its Claude Code signed in, as its worker saw it: in place of what was known as it started. */
    billing?: RunBilling;
    /** Whose plan it used, as its worker handed it in: in place of what was known as it started. */
    plan?: ClaudePlan;
  } = {},
): RunRecord | null {
  if (record !== null && record.endedAt !== null) return null;
  const used = ended.used ?? [];
  const readings = used.flatMap((one) => one.limits ?? []).sort((a, b) => a.at - b.at).slice(-RECORD_READINGS);
  const kept = record ?? empty(runId);
  const steps = ended.steps === undefined ? null : boundSteps(ended.steps.filter((step) => step.k !== "limit"));
  return {
    ...kept,
    endedAt: atMs,
    used: withoutReadings(used),
    waits: (readLimitWaits(ended.waits ?? []) ?? []).slice(),
    readings,
    ...(ended.billing ? { billing: ended.billing } : {}),
    ...(ended.plan ? { plan: ended.plan } : {}),
    ...(ended.ending ? { ending: ended.ending } : {}),
    ...(ended.pr ? { pr: ended.pr } : {}),
    ...(steps ? { steps: steps.steps, stepsCut: (ended.stepsCut ?? 0) + steps.cut, stepsFrom: "worker" as const } : {}),
  };
}

/** The record with who pressed Stop on the run. The first press stays. Null when there is nothing to change. */
export function runStopped(record: RunRecord | null, runId: string, atMs: number, by: string): RunRecord | null {
  if (record !== null && record.stoppedBy !== null) return null;
  const login = textOf(by, LOGIN);
  if (login === null) return null;
  return { ...(record ?? empty(runId)), stoppedBy: login, stoppedAt: atMs };
}

/**
 * The record with its worker found gone without a result: the run's note on the ticket says so
 * (`note`). Its end stays unknown. Null when there is nothing to change: it ended, or was found
 * gone before.
 */
export function runFoundLost(record: RunRecord | null, runId: string, atMs: number, note: string): RunRecord | null {
  if (record !== null && (record.endedAt !== null || record.lostAt !== null)) return null;
  return { ...(record ?? empty(runId)), lostAt: atMs, ending: { note: textOf(note, NOTE_KIND), reason: "lost" } };
}

/** The record with a person's answer to one of its asks. One answer per ask: a second is no change (null). */
export function runAnswered(record: RunRecord | null, runId: string, answer: RunAnswer): RunRecord | null {
  const checked = answerOf(answer);
  if (checked === null) return null;
  if (record !== null && record.answers.some((one) => one.askId === checked.askId)) return null;
  const kept = record ?? empty(runId);
  return { ...kept, answers: [...kept.answers, checked].slice(-RECORD_ANSWERS) };
}

/**
 * Why a run ended, from its result: what the worker said of it, when it is one a worker may say,
 * or else what the result shows. Plain inputs, so the control function and the tests share it.
 */
export function endReasonOf(result: {
  status: string;
  stopped?: boolean;
  pullOver?: boolean;
  reason?: unknown;
  waits?: readonly LimitWait[];
}): EndReason {
  if (result.status === "pr_opened") return "pr_opened";
  if (result.status === "no_changes") return "no_changes";
  if (result.status === "planned") return "planned";
  if (result.pullOver) return "pull_over";
  if (result.stopped) return "stopped";
  if (isEndReason(result.reason) && WORKER_END_REASONS.includes(result.reason)) return result.reason;
  const last = result.waits?.[result.waits.length - 1];
  if (last && last.to === null) return "limit";
  if (result.status === "timed_out") return "time_limit";
  return "error";
}

/** What the fill of the past knows of a run from its notes on the ticket (and its log group, its pull request). */
export interface FilledFacts {
  ticket: string | null;
  title?: string | null;
  kind: "code" | "plan" | null;
  repos: readonly string[];
  model: string | null;
  effort: string | null;
  startedAt: number | null;
  endedAt: number | null;
  ending: RunEnding | null;
  stoppedBy: string | null;
  pr: RunPull | null;
  noteUsage: UsageTotal | null;
  steps?: { steps: readonly RunStep[]; cut: number; waits: readonly LimitWait[]; prOpenedAt: number | null } | null;
  /** When its pull request was opened, as GitHub says: for a record whose pull request has no opening yet. */
  prOpenedAt?: number | null;
}

/**
 * The record completed by the fill of the past: only what it lacks is filled in, and nothing it
 * says is changed. Null when it lacks nothing the facts know.
 */
export function runFilled(record: RunRecord | null, runId: string, atMs: number, facts: FilledFacts): RunRecord | null {
  const kept = record ?? empty(runId);
  const next: RunRecord = { ...kept };
  if (next.ticket === null) next.ticket = textOf(facts.ticket, TICKET);
  if (next.title === null && facts.title !== undefined) next.title = keptTitle(facts.title);
  if (next.kind === null) next.kind = facts.kind;
  if (next.repos.length === 0) next.repos = reposOf(facts.repos);
  if (next.model === null) next.model = textOf(facts.model, NAME);
  if (next.effort === null) next.effort = textOf(facts.effort, NAME);
  if (next.startedAt === null) next.startedAt = timeOf(facts.startedAt);
  if (next.endedAt === null && next.lostAt === null) next.endedAt = timeOf(facts.endedAt);
  if (next.ending === null && facts.ending !== null) next.ending = facts.ending;
  if (next.stoppedBy === null && facts.stoppedBy !== null) next.stoppedBy = textOf(facts.stoppedBy, LOGIN);
  if (next.pr === null && facts.pr !== null) next.pr = facts.pr;
  if (next.used.length === 0 && next.noteUsage === null) next.noteUsage = facts.noteUsage;
  if (next.stepsFrom === null && facts.steps) {
    const bounded = boundSteps(facts.steps.steps.filter((step) => step.k !== "limit"));
    next.steps = bounded.steps;
    next.stepsCut = facts.steps.cut + bounded.cut;
    next.stepsFrom = "log";
    if (next.waits.length === 0) next.waits = (readLimitWaits(facts.steps.waits) ?? []).slice();
  }
  const opened = facts.steps?.prOpenedAt ?? facts.prOpenedAt ?? null;
  if (next.pr !== null && next.pr.openedAt === null && !next.pr.added && opened !== null) next.pr = { ...next.pr, openedAt: opened };
  if (JSON.stringify(next) === JSON.stringify(kept) && record !== null) return null;
  return { ...next, filledAt: atMs };
}

/** The record as the next write puts it: one more write than the one read. */
export const nextRev = (read: RunRecord | null, next: RunRecord): RunRecord => ({ ...next, rev: (read?.rev ?? 0) + 1 });
