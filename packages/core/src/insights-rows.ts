import { costMissingIn, paidOf, type SessionUsage, type UsageTotal } from "./usage";
import type { LimitWait } from "./plan-limit";
import { isEndReason, type EndReason, type RunRecord } from "./run-record";
import type { ReviewVerdict } from "./events";
import type { RollupRun } from "./usage-rollup";
import { MERGE_HOWS, type MergeHow } from "./insights-days";

/**
 * Insights' fact table (config/insights/tickets.json): one row per ticket that went through
 * Autopilot in the last INSIGHTS_ROW_DAYS days, with one summary per run, made from the run's
 * record (run-record.ts) and nothing else, so a run's summary is the same however often it is
 * made. Every number a filter cuts (mine, repository, model) is added up from these rows when the
 * page asks: the rows are small enough for that.
 *
 * A run's summary holds what the page adds up: its stretches (who had the ball, joined to at most
 * RUN_STRETCHES_MAX), its reviews, its marks (tests caught, checks fixed and left), what it asked,
 * the plans approved and by whom, its cost by way of paying (Claude Code's, at API prices, on the
 * UTC day it handed in its result, as the Usage page counts it), and its hours on the plan's limit.
 * Nothing about money by person: cost is a run's and a ticket's only.
 *
 * Bounded: INSIGHTS_ROWS_MAX rows, ROW_RUNS_MAX runs and ROW_MERGES_MAX merges each, under
 * INSIGHTS_ROWS_MAX_BYTES; the rows changed longest ago go first.
 */

export const INSIGHTS_TICKETS_KEY = "config/insights/tickets.json";
export const unreadableRowsKey = (atMs: number) => `config/insights/tickets-unreadable-${new Date(atMs).toISOString().replace(/[:.]/g, "-")}.json`;
export const INSIGHTS_ROWS_MAX = 1_500;
export const ROW_RUNS_MAX = 20;
export const ROW_MERGES_MAX = 5;
export const RUN_STRETCHES_MAX = 40;
export const ROW_REVIEWS_MAX = 12;
export const ROW_APPROVALS_MAX = 5;
/** Rows are kept this long after their last change: the page shows 90 days and the 90 before. */
export const INSIGHTS_ROW_DAYS = 190;
export const INSIGHTS_ROWS_MAX_BYTES = 3_000_000;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type RowKind = "claude" | "codex" | "checks" | "person" | "limit" | "working";

/** One stretch of a run. Epoch ms. `to` null: still going, or a person's turn not answered yet. */
export interface RowStretch {
  k: RowKind;
  from: number;
  to: number | null;
  /** On a person's turn: who answered. */
  who?: string;
  turn?: "plan" | "question";
}

export interface RowCost {
  /** Runs on a subscription: at API prices, not charged. Null: none said. */
  subscription: number | null;
  /** Runs paid by the token: what was charged, an estimate. Null: none said. */
  tokens: number | null;
  /** Sessions that did not say what they cost. */
  missing: number;
}

export interface RowRun {
  runId: string;
  /** The record's count of writes this was made from: a lower count never replaces a higher. */
  rev: number;
  kind: "code" | "plan" | null;
  /** Epoch ms. Null: not recorded. */
  startedAt: number | null;
  endedAt: number | null;
  lostAt: number | null;
  /** owner/name: a coding run's repository. Null for a planning run, or not recorded. */
  repo: string | null;
  model: string | null;
  effort: string | null;
  sentBy: string | null;
  /**
   * Who started it: who pressed Send, or, for a run started by the Linear label, the person linked
   * to the ticket's assignee as it started (the run record's owner). Null: neither is known.
   */
  startedBy?: string | null;
  sentAt: number | null;
  reason: EndReason | null;
  note: string | null;
  stoppedBy: string | null;
  pr: { url: string; openedAt: number | null; added: boolean } | null;
  /** Whether its steps were recorded: without them its stretches are plain ("working"). */
  steps: boolean;
  stretches: RowStretch[];
  reviews: { role: "plan" | "code"; round: number; verdict: ReviewVerdict | null }[];
  marks: { testsCaught: number; testsFixed: number; testsLeft: number; checksFailed: number; checksFixed: number; checksLeft: number };
  /** Questions asked, and plans sent back: a ticket with neither shipped hands-off. */
  asked: { questions: number; sentBack: number };
  /**
   * Plans approved, by whom and when. One Autopilot approved by itself (Settings, Runs) is marked
   * `auto`: it moves the ticket on as any approval does, and is nobody's (insights-sums.ts).
   */
  approvals: { by: string; at: number; auto?: true }[];
  /** Claude Code's cost. Null: not recorded. */
  cost: RowCost | null;
  /** The UTC day its cost counts on: the day it handed in its result. */
  costDay: string | null;
  /** Hours it waited on the plan's limit. */
  limitHours: number;
}

export interface RowMerge {
  url: string;
  /** Epoch ms. */
  at: number;
  /** Null: not recorded. */
  by: string | null;
  /** "auto": Autopilot merged it by itself, in `by`'s name: nobody's merge (insights-sums.ts). */
  how: MergeHow;
}

export interface InsightsRow {
  key: string;
  title: string | null;
  /** Oldest first. */
  runs: RowRun[];
  merges: RowMerge[];
  /**
   * Over without a merge: taken off Autopilot, or closed or cancelled in Linear, as of `at`
   * (epoch ms). Null: not dropped, or back on the board. A run started after it forgets it.
   */
  dropped: { at: number } | null;
  /** Epoch ms: the last change. */
  at: number;
  /**
   * Whose it is in Linear (whose.ts): Linear's id for the account it is assigned to, as last known
   * (a run's start, Home's board, the fill from Linear). Null: unassigned. Left out: not known yet.
   */
  assignee?: string | null;
  /** Linear's id for the account that created it, as last known (the same three places). Null: no person. Left out: not known yet. */
  creator?: string | null;
}

/** What Linear says of whose a ticket is: its assignee and its creator, by Linear's ids. A field left out says nothing. */
export interface TicketLinear {
  assignee?: string | null;
  creator?: string | null;
}

const LINEAR_FIELDS = ["assignee", "creator"] as const;

export interface InsightsRows {
  v: 1;
  rows: InsightsRow[];
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const round = (n: number, places = 4) => Math.round(n * 10 ** places) / 10 ** places;

/** Claude Code's cost of a run, by how it signed in: the Usage page's figures, with its meaning. */
export function costOf(used: readonly SessionUsage[], billing: RunRecord["billing"]): RowCost | null {
  const claude = used.filter((one) => one.company === "anthropic");
  if (claude.length === 0) return null;
  const known = claude.filter((one) => one.costUsd !== null);
  const sum = known.length === 0 ? null : round(known.reduce((total, one) => total + (one.costUsd ?? 0), 0));
  const missing = claude.reduce((total, one) => total + costMissingIn(one), 0);
  const paid = billing ?? (paidOf("anthropic") === "subscription" ? "subscription" : "tokens");
  return paid === "subscription" ? { subscription: sum, tokens: null, missing } : { subscription: null, tokens: sum, missing };
}

/** The same from the total a run's note on its ticket keeps, for a run filled from the past. */
export function costOfTotal(total: UsageTotal | null, billing: RunRecord["billing"]): RowCost | null {
  if (total === null || (total.costUsd === null && total.costMissing === 0)) return null;
  const sum = total.costUsd === null ? null : round(total.costUsd);
  const paid = billing ?? (paidOf("anthropic") === "subscription" ? "subscription" : "tokens");
  return paid === "subscription" ? { subscription: sum, tokens: null, missing: total.costMissing } : { subscription: null, tokens: sum, missing: total.costMissing };
}

/**
 * The rows with each run's Claude Code cost taken from the Usage page's by-run rows (its roll-up's
 * `runUses`), so the two pages agree: a run filled from the past often has a partial note or none.
 * Only Claude Code's rows count. The kind of paying stays the run's own (or, with none, as costOf
 * decides without billing); a run with no cost day takes the UTC day of the row's `at`. A row that
 * says nothing, or a run with no row, leaves the run as it is. Pure: nothing is written.
 */
export function withRunUseCosts(rows: readonly InsightsRow[], runUses: readonly RollupRun[] | undefined): InsightsRow[] {
  if (!runUses || runUses.length === 0) return [...rows];
  const byRun = new Map<string, RollupRun>();
  for (const one of runUses) if (one.company === "anthropic") byRun.set(one.runId, one);
  if (byRun.size === 0) return [...rows];
  return rows.map((row) => {
    let changed = false;
    const runs = row.runs.map((run) => {
      const use = byRun.get(run.runId);
      if (!use || (use.costUsd === null && use.costMissing === 0)) return run;
      const own = run.cost;
      const paid =
        own !== null && own.subscription !== null ? "subscription" : own !== null && own.tokens !== null ? "tokens" : paidOf("anthropic") === "subscription" ? "subscription" : "tokens";
      const sum = use.costUsd === null ? null : round(use.costUsd);
      const cost: RowCost = paid === "subscription" ? { subscription: sum, tokens: null, missing: use.costMissing } : { subscription: null, tokens: sum, missing: use.costMissing };
      changed = true;
      return { ...run, cost, costDay: run.costDay ?? dayOf(use.at) };
    });
    return changed ? { ...row, runs } : row;
  });
}

const hoursOf = (waits: readonly LimitWait[], end: number | null): number =>
  round(waits.reduce((total, wait) => total + Math.max(0, (wait.to ?? end ?? wait.from) - wait.from), 0) / HOUR_MS);

/** Stretches side by side of one kind (and one person's turn) are one; past the bound, the shortest joins the one before it. */
export function joinStretches(stretches: readonly RowStretch[], max = RUN_STRETCHES_MAX): RowStretch[] {
  const sorted = [...stretches].sort((a, b) => a.from - b.from);
  const joined: RowStretch[] = [];
  for (const one of sorted) {
    const before = joined[joined.length - 1];
    if (before && before.k === one.k && before.to === one.from && before.turn === one.turn && before.who === one.who) before.to = one.to;
    else joined.push({ ...one });
  }
  while (joined.length > max) {
    let shortest = 1;
    const length = (s: RowStretch) => (s.to ?? Number.POSITIVE_INFINITY) - s.from;
    for (let i = 2; i < joined.length; i++) if (length(joined[i]!) < length(joined[shortest]!)) shortest = i;
    const gone = joined.splice(shortest, 1)[0]!;
    const before = joined[shortest - 1]!;
    before.to = before.to === null || gone.to === null ? null : Math.max(before.to, gone.to);
  }
  return joined;
}

/** A run's stretches: its steps with its answers and waits, or, without steps, plain work. */
function stretchesOf(record: RunRecord, nowEnd: number | null): RowStretch[] {
  const end = record.endedAt ?? record.lostAt;
  if (record.stepsFrom === null) {
    if (record.startedAt === null) return [];
    return [{ k: "working", from: record.startedAt, to: end ?? null }];
  }
  const out: RowStretch[] = [];
  for (const step of record.steps) {
    if (step.to === undefined || step.k === "limit") continue;
    if (step.k === "person") {
      const answer = step.askId === undefined ? undefined : record.answers.find((one) => one.askId === step.askId);
      // Autopilot answered by itself, and a worker from before the mark folded it as a person's
      // turn: it was nobody's, and its seconds were Claude's.
      if (answer?.auto === true) {
        if (step.to !== null) out.push({ k: "claude", from: step.from, to: step.to });
        continue;
      }
      const to = step.to ?? answer?.at ?? null;
      const who = step.by ?? answer?.by;
      out.push({ k: "person", from: step.from, to, turn: step.turn === "plan" ? "plan" : "question", ...(who ? { who } : {}) });
    } else out.push({ k: step.k as RowKind, from: step.from, to: step.to });
  }
  for (const wait of record.waits) out.push({ k: "limit", from: wait.from, to: wait.to ?? end ?? nowEnd });
  return joinStretches(out);
}

/** A run's summary, from its record alone. */
export function rowRunOf(record: RunRecord): RowRun {
  const marks = { testsCaught: 0, testsFixed: 0, testsLeft: 0, checksFailed: 0, checksFixed: 0, checksLeft: 0 };
  const reviews: RowRun["reviews"] = [];
  for (const step of record.steps) {
    if (step.k === "tests_caught") marks.testsCaught += 1;
    else if (step.k === "tests_fixed") marks.testsFixed += 1;
    else if (step.k === "tests_left") marks.testsLeft += 1;
    else if (step.k === "checks_failed") marks.checksFailed += 1;
    else if (step.k === "check_fixed") marks.checksFixed += 1;
    else if (step.k === "checks_left") marks.checksLeft += 1;
    else if (step.k === "codex" && reviews.length < ROW_REVIEWS_MAX) reviews.push({ role: step.role ?? "code", round: step.round ?? reviews.length + 1, verdict: step.verdict ?? null });
  }
  // Each question asked once, whether answered in this run or after it.
  const askedIds = new Set<string>();
  let questions = 0;
  const auto = new Set(record.answers.filter((one) => one.auto === true).map((one) => one.askId));
  for (const step of record.steps) {
    if (step.k !== "person" || step.turn !== "questions") continue;
    // Answered by Autopilot itself: no person was asked.
    if (step.askId !== undefined && auto.has(step.askId)) continue;
    if (step.askId !== undefined) {
      if (askedIds.has(step.askId)) continue;
      askedIds.add(step.askId);
    }
    questions += 1;
  }
  const verdictOf = (askId: string | undefined, kept: ReviewVerdict | undefined) =>
    kept ?? (askId === undefined ? undefined : record.answers.find((one) => one.askId === askId)?.verdict);
  const plans = record.steps.filter((step) => step.k === "person" && step.turn === "plan" && !(step.askId !== undefined && auto.has(step.askId)));
  const sentBack = plans.filter((step) => verdictOf(step.askId, step.verdict) === "changes").length;
  const approvals: RowRun["approvals"] = [];
  for (const answer of record.answers) {
    if (answer.turn === "plan" && answer.verdict === "approved") approvals.push({ by: answer.by, at: answer.at, ...(answer.auto ? { auto: true as const } : {}) });
  }
  for (const step of plans) {
    if (step.by && step.verdict === "approved" && !record.answers.some((one) => one.askId === step.askId)) approvals.push({ by: step.by, at: step.to ?? step.from });
  }
  const end = record.endedAt ?? record.lostAt;
  return {
    runId: record.runId,
    rev: record.rev,
    kind: record.kind,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    lostAt: record.lostAt,
    repo: record.kind === "plan" ? null : (record.repos[0] ?? null),
    model: record.model,
    effort: record.effort,
    sentBy: record.sentBy,
    // A run from the label records no sender: who started it is the person its ticket's assignee was then.
    startedBy: record.sentBy ?? record.owner?.login ?? null,
    sentAt: record.sentAt,
    reason: record.ending?.reason ?? null,
    note: record.ending?.note ?? null,
    stoppedBy: record.stoppedBy,
    pr: record.pr,
    steps: record.stepsFrom !== null,
    stretches: stretchesOf(record, null),
    reviews,
    marks,
    asked: { questions, sentBack },
    approvals: approvals.slice(0, ROW_APPROVALS_MAX),
    cost: record.endedAt === null ? null : record.used.length > 0 ? costOf(record.used, record.billing) : costOfTotal(record.noteUsage, record.billing),
    costDay: record.endedAt === null ? null : dayOf(record.endedAt),
    limitHours: hoursOf(record.waits, end),
  };
}

/**
 * The document with a run's summary in its ticket's row, in place of the one it had. `linear`,
 * when given, is whose the ticket is in Linear as that run started (its assignee and its creator,
 * by Linear's ids, null for none): each goes on the row with the run's first summary, or while the
 * row has none. Null when nothing changes.
 */
export function withRowRun(doc: InsightsRows | null, ticket: string, title: string | null, run: RowRun, nowMs: number, linear: TicketLinear = {}): InsightsRows | null {
  const rows = (doc?.rows ?? []).slice();
  const at = rows.findIndex((row) => row.key === ticket);
  const row: InsightsRow = at === -1 ? { key: ticket, title, runs: [], merges: [], dropped: null, at: nowMs } : { ...rows[at]! };
  const kept = row.runs.findIndex((one) => one.runId === run.runId);
  if (kept !== -1 && row.runs[kept]!.rev > run.rev) return null;
  // Whose it was as the run started goes on the row with the run's first summary, or when the row
  // knows nobody yet: later summaries of the same run never undo what Linear said since.
  const said: TicketLinear = {};
  for (const field of LINEAR_FIELDS) {
    const value = linear[field];
    if (value !== undefined && (kept === -1 || row[field] === undefined) && row[field] !== value) said[field] = value;
  }
  if (kept !== -1 && JSON.stringify(row.runs[kept]) === JSON.stringify(run) && (title === null || row.title === title) && Object.keys(said).length === 0) return null;
  const runs = row.runs.filter((one) => one.runId !== run.runId);
  runs.push(run);
  runs.sort((a, b) => (a.startedAt ?? a.endedAt ?? 0) - (b.startedAt ?? b.endedAt ?? 0));
  const next: InsightsRow = { ...row, title: row.title ?? title, runs: runs.slice(-ROW_RUNS_MAX), at: nowMs, ...said };
  if (at === -1) rows.push(next);
  else rows[at] = next;
  return bounded({ v: 1, rows }, nowMs);
}

/** The document with a merge of one of a ticket's pull requests. The first merge kept of a pull request stays. Null when nothing changes. */
export function withRowMerge(doc: InsightsRows | null, ticket: string, merge: RowMerge, nowMs: number): InsightsRows | null {
  const rows = (doc?.rows ?? []).slice();
  const at = rows.findIndex((row) => row.key === ticket);
  const row: InsightsRow = at === -1 ? { key: ticket, title: null, runs: [], merges: [], dropped: null, at: nowMs } : { ...rows[at]! };
  if (row.merges.some((one) => one.url.toLowerCase() === merge.url.toLowerCase())) return null;
  const next: InsightsRow = { ...row, merges: [...row.merges, merge].sort((a, b) => a.at - b.at).slice(-ROW_MERGES_MAX), at: nowMs };
  if (at === -1) rows.push(next);
  else rows[at] = next;
  return bounded({ v: 1, rows }, nowMs);
}

/** A run is going when it has no end and started within this. */
const GOING_MS = 2 * DAY_MS;
const isGoing = (run: RowRun, nowMs: number) => run.endedAt === null && run.lostAt === null && (run.startedAt ?? 0) > nowMs - GOING_MS;
/** Whether all the pull requests a row's runs opened are merged (or, with none known, any merge is kept). */
export const rowMerged = (row: Pick<InsightsRow, "runs" | "merges">): boolean => {
  const urls = [...new Set(row.runs.flatMap((run) => (run.pr && !run.pr.added ? [run.pr.url.toLowerCase()] : [])))];
  if (urls.length === 0) return row.merges.length > 0;
  return urls.every((url) => row.merges.some((one) => one.url.toLowerCase() === url));
};

/** The latest time a row's runs say: each run's start, end and loss, each stretch, each approval. Null with none. */
export function lastSign(row: Pick<InsightsRow, "runs">): number | null {
  let last: number | null = null;
  const see = (at: number | null | undefined) => {
    if (typeof at === "number" && Number.isFinite(at) && (last === null || at > last)) last = at;
  };
  for (const run of row.runs) {
    see(run.startedAt);
    see(run.endedAt);
    see(run.lostAt);
    for (const s of run.stretches) {
      see(s.from);
      see(s.to);
    }
    for (const one of run.approvals) see(one.at);
  }
  return last;
}

/** Whether a drop stands: set, and no run started after it. */
const standing = (row: InsightsRow) => row.dropped !== null && !row.runs.some((run) => (run.startedAt ?? 0) > row.dropped!.at);

/**
 * The document with a ticket dropped as of `at` (the press: it replaces any older stamp), or,
 * with `at` null, back. Null when nothing changes.
 */
export function withDropped(doc: InsightsRows | null, ticket: string, at: number | null, nowMs: number): InsightsRows | null {
  const rows = (doc?.rows ?? []).slice();
  const index = rows.findIndex((row) => row.key === ticket);
  if (index === -1) return null;
  const row = rows[index]!;
  if (at === null ? row.dropped === null : row.dropped?.at === at) return null;
  rows[index] = { ...row, dropped: at === null ? null : { at }, at: nowMs };
  return bounded({ v: 1, rows }, nowMs);
}

/**
 * The document with whose each ticket is in Linear (`found`: its assignee and its creator, by
 * Linear's ids, null for none; a field left out says nothing), on the rows of those tickets. The
 * row's last change stays as it was: knowing whose a ticket is changes nothing it did. Null when
 * nothing changes.
 */
export function withAssignees(doc: InsightsRows | null, found: ReadonlyMap<string, TicketLinear>): InsightsRows | null {
  if (!doc || found.size === 0) return null;
  let changed = false;
  const rows = doc.rows.map((row) => {
    const linear = found.get(row.key);
    if (linear === undefined) return row;
    const said: TicketLinear = {};
    for (const field of LINEAR_FIELDS) if (linear[field] !== undefined && row[field] !== linear[field]) said[field] = linear[field];
    if (Object.keys(said).length === 0) return row;
    changed = true;
    return { ...row, ...said };
  });
  return changed ? { v: 1, rows } : null;
}

/** One ticket as Home's board has it: Linear's state type, and when it was completed or cancelled (epoch ms). */
export interface BoardState {
  stateType: string;
  overAt: number | null;
}

/**
 * The rows as Autopilot's board says, never as of now: a row not merged with no run going is
 * - on the board and open: not dropped;
 * - on the board, completed or cancelled, with no standing drop: dropped at Linear's time (never
 *   before its last sign);
 * - off the board: judged only when the board is whole (`oldestUpdatedMs` null), or when its last
 *   sign is more than an hour after the oldest ticket on the board (it would be on it if it still
 *   carried the label); then, with no standing drop, dropped at its last sign.
 * A row with no last sign is left alone. The same board gives the same rows: null when nothing changes.
 */
export function withBoard(doc: InsightsRows | null, board: ReadonlyMap<string, BoardState>, oldestUpdatedMs: number | null, nowMs: number): InsightsRows | null {
  if (!doc) return null;
  let changed = false;
  const rows = doc.rows.map((row) => {
    if (rowMerged(row) || row.runs.some((run) => isGoing(run, nowMs))) return row;
    const sign = lastSign(row);
    if (sign === null) return row;
    const state = board.get(row.key);
    let next: InsightsRow["dropped"] = row.dropped;
    if (state !== undefined) {
      const over = state.stateType === "completed" || state.stateType === "canceled";
      if (!over) next = null;
      else if (!standing(row)) next = { at: Math.max(state.overAt ?? sign, sign) };
    } else if (oldestUpdatedMs === null || sign > oldestUpdatedMs + HOUR_MS) {
      if (!standing(row)) next = { at: sign };
    }
    if (next?.at === row.dropped?.at) return row;
    changed = true;
    return { ...row, dropped: next };
  });
  return changed ? { v: 1, rows } : null;
}

/** Within the bounds: rows changed within INSIGHTS_ROW_DAYS, the newest INSIGHTS_ROWS_MAX, under the bytes. */
function bounded(doc: InsightsRows, nowMs: number): InsightsRows {
  const oldest = nowMs - INSIGHTS_ROW_DAYS * DAY_MS;
  const rows = doc.rows.filter((row) => row.at >= oldest).sort((a, b) => b.at - a.at).slice(0, INSIGHTS_ROWS_MAX);
  while (rows.length > 1 && JSON.stringify(rows).length > INSIGHTS_ROWS_MAX_BYTES) rows.pop();
  return { v: 1, rows };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const str = (value: unknown, max = 300): string | null => (typeof value === "string" && value.length <= max ? value : null);
const KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;
const LINEAR_ID = /^[\w-]{1,64}$/;
const KINDS: readonly RowKind[] = ["claude", "codex", "checks", "person", "limit", "working"];

function stretchOf(value: unknown): RowStretch | null {
  if (!isRecord(value) || !KINDS.includes(value.k as RowKind)) return null;
  const from = num(value.from);
  const to = value.to === null ? null : num(value.to);
  if (from === null || (to === null && value.to !== null)) return null;
  const who = str(value.who, 100);
  const turn = value.turn === "plan" || value.turn === "question" ? value.turn : undefined;
  return { k: value.k as RowKind, from, to, ...(who ? { who } : {}), ...(turn ? { turn } : {}) };
}

function costRead(value: unknown): RowCost | null {
  if (!isRecord(value)) return null;
  return { subscription: num(value.subscription), tokens: num(value.tokens), missing: num(value.missing) ?? 0 };
}

/** One run of a row as kept, checked: what a row read back holds. Null when it is not one. */
export const readRowRun = (value: unknown): RowRun | null => runOf(value);

function runOf(value: unknown): RowRun | null {
  if (!isRecord(value) || typeof value.runId !== "string" || !/^[\w-]{1,64}$/.test(value.runId)) return null;
  const marks = isRecord(value.marks) ? value.marks : {};
  const asked = isRecord(value.asked) ? value.asked : {};
  const pr = isRecord(value.pr) && typeof value.pr.url === "string" ? { url: value.pr.url, openedAt: num(value.pr.openedAt), added: value.pr.added === true } : null;
  return {
    runId: value.runId,
    rev: num(value.rev) ?? 0,
    kind: value.kind === "code" || value.kind === "plan" ? value.kind : null,
    startedAt: num(value.startedAt),
    endedAt: num(value.endedAt),
    lostAt: num(value.lostAt),
    repo: str(value.repo, 201),
    model: str(value.model, 60),
    effort: str(value.effort, 60),
    sentBy: str(value.sentBy, 100),
    ...(value.startedBy !== undefined ? { startedBy: str(value.startedBy, 100) } : {}),
    sentAt: num(value.sentAt),
    reason: isEndReason(value.reason) ? value.reason : null,
    note: str(value.note, 30),
    stoppedBy: str(value.stoppedBy, 100),
    pr,
    steps: value.steps === true,
    stretches: Array.isArray(value.stretches) ? value.stretches.map(stretchOf).filter((one): one is RowStretch => one !== null).slice(0, RUN_STRETCHES_MAX) : [],
    reviews: Array.isArray(value.reviews)
      ? value.reviews
          .filter(isRecord)
          .map((one) => ({
            role: one.role === "plan" ? ("plan" as const) : ("code" as const),
            round: num(one.round) ?? 1,
            verdict: (one.verdict === "approved" || one.verdict === "changes" || one.verdict === "blocked" ? one.verdict : null) as ReviewVerdict | null,
          }))
          .slice(0, ROW_REVIEWS_MAX)
      : [],
    marks: {
      testsCaught: num(marks.testsCaught) ?? 0,
      testsFixed: num(marks.testsFixed) ?? 0,
      testsLeft: num(marks.testsLeft) ?? 0,
      checksFailed: num(marks.checksFailed) ?? 0,
      checksFixed: num(marks.checksFixed) ?? 0,
      checksLeft: num(marks.checksLeft) ?? 0,
    },
    asked: { questions: num(asked.questions) ?? 0, sentBack: num(asked.sentBack) ?? 0 },
    approvals: Array.isArray(value.approvals)
      ? value.approvals
          .filter(isRecord)
          .flatMap((one) => (typeof one.by === "string" && num(one.at) !== null ? [{ by: one.by, at: num(one.at)!, ...(one.auto === true ? { auto: true as const } : {}) }] : []))
          .slice(0, ROW_APPROVALS_MAX)
      : [],
    cost: costRead(value.cost),
    costDay: str(value.costDay, 10),
    limitHours: num(value.limitHours) ?? 0,
  };
}

function mergeOf(value: unknown): RowMerge | null {
  if (!isRecord(value) || typeof value.url !== "string") return null;
  const at = num(value.at);
  if (at === null || !MERGE_HOWS.includes(value.how as MergeHow)) return null;
  return { url: value.url, at, by: str(value.by, 100), how: value.how as MergeHow };
}

/** The document as kept, checked. Null when it is not one: the caller keeps it aside and starts again. */
export function readInsightsRows(value: unknown): InsightsRows | null {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.rows)) return null;
  const rows: InsightsRow[] = [];
  for (const one of value.rows) {
    if (!isRecord(one) || typeof one.key !== "string" || !KEY.test(one.key)) continue;
    rows.push({
      key: one.key,
      title: str(one.title, 200),
      runs: Array.isArray(one.runs) ? one.runs.map(runOf).filter((run): run is RowRun => run !== null).slice(-ROW_RUNS_MAX) : [],
      merges: Array.isArray(one.merges) ? one.merges.map(mergeOf).filter((merge): merge is RowMerge => merge !== null).slice(-ROW_MERGES_MAX) : [],
      dropped: isRecord(one.dropped) && num(one.dropped.at) !== null ? { at: num(one.dropped.at)! } : null,
      at: num(one.at) ?? 0,
      ...(one.assignee === null ? { assignee: null } : typeof one.assignee === "string" && LINEAR_ID.test(one.assignee) ? { assignee: one.assignee } : {}),
      ...(one.creator === null ? { creator: null } : typeof one.creator === "string" && LINEAR_ID.test(one.creator) ? { creator: one.creator } : {}),
    });
  }
  return { v: 1, rows: rows.slice(0, INSIGHTS_ROWS_MAX) };
}

/** Hours waited on the plan's limit, by UTC day and hour: each wait split where it crosses an hour. */
export function limitHoursByHour(waits: readonly LimitWait[], end: number | null): Map<string, number[]> {
  const byDay = new Map<string, number[]>();
  for (const wait of waits) {
    const to = wait.to ?? end;
    if (to === null || to <= wait.from) continue;
    let at = wait.from;
    while (at < to) {
      const hourEnd = Math.min(to, Math.floor(at / HOUR_MS) * HOUR_MS + HOUR_MS);
      const day = dayOf(at);
      const hours = byDay.get(day) ?? new Array<number>(24).fill(0);
      hours[new Date(at).getUTCHours()]! += (hourEnd - at) / HOUR_MS;
      byDay.set(day, hours);
      at = hourEnd;
    }
  }
  return byDay;
}
