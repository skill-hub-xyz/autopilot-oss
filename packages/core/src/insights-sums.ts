import { lastSign, limitHoursByHour, type InsightsRow, type RowCost, type RowRun } from "./insights-rows";
import type { HomeLine, InsightsDays } from "./insights-days";
import { NOBODY_WORDS, isOwner, senderOfRuns, teamIndex, whoseTicket, type Owner, type TeamLink } from "./whose";
import type {
  BallKind,
  BallStretch,
  BallTicket,
  BallTotals,
  FlowBoard,
  FlowStage,
  FlowStep,
  InsightsCost,
  PeopleRow,
  InsightsData,
  InsightsQuery,
  ModelRow,
  PersonRow,
  PersonTurn,
  QualityWeek,
  RepoCost,
  StopReason,
  StopRow,
  Stuck,
} from "./screens/insights";

/**
 * Insights' answer (screens/insights.ts), added up from the ticket rows (insights-rows.ts) and
 * the daily lines (insights-days.ts) when the page asks: two documents, whatever the period.
 *
 * A ticket is in the answer when it matches every filter: the person shown's own (`mine`: whose
 * it is by the one rule, whose.ts: the person linked to its Linear assignee, else who sent it,
 * else the person linked to its Linear creator, else nobody), its first coding run's repository and model. Its runs are added up whole with it.
 * Under `mine` the answer is made from the person's own tickets alone, and from their own acts
 * (the plans they approved, the merges they made). Three fields are never cut by the repository
 * and model filters, as the page builds its controls from them: `senders` (whose tickets are
 * kept, whatever the period), and `repos` and `modelNames` (those with a run in the period);
 * under `mine` they too are the person's own. What the daily lines hold stays whole only where
 * it is the team's on every screen: Home's numbers, in the flow's Open and Ready, each from the
 * newest line that counted it, with that line's day and whether the page around it is cut (null
 * where no line counted it: never a 0 as if counted); the most runs at once is everyone's work,
 * and shows on Everyone only.
 *
 * The bars are the tickets sent in the period, each from its Send to its merge (or now). Every
 * hour of a bar has an owner: a run's own stretches, and between runs whatever the last run left
 * it at: a question or a plan waiting on a person, a pull request waiting for its merge (also
 * after a run that changed nothing while the ticket's pull request was open), a run that
 * stopped, failed or was lost waiting to be sent again, the usage limit, or nobody ("waiting"). A ticket with a run from before steps were recorded is a plain bar, working and
 * waiting only. The totals over the bars, and the limit card's hours and busiest hour, are
 * added up from the bars themselves, so they agree whatever the filters.
 *
 * Cost is Claude Code's, kept apart by how it was paid, on the day a run handed in its result.
 * Under `mine` every cost is null: no money by person, unless `money` says the caller may see it
 * (an admin, on any view: Team, step 4).
 *
 * Browser-safe and pure: the time is given.
 */

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** At most this many bars: the newest Sends. The totals are the sums of those shown. */
export const INSIGHTS_BARS_MAX = 400;
/** A ticket counts as in the flow now when its row changed within this. */
export const FLOW_NOW_DAYS = 30;
/** A ticket is stuck when it has been in its stage this long. */
export const STUCK_DAYS = 1;
export const STUCK_MAX = 8;
const STOP_TICKETS_MAX = 10;

export interface InsightsInput {
  rows: readonly InsightsRow[];
  /** Whether costs show under `mine`: an admin's, for themselves or one person. Left out: not under `mine`. */
  money?: boolean;
  days: InsightsDays | null;
  query: InsightsQuery;
  /** The person shown: the signed-in person, or the one an admin picked. */
  login: string;
  nowMs: number;
  /** The team, for an admin's people table on Everyone (Team, step 4). Left out: no table. */
  people?: readonly { login: string; name: string | null; id?: number }[];
  /**
   * The team with each one's Linear account, for whose each ticket is (whose.ts). Left out: no
   * assignee is known to anyone, and a ticket is its sender's.
   */
  team?: readonly TeamLink[];
  /** The person shown's GitHub id, when known: told apart by it before the login. */
  personId?: number;
  /**
   * The person shown is the team's only one (insights-page.ts): their own page is cut from
   * nobody else's, so the team's numbers on it are not said to be someone else's.
   */
  alone?: boolean;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const startOfDay = (ms: number) => Math.floor(ms / DAY) * DAY;
const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;
const lower = (s: string | null | undefined) => (s ?? "").toLowerCase();

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return round(sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** Costs added: each way of paying apart, a null side stays null until one says. */
export function addCost(a: RowCost | InsightsCost | null, b: RowCost | null): InsightsCost | null {
  if (b === null) return a === null ? null : { ...a };
  const base = a ?? { subscription: null, tokens: null, missing: 0 };
  const plus = (x: number | null, y: number | null) => (x === null && y === null ? null : round((x ?? 0) + (y ?? 0), 4));
  return { subscription: plus(base.subscription, b.subscription), tokens: plus(base.tokens, b.tokens), missing: base.missing + b.missing };
}

/** A run's cost added: a run in the cost window with none recorded counts among those missing, so the page says "at least". */
export function addRunCost(a: InsightsCost | null, cost: RowCost | null): InsightsCost | null {
  if (cost !== null) return addCost(a, cost);
  return { subscription: a?.subscription ?? null, tokens: a?.tokens ?? null, missing: (a?.missing ?? 0) + 1 };
}

/** A ticket as the sums see it: its row with the facts of its first runs. */
interface Ticket {
  row: InsightsRow;
  key: string;
  title: string;
  sentAt: number;
  /** Who pressed Send (or started its first run from the label). */
  sender: string | null;
  /** Whose it is, by the one rule (whose.ts). Null: nobody's. */
  owner: Owner | null;
  repo: string;
  model: string;
  effort: string;
  steps: boolean;
  /**
   * Merged when every pull request its runs opened is: at the latest, by its person. `auto`:
   * Autopilot merged the last of them by itself (Settings, Runs), and `by` is null: nobody's merge.
   */
  merged: { at: number; by: string | null; auto?: true } | null;
  /** Over without a merge, as of then. Null: not, or a run started after it. */
  droppedAt: number | null;
  /** Whether it has a code review, and the first one's verdict, and the time it counts at. */
  firstReview: { approved: boolean; at: number; rounds: number } | null;
}

/** A ticket as the sums see it. `team` null: no one's links are known, so whose it is goes by who sent it alone. */
function ticketOf(row: InsightsRow, team: ReturnType<typeof teamIndex> | null): Ticket | null {
  const runs = row.runs;
  const first = runs[0];
  if (!first) return null;
  const sentAt = first.sentAt ?? first.startedAt ?? first.endedAt;
  if (sentAt === null) return null;
  const coding = runs.find((run) => run.kind !== "plan" && run.repo !== null) ?? null;
  // Merged means all of it: every pull request its runs opened (with none known, any merge).
  const urls = [...new Set(runs.flatMap((run) => (run.pr && !run.pr.added ? [run.pr.url.toLowerCase()] : [])))];
  const merges = urls.length === 0 ? row.merges : urls.map((url) => row.merges.find((one) => one.url.toLowerCase() === url));
  const merge = merges.length > 0 && merges.every((one) => one !== undefined) ? [...merges].sort((a, b) => b!.at - a!.at)[0]! : undefined;
  const lastStart = Math.max(...runs.map((run) => run.startedAt ?? 0));
  const droppedAt = !merge && row.dropped !== null && lastStart <= row.dropped.at ? row.dropped.at : null;
  let firstReview: Ticket["firstReview"] = null;
  const codeReviews = runs.flatMap((run) => run.reviews.filter((one) => one.role === "code").map((one) => ({ one, run })));
  if (codeReviews.length > 0) {
    const { one, run } = codeReviews[0]!;
    firstReview = { approved: one.verdict === "approved", at: run.endedAt ?? run.startedAt ?? sentAt, rounds: codeReviews.length - 1 };
  }
  return {
    row,
    key: row.key,
    title: row.title ?? row.key,
    sentAt,
    sender: senderOfRuns(runs),
    owner: whoseTicket({ assignee: team === null ? undefined : row.assignee, sender: senderOfRuns(runs), creator: team === null ? undefined : row.creator }, team ?? teamIndex([])),
    repo: coding?.repo ?? "",
    model: coding?.model ?? first.model ?? "",
    effort: coding?.effort ?? first.effort ?? "",
    steps: runs.every((run) => run.steps),
    // A merge Autopilot made by itself is nobody's: counted apart (autoMerged), never a person's.
    merged: merge ? (merge.how === "auto" ? { at: merge.at, by: null, auto: true as const } : { at: merge.at, by: merge.by }) : null,
    droppedAt,
    firstReview,
  };
}

/**
 * Whether a pull request the ticket's runs opened (not one added to another run's) was open and
 * not merged as a run ended: the ticket waits at it, whatever that run did.
 */
function pullWaiting(run: RowRun, row: InsightsRow): boolean {
  const end = run.endedAt ?? run.lostAt;
  if (end === null) return false;
  return row.runs.some((other) => {
    if (other === run || other.pr === null || other.pr.added) return false;
    const opened = other.pr.openedAt ?? other.endedAt;
    const url = other.pr.url.toLowerCase();
    return opened !== null && opened <= end && !row.merges.some((one) => one.url.toLowerCase() === url && one.at <= end);
  });
}

/** What a run left the ticket at, for the time after it until the next run. */
function afterRun(run: RowRun, t: Pick<Ticket, "owner" | "merged" | "row">): { kind: BallKind; turn?: PersonTurn; who?: string | null } {
  // Whose turn it is when nobody else is named: the ticket's person (whose.ts).
  const sender = t.owner?.login ?? null;
  // The merge's turn: whoever merged it, once merged; the ticket's person's while it is not. One
  // Autopilot merged by itself was nobody's turn: it waited on Autopilot.
  const merge: { kind: BallKind; turn?: PersonTurn; who?: string | null } = t.merged?.auto
    ? { kind: "waiting" }
    : { kind: "person" as const, turn: "merge" as const, who: t.merged ? t.merged.by : sender };
  // A question or plan still open at its end goes on as the person's turn: the ticket's person's
  // until someone answers. One answered leaves nobody's turn until the next run starts.
  const asked = [...run.stretches].reverse().find((one) => one.k === "person");
  if (asked && asked.to === null) return { kind: "person", turn: asked.turn === "plan" ? "plan" : "question", who: asked.who ?? sender };
  switch (run.reason) {
    case "pr_opened":
      return merge;
    case "no_changes":
      // Nothing needed changing on a ticket whose pull request waits: the ticket waits at it.
      return pullWaiting(run, t.row) ? merge : { kind: "person", turn: "again", who: sender };
    case "planned":
    case "question":
      if (asked) return { kind: "waiting" };
      return { kind: "person", turn: run.reason === "planned" ? "plan" : "question", who: sender };
    case "limit":
      return { kind: "limit" };
    case "stopped":
    case "lost":
    case "error":
    case "time_limit":
    case "conflict":
      return { kind: "person", turn: "again", who: sender };
    default:
      // Lost with no end recorded, or ended with a note that says no reason: sent again by a person.
      if (run.lostAt !== null || unexplained(run)) return { kind: "person", turn: "again", who: sender };
      return { kind: "waiting" };
  }
}

/** A ticket's bar: every hour from Send to its merge (or now) with its owner. */
export function barOf(t: Ticket, nowMs: number): BallTicket {
  const start = t.sentAt;
  const end = Math.max(start, t.merged?.at ?? t.droppedAt ?? nowMs);
  const pieces: { kind: BallKind; from: number; to: number; who?: string | null; turn?: PersonTurn }[] = [];
  let cursor = start;
  let gap: { kind: BallKind; turn?: PersonTurn; who?: string | null } = { kind: "waiting" };
  const runs = [...t.row.runs].sort((a, b) => (a.startedAt ?? a.endedAt ?? 0) - (b.startedAt ?? b.endedAt ?? 0));
  const put = (kind: BallKind, from: number, to: number, extra: { who?: string | null; turn?: PersonTurn } = {}) => {
    const a = Math.max(from, cursor);
    const b = Math.min(to, end);
    if (b <= a) return;
    pieces.push({ kind, from: a, to: b, ...extra });
    cursor = b;
  };
  runs.forEach((run, index) => {
    const runStart = run.startedAt ?? run.endedAt;
    if (runStart === null) return;
    const nextStart = runs.slice(index + 1).map((one) => one.startedAt ?? one.endedAt).find((at): at is number => at !== null) ?? end;
    const runEnd = run.endedAt ?? run.lostAt ?? (index === runs.length - 1 ? end : nextStart);
    put(gap.kind, cursor, runStart, gap);
    for (const s of [...run.stretches].sort((a, b) => a.from - b.from)) {
      // What its stretches leave out inside the run is Claude's (the worker's own steps).
      put(run.steps ? "claude" : "working", cursor, Math.min(s.from, runEnd));
      const to = s.to ?? (s.k === "person" ? nextStart : runEnd);
      put(s.k as BallKind, s.from, to, s.k === "person" ? { turn: s.turn === "plan" ? "plan" : "question", who: s.who ?? t.owner?.login ?? null } : {});
    }
    put(run.steps ? "claude" : "working", cursor, runEnd);
    gap = afterRun(run, t);
  });
  put(gap.kind, cursor, end, gap);

  // A plain bar: working and waiting only.
  const plain = !t.steps;
  const stretches: BallStretch[] = [];
  for (const p of pieces) {
    const kind: BallKind = plain ? (p.kind === "working" || p.kind === "claude" || p.kind === "codex" || p.kind === "checks" ? "working" : "waiting") : p.kind === "working" ? "claude" : p.kind;
    const extra = kind === "person" ? { who: p.who ?? null, turn: p.turn ?? "question" } : {};
    const before = stretches[stretches.length - 1];
    const from = (p.from - start) / HOUR;
    if (before && before.kind === kind && before.who === extra.who && before.turn === extra.turn && Math.abs(before.from + before.hours - from) < 1e-9) {
      before.hours += (p.to - p.from) / HOUR;
    } else stretches.push({ kind, from, hours: (p.to - p.from) / HOUR, ...extra });
  }
  return {
    key: t.key,
    title: t.title,
    repo: t.repo,
    sender: t.owner?.login ?? null,
    sentAt: new Date(t.sentAt).toISOString(),
    merged: t.merged ? { at: new Date(t.merged.at).toISOString(), by: t.merged.by, ...(t.merged.auto ? { auto: true as const } : {}) } : null,
    dropped: t.droppedAt === null ? null : { at: new Date(t.droppedAt).toISOString() },
    model: t.model,
    steps: t.steps,
    stretches: stretches.map((s) => ({ ...s, from: round(s.from, 4), hours: round(s.hours, 4) })),
  };
}

/** The totals over the bars: the sums of their stretches. */
export function barTotalsOf(bars: readonly BallTicket[]): BallTotals {
  const hours = { claude: 0, codex: 0, checks: 0, person: 0, limit: 0, working: 0, waiting: 0 } as Record<BallKind, number>;
  const people = new Map<string | null, number>();
  for (const bar of bars) {
    for (const s of bar.stretches) {
      hours[s.kind] += s.hours;
      if (s.kind === "person") people.set(s.who ?? null, (people.get(s.who ?? null) ?? 0) + s.hours);
    }
  }
  for (const kind of Object.keys(hours) as BallKind[]) hours[kind] = round(hours[kind], 4);
  const byPerson = [...people].map(([who, h]) => ({ who, hours: round(h, 4) })).sort((a, b) => b.hours - a.hours);
  return { hours, byPerson };
}

const STOP_LABELS: Record<StopReason, string> = {
  question: "A question",
  limit: "The usage limit",
  tests: "Tests",
  checks: "Failing checks",
  conflict: "A conflict",
  person: "Stopped by a person",
  other: "Another reason",
};

/** A run that ended, with a note on its ticket, and no reason known: a stop like an error. */
const unexplained = (run: RowRun) => run.reason === null && run.endedAt !== null && run.note !== null;

/** An error's stop, by what the run left: tests failing, else checks failing, else another reason. */
const failedOn = (run: RowRun): StopReason => (run.marks.testsLeft > 0 ? "tests" : run.marks.checksLeft > 0 ? "checks" : "other");

/** Why a run stopped, from its real ending. Null: it did not stop (it opened or added to a pull request, changed nothing, or planned). */
export function stopOf(run: RowRun): StopReason | null {
  if (unexplained(run)) return failedOn(run);
  switch (run.reason) {
    case "question":
      return "question";
    case "limit":
      return "limit";
    case "conflict":
      return "conflict";
    case "stopped":
      return "person";
    case "error":
      return failedOn(run);
    case "lost":
    case "time_limit":
    case "pull_over":
      return "other";
    case null:
      return run.lostAt !== null ? "other" : null;
    default:
      return null;
  }
}

const FLOW_LABELS: Record<FlowStage, string> = {
  open: "Open",
  ready: "Ready",
  sent: "Sent",
  approved: "Plan approved",
  pull: "Pull request open",
  merged: "Merged",
};

/** Where a ticket stands now, and since when; null when merged. */
function stageOf(t: Ticket): { stage: FlowStage; since: number } | null {
  if (t.merged || t.droppedAt !== null) return null;
  const runs = t.row.runs;
  const pr = runs.map((run) => run.pr).find((one) => one !== null && !one.added);
  if (pr) return { stage: "pull", since: pr.openedAt ?? runs.find((run) => run.pr === pr)?.endedAt ?? t.sentAt };
  const approvals = runs.flatMap((run) => run.approvals);
  if (approvals.length > 0) return { stage: "approved", since: Math.max(...approvals.map((one) => one.at)) };
  return { stage: "sent", since: t.sentAt };
}

/** Whose turn it is now on a ticket, and why. */
function turnNow(t: Ticket, stage: FlowStage, nowMs: number): { who: string | null; why: string; person: boolean } {
  const last = t.row.runs[t.row.runs.length - 1]!;
  const going = last.endedAt === null && last.lostAt === null && (last.startedAt ?? 0) > nowMs - 2 * DAY;
  const open = [...last.stretches].reverse().find((one) => one.k === "person" && one.to === null);
  const person = t.owner?.login ?? null;
  if (open) return { who: open.who ?? person, why: open.turn === "plan" ? "Waiting for the plan's approval" : "Waiting for an answer", person: true };
  if (going) return { who: null, why: "Autopilot is working on it", person: false };
  if (stage === "pull") return { who: person, why: "Waiting to be merged", person: true };
  const after = afterRun(last, t);
  if (after.kind === "person" && after.turn === "plan") return { who: person, why: "Waiting for the plan's approval", person: true };
  if (after.kind === "person" && after.turn === "question") return { who: person, why: "Waiting for an answer", person: true };
  if (after.kind === "person" && after.turn === "again") return { who: person, why: "Waiting to be sent again", person: true };
  if (after.kind === "limit") return { who: null, why: "Waiting on the usage limit", person: false };
  return { who: null, why: "Waiting", person: false };
}

export function insightsOf(input: InsightsInput): InsightsData {
  const { query, login, nowMs } = input;
  const period = query.period;
  const today = startOfDay(nowMs);
  const from = today - (period - 1) * DAY;
  const to = nowMs;
  const beforeFrom = from - period * DAY;
  const inPeriod = (ms: number | null | undefined) => ms !== null && ms !== undefined && ms >= from && ms <= to;
  const mine = query.mine === true;
  // Money by person is an admin's: under `mine` it shows only when the caller may see it.
  const noMoney = mine && input.money !== true;

  const known = input.team === undefined ? null : teamIndex(input.team);
  const team = known ?? teamIndex([]);
  const all = input.rows.map((row) => ticketOf(row, known)).filter((one): one is Ticket => one !== null);
  const shownPerson = { id: input.personId ?? team.byLogin.get(lower(login))?.id ?? null, login };
  const theirOwn = (t: Ticket, person: { id?: number | null; login: string } = shownPerson) => isOwner(t.owner, person);
  const filtered = (t: Ticket) => (!query.repo || lower(t.repo) === lower(query.repo)) && (!query.model || t.model === query.model);
  // What the page may speak of: under `mine`, the person's own tickets and nothing of anyone else's.
  const visible = mine ? all.filter((t) => theirOwn(t)) : all;
  const tickets = visible.filter(filtered);
  const runsOf = (list: readonly Ticket[]) => list.flatMap((t) => t.row.runs.map((run) => ({ t, run })));
  const runs = runsOf(tickets);

  // Never cut by the repository and model filters: whose tickets are kept, and the choices.
  const senders = new Set(visible.map((t) => lower(t.owner?.login)).filter((s) => s !== "")).size;
  const runInPeriod = (run: RowRun) => inPeriod(run.startedAt) || inPeriod(run.endedAt);
  const allRuns = runsOf(visible).filter(({ run }) => runInPeriod(run));
  const repos = [...new Set(allRuns.map(({ run }) => run.repo).filter((r): r is string => r !== null && r !== ""))].sort();
  const modelNames = [...new Set(allRuns.map(({ run }) => run.model).filter((m): m is string => m !== null && m !== ""))].sort();

  // The bars, and their sums.
  const shown = tickets.filter((t) => inPeriod(t.sentAt)).sort((a, b) => b.sentAt - a.sentAt).slice(0, INSIGHTS_BARS_MAX);
  const bars = shown.map((t) => barOf(t, nowMs));
  const totals = barTotalsOf(bars);

  // Shipped.
  const shippedIn = (a: number, b: number) => tickets.filter((t) => t.merged !== null && t.merged.at >= a && t.merged.at <= b);
  const shipped = shippedIn(from, to);
  const shippedBefore = shippedIn(beforeFrom, from - 1);
  const hoursToShip = (list: readonly Ticket[]) => list.map((t) => (t.merged!.at - t.sentAt) / HOUR);
  // A run that ended on a question asked one, steps or not.
  const handsOff = shipped.filter((t) => t.row.runs.every((run) => run.asked.questions === 0 && run.asked.sentBack === 0 && run.reason !== "question")).length;
  const reviewedTickets = tickets.filter((t) => t.firstReview !== null && inPeriod(t.firstReview.at));
  const firstTime = reviewedTickets.filter((t) => t.firstReview!.approved).length;

  // Cost, on the day a run handed in its result.
  const costRuns = runs.filter(({ run }) => run.costDay !== null && run.costDay >= dayOf(from) && run.costDay <= dayOf(to));
  let cost: InsightsCost | null = null;
  for (const { run } of costRuns) cost = addRunCost(cost, run.cost);

  // The flow.
  // In the flow now: not merged, not dropped, and its runs said something within FLOW_NOW_DAYS
  // (not the row's last write: the fill writes old rows today).
  const recent = tickets.filter((t) => (lastSign(t.row) ?? 0) >= nowMs - FLOW_NOW_DAYS * DAY);
  const now = new Map<FlowStage, number>();
  const stuck: Stuck[] = [];
  const waitingNow: string[] = [];
  for (const t of recent) {
    const at = stageOf(t);
    if (!at) continue;
    now.set(at.stage, (now.get(at.stage) ?? 0) + 1);
    const turn = turnNow(t, at.stage, nowMs);
    if (turn.person && turn.who !== null && lower(turn.who) === lower(login)) waitingNow.push(t.key);
    const days = (nowMs - at.since) / DAY;
    if (days >= STUCK_DAYS) stuck.push({ key: t.key, title: t.title, stage: at.stage, days: Math.floor(days), who: turn.who, why: turn.why });
  }
  stuck.sort((a, b) => b.days - a.days);
  // Home's numbers, as Home counted them: the team's whole board on every screen, a person's page
  // too, as nothing kept could cut them. Each from the newest line that counted it, with its day,
  // and said to be the team's where the page is cut.
  const lines = [...(input.days?.days ?? [])].reverse();
  // The page of the team's only person is cut from nobody's: only a filter cuts it.
  const cut = (mine && input.alone !== true) || Boolean(query.repo) || Boolean(query.model);
  const boardOf = (count: (home: HomeLine) => number | null): FlowBoard => {
    const line = lines.find((one) => one.home !== undefined && count(one.home) !== null);
    return line ? { count: count(line.home!), day: line.day, cut } : { count: null, day: null, cut };
  };
  const board: Partial<Record<FlowStage, FlowBoard>> = { open: boardOf((home) => home.openTickets), ready: boardOf((home) => home.ready) };
  const inStage = { sent: [] as number[], approved: [] as number[], pull: [] as number[] };
  for (const t of shipped) {
    const approval = t.row.runs.flatMap((run) => run.approvals).map((one) => one.at).sort((a, b) => a - b)[0];
    const pr = t.row.runs.map((run) => run.pr).find((one) => one !== null && !one.added);
    const opened = pr?.openedAt ?? null;
    const sentEnd = approval ?? opened;
    if (sentEnd !== null && sentEnd !== undefined) inStage.sent.push((sentEnd - t.sentAt) / HOUR);
    if (approval !== undefined && opened !== null) inStage.approved.push((opened - approval) / HOUR);
    if (opened !== null) inStage.pull.push((t.merged!.at - opened) / HOUR);
  }
  const flow: FlowStep[] = (["open", "ready", "sent", "approved", "pull", "merged"] as const).map((stage) => {
    const home = board[stage];
    return {
      stage,
      label: FLOW_LABELS[stage],
      // Not counted is 0 for a page from before, which reads `now` alone.
      now: home ? (home.count ?? 0) : stage === "merged" ? shipped.length : (now.get(stage) ?? 0),
      medianHours: stage === "sent" || stage === "approved" || stage === "pull" ? median(inStage[stage]) : null,
      ...(home ? { board: home } : {}),
    };
  });

  // Quality.
  const weeks: QualityWeek[] = [];
  const weekStart = (ms: number) => {
    const d = startOfDay(ms);
    return d - ((new Date(d).getUTCDay() + 6) % 7) * DAY;
  };
  // Weeks from Monday; the first starts with the period and the last ends today, so each says the
  // days it really covers.
  for (let w = weekStart(from); w <= to; w += 7 * DAY) {
    const inWeek = reviewedTickets.filter((t) => t.firstReview!.at >= w && t.firstReview!.at < w + 7 * DAY);
    weeks.push({
      week: dayOf(w),
      from: dayOf(Math.max(w, from)),
      to: dayOf(Math.min(w + 6 * DAY, to)),
      reviewed: inWeek.length,
      firstTime: inWeek.filter((t) => t.firstReview!.approved).length,
    });
  }
  const rounds: [number, number, number, number] = [0, 0, 0, 0];
  for (const t of reviewedTickets) rounds[Math.min(3, t.firstReview!.rounds)]! += 1;
  const endedRuns = runs.filter(({ run }) => inPeriod(run.endedAt ?? run.lostAt));
  let testsCaught = 0;
  let checksFixed = 0;
  let checksFailed = 0;
  const stopsBy = new Map<StopReason, { count: number; tickets: string[] }>();
  for (const { t, run } of endedRuns) {
    testsCaught += run.marks.testsCaught;
    checksFixed += run.marks.checksFixed;
    checksFailed += run.marks.checksFailed;
    const reason = stopOf(run);
    if (reason === null) continue;
    const kept = stopsBy.get(reason) ?? { count: 0, tickets: [] };
    kept.count += 1;
    if (!kept.tickets.includes(t.key) && kept.tickets.length < STOP_TICKETS_MAX) kept.tickets.push(t.key);
    stopsBy.set(reason, kept);
  }
  const stops: StopRow[] = (Object.keys(STOP_LABELS) as StopReason[])
    .filter((reason) => stopsBy.has(reason))
    .map((reason) => ({ reason, label: STOP_LABELS[reason], ...stopsBy.get(reason)! }));

  // Models: each model at each effort, by the runs that used it and the tickets it shipped.
  const models = new Map<string, ModelRow & { work: number[] }>();
  const modelRow = (model: string, effort: string) => {
    const id = `${model}\u0000${effort}`;
    let row = models.get(id);
    if (!row) models.set(id, (row = { model, effort, runs: 0, shipped: 0, cost: null, firstTime: 0, reviewed: 0, workHours: null, work: [] }));
    return row;
  };
  for (const { run } of runs.filter(({ run }) => runInPeriod(run))) {
    if (run.model) modelRow(run.model, run.effort ?? "").runs += 1;
  }
  for (const { run } of costRuns) if (run.model) modelRow(run.model, run.effort ?? "").cost = addRunCost(modelRow(run.model, run.effort ?? "").cost, run.cost);
  for (const t of shipped) {
    if (!t.model) continue;
    const row = modelRow(t.model, t.effort);
    row.shipped += 1;
    // Claude's own work is known only where every run has steps.
    if (t.steps) row.work.push(t.row.runs.reduce((sum, run) => sum + run.stretches.filter((s) => s.k === "claude").reduce((h, s) => h + ((s.to ?? s.from) - s.from) / HOUR, 0), 0));
  }
  for (const t of reviewedTickets) {
    if (!t.model) continue;
    const row = modelRow(t.model, t.effort);
    row.reviewed += 1;
    if (t.firstReview!.approved) row.firstTime += 1;
  }
  const modelRows: ModelRow[] = [...models.values()]
    .map(({ work, ...row }) => ({ ...row, cost: noMoney ? null : row.cost, workHours: median(work) }))
    .sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));

  // Cost by repository.
  const byRepo = new Map<string, RepoCost>();
  const repoRow = (repo: string) => {
    let row = byRepo.get(repo);
    if (!row) byRepo.set(repo, (row = { repo, shipped: 0, cost: null }));
    return row;
  };
  for (const t of shipped) if (t.repo) repoRow(t.repo).shipped += 1;
  for (const { t, run } of costRuns) {
    const repo = run.repo ?? t.repo;
    if (repo) repoRow(repo).cost = addRunCost(repoRow(repo).cost, run.cost);
  }
  const repoCost = [...byRepo.values()].map((row) => ({ ...row, cost: noMoney ? null : row.cost })).sort((a, b) => b.shipped - a.shipped || a.repo.localeCompare(b.repo));

  // The plan's limit, from the bars' own limit stretches.
  const limitWaits = bars.flatMap((bar) => {
    const sent = Date.parse(bar.sentAt);
    return bar.stretches.filter((s) => s.kind === "limit").map((s) => ({ step: "work" as const, from: sent + s.from * HOUR, to: sent + (s.from + s.hours) * HOUR, window: null }));
  });
  const byHour = new Array<number>(24).fill(0);
  for (const hours of limitHoursByHour(limitWaits, null).values()) hours.forEach((h, i) => (byHour[i]! += h));
  const peak = byHour.reduce((best, h, i) => (h > (byHour[best] ?? 0) ? i : best), 0);
  // The most runs at once counts every worker task, anyone's: not a person's page's to say.
  const busiestDays = mine ? [] : (input.days?.days ?? []).filter((one) => one.day >= dayOf(from) && one.day <= dayOf(to) && one.busiest !== undefined);
  const limit = {
    hours: totals.hours.limit,
    peakHourUtc: byHour[peak]! > 0 ? peak : null,
    busiest: busiestDays.length > 0 ? Math.max(...busiestDays.map((one) => one.busiest!)) : null,
  };

  // The signed-in person's row, under the repository and model filters: the tickets that are theirs
  // by the one rule, and their own acts on any ticket (the plans they approved, the merges they
  // made), which are theirs to see whoever's ticket it was.
  const theirs = all.filter(filtered);
  const me = lower(login);
  // Their own tickets sent to Autopilot in the period, by the one rule.
  const sent = theirs.filter((t) => theirOwn(t) && inPeriod(t.sentAt)).length;
  // A plan Autopilot approved by itself is nobody's: it is counted apart, below.
  const approved = theirs.flatMap((t) => t.row.runs.flatMap((run) => run.approvals)).filter((one) => one.auto !== true && lower(one.by) === me && inPeriod(one.at)).length;
  const autoApproved = theirs.flatMap((t) => t.row.runs.flatMap((run) => run.approvals)).filter((one) => one.auto === true && inPeriod(one.at)).length;
  // Tickets Autopilot merged by itself (Settings, Runs' "Merge automatically"): their own count, nobody's merge.
  const autoMerged = theirs.filter((t) => t.merged?.auto === true && inPeriod(t.merged.at)).length;
  const merged = theirs.filter((t) => t.merged !== null && lower(t.merged.by) === me && inPeriod(t.merged.at)).length;
  // Your turns that ended: answered, approved, merged. One still waiting would drag it.
  const myWaits = bars.flatMap((bar) => {
    const open = bar.merged === null && !bar.dropped;
    const last = bar.stretches[bar.stretches.length - 1];
    return bar.stretches.filter((s) => s.kind === "person" && lower(s.who) === me && !(open && s === last)).map((s) => s.hours);
  });
  const you: PersonRow | null =
    sent + approved + merged === 0 && waitingNow.length === 0 ? null : { login, sent, approved, merged, waitHours: median(myWaits), waitingNow };

  // The admins' people table: each person's tickets by the one rule, under the filters; then the
  // tickets that are nobody's, so the rows add up to Everyone.
  const rowOf = (list: readonly Ticket[]) => {
    const done = list.filter((t) => t.merged !== null && t.merged.at >= from && t.merged.at <= to);
    const ran = runsOf(list);
    let spent: InsightsCost | null = null;
    for (const { run } of ran) if (run.costDay !== null && run.costDay >= dayOf(from) && run.costDay <= dayOf(to)) spent = addRunCost(spent, run.cost);
    return { shipped: done.length, runs: ran.filter(({ run }) => runInPeriod(run)).length, medianHours: median(hoursToShip(done)), cost: spent };
  };
  // Never on a person's page: it is everyone's.
  const people =
    input.people === undefined || mine
      ? undefined
      : [
          ...input.people
            .map((person): PeopleRow => ({
              login: person.login,
              name: person.name,
              ...(person.id !== undefined ? { id: person.id } : {}),
              ...rowOf(theirs.filter((t) => theirOwn(t, { id: person.id ?? team.byLogin.get(lower(person.login))?.id ?? null, login: person.login }))),
            }))
            .sort((a, b) => a.login.localeCompare(b.login)),
          ...((list) => (list.length === 0 ? [] : [{ login: "", name: NOBODY_WORDS, nobody: true as const, ...rowOf(list) }]))(theirs.filter((t) => t.owner === null)),
        ];

  const both = shipped.filter((t) => t.owner !== null && t.merged!.by !== null);
  const firstSend = tickets.reduce<number | null>((min, t) => (min === null || t.sentAt < min ? t.sentAt : min), null);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    period,
    from: dayOf(from),
    to: dayOf(to),
    firstSendAt: firstSend === null ? null : new Date(firstSend).toISOString(),
    senders,
    repos,
    modelNames,
    headline: {
      shipped: shipped.length,
      shippedBefore: shippedBefore.length,
      medianHours: median(hoursToShip(shipped)),
      medianHoursBefore: median(hoursToShip(shippedBefore)),
      handsOff,
      firstTime,
      reviewed: reviewedTickets.length,
      cost: noMoney ? null : cost,
    },
    tickets: bars,
    totals,
    flow,
    stuck: stuck.slice(0, STUCK_MAX),
    quality: { weeks, rounds, testsCaught, checksFixed, checksFailed, stops },
    models: modelRows,
    repoCost,
    limit,
    you,
    mergedByOther: { other: both.filter((t) => lower(t.owner!.login) !== lower(t.merged!.by)).length, of: both.length },
    autoApproved,
    autoMerged,
    ...(people ? { people } : {}),
  };
}
