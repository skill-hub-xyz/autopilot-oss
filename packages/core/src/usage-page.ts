import { NO_TOKENS, USAGE_COMPANY_ORDER, addTokens, tokenTotal, type UsageCompany, type UsageTokens } from "./usage";
import type { LimitReading } from "./plan-limit";
import type { RollupCut, RollupDay, RollupLimit, UsageRollup } from "./usage-rollup";
import { RENEWAL_FALL, WEEKLY_NAME, type WeeklyKind } from "./weekly-ledger";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isCount = (value: unknown): value is number => isNumber(value) && value >= 0;
const isCompany = (value: unknown): value is UsageCompany => value === "anthropic" || value === "openai";
const TICKET = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;

/**
 * The Usage page (GET /api/usage), all of it from the daily roll-up (usage-rollup.ts): the page
 * never reads a run's record. For a period of the last `days` days, up to today:
 * - by company and model: tokens by kind, cost and runs, each company apart (the two costs are
 *   never added);
 * - the weekly window this week, from the ledger (weekly-ledger.ts): each stretch of its share and
 *   what used it, and where it heads at the pace so far;
 * - what used it, day by day: Autopilot's runs, outside Autopilot, not told apart; how many runs
 *   are still going (they settle what is not told apart), and the runs lost in the period;
 * - Autopilot's use by ticket, repository, model and effort, and step: each a share of the
 *   period's cost at API prices; a ticket's share of the weekly limit is an estimate, the day's
 *   Autopilot part shared out by cost;
 * - the waits on the limit, by day, by window and by hour (UTC: the page puts them in the
 *   reader's hours), and the tickets that waited longest;
 * - what the work was worth at API prices, and Codex's use.
 * Nobody is named: the roll-up keeps no person, so there is no cost by person.
 *
 * Browser-safe: the page reads its shape from here.
 */

/** The periods the page offers, in days. 70 is all the roll-up keeps. */
export const USAGE_PERIODS = [7, 30, 70] as const;
export type UsagePeriod = (typeof USAGE_PERIODS)[number];
export const isUsagePeriod = (n: number): n is UsagePeriod => (USAGE_PERIODS as readonly number[]).includes(n);
/** Tickets listed: the most used first. */
export const USAGE_PAGE_TICKETS = 8;
/** Tickets listed as having waited: the longest first. */
export const USAGE_PAGE_WAITED = 5;
/** The same window's reset, as two readings give it: within an hour. */
const SAME_RESET_MS = 60 * 60_000;

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface PageModel {
  model: string | null;
  costUsd: number | null;
  costMissing: number;
  tokens: UsageTokens;
  runs: number;
}

export interface PageCompany extends PageModel {
  company: UsageCompany;
  /** The most tokens first. */
  models: PageModel[];
}

/** One cut of Autopilot's use of the plan: its cost at API prices, and its share of the period's. */
export interface PageCut {
  key: string;
  costUsd: number;
  /** Of the period's cost at API prices, 0 to 1. */
  share: number;
}

export interface PageTicket {
  key: string;
  /** As kept when a run of it started (plain text). Null when not kept: the key alone. */
  title: string | null;
  /** Its repository's full name; null for a planning run, or not kept. */
  repo: string | null;
  costUsd: number;
  /** Of a week's limit: an estimate, each day's Autopilot part shared out by cost. Null with no reading. */
  weekShare: number | null;
}

export interface PageLimitDay extends RollupLimit {
  day: string;
}

/** One stretch of this week's window: from the share before it to `hi`, closed by the reading at `at`. */
export interface PageWeekPiece {
  lo: number;
  hi: number;
  kind: WeeklyKind;
  at: number;
  /**
   * When its rise began, when that is later than the piece below it ended: one person's runs
   * (usage-people.ts), each from its first reading. The line stays flat from the piece below until then.
   */
  from?: number;
}

export interface PageWeek {
  /** Epoch ms. */
  startsAt: number;
  resetsAt: number;
  /** In order, from the window's start. */
  pieces: PageWeekPiece[];
  /** The latest share accounted, and when it was read. */
  latest: { at: number; share: number } | null;
  /** When the window would be used up at the pace so far: null when not before it resets. */
  reachesAt: number | null;
  /** The share the window would end at, at the pace so far. */
  atReset: number;
  /**
   * Epoch ms: when the week's newest allowance began, when the plan renewed it within the week;
   * `pieces` and the pace are that allowance's, the pace from then. Null: the week has one allowance.
   */
  renewedAt: number | null;
}

export interface UsagePage {
  days: UsagePeriod;
  /** ISO 8601: when recording began, and when the cuts, the limit and the waits began (null: not yet). */
  since: string | null;
  cutsSince: string | null;
  /** Days of the period with anything recorded at all, counted from `since`. */
  recordedDays: number;
  companies: PageCompany[];
  /** The plan's weekly window, its share in each part per day of the period, oldest first. */
  limitDays: PageLimitDay[];
  limit: RollupLimit;
  /** Runs started and not handed in: what is not told apart settles as they do. */
  going: number;
  /** Runs closed in the period without handing in: what they used is not known. */
  lost: number;
  week: PageWeek | null;
  /** When the plan renewed its weekly allowance within its week, in the period: epoch ms, oldest first. */
  renewed: number[];
  tickets: PageTicket[];
  repos: PageCut[];
  efforts: PageCut[];
  steps: PageCut[];
  waits: {
    ms: number;
    /**
     * Each day with a wait, and its waits by hour in UTC (24 numbers), so the screen puts each
     * day's hours in that day's own clock. `byHour` is left out by an older control function.
     */
    byDay: { day: string; ms: number; byHour?: number[] }[];
    byWindow: { window: string; ms: number }[];
    byHourUtc: number[];
    /** The USAGE_PAGE_WAITED tickets that waited longest in the period. Empty before they were kept. */
    tickets: { key: string; title: string | null; ms: number }[];
  };
  /**
   * Autopilot's Claude Code at API prices over the whole period, and the tickets it went to.
   * `ticketCostUsd` is the Claude Code cost the cuts tie to those tickets (null when none is
   * counted): per ticket is it over `tickets`, never the whole cost. `allCut`: every day of the
   * period with Claude Code cost also has cuts; false when the period begins before tickets were
   * counted (`cutsSince`).
   */
  worth: { costUsd: number | null; costMissing: number; tickets: number; ticketCostUsd: number | null; allCut: boolean };
  codex: { runs: number; tokens: number; costUsd: number | null; costMissing: number };
  /**
   * Each agent's use (usage-view.ts reads the page with it), Anthropic's first, always both: by
   * day and run in the period, by calendar month over every kept day, when its use is known from,
   * and what ran before it was recorded. Costs as the agent's sign-in pays: never added across.
   */
  agents: AgentUse[];
}

// Each agent's use, by run, day and calendar month.

/** Use over a span: a day, a month, or a run. The cost is "at least" when `costMissing` > 0. */
export interface UseSpan {
  /** In US dollars: at API prices on a subscription, at list prices on a key. Null when none was known. */
  costUsd: number | null;
  /** Sessions or calls whose cost is not known (ended without saying it, or a model without a price). */
  costMissing: number;
  tokens: UsageTokens;
  /** Claude Code sessions or Codex calls. */
  calls: number;
}

export interface DayUse extends UseSpan {
  /** YYYY-MM-DD, UTC. */
  day: string;
  /** Runs and tasks that used the agent that day. */
  runs: number;
}

export interface MonthUse extends UseSpan {
  /** YYYY-MM, UTC. */
  month: string;
  runs: number;
  /** The first and last day of the month the kept days cover: the month is whole only when they are its first and last. */
  firstDay: string;
  lastDay: string;
}

export interface RunUse extends UseSpan {
  runId: string;
  /** The run's ticket; null for a task of no ticket (an explanation, a draft, a fresh read…). */
  ticket: string | null;
  /** As kept when the run started (plain text). Null when not kept. */
  title: string | null;
  /** When its use was put on the day (epoch ms): the rule the live path and the fill share. */
  at: number;
}

/**
 * Runs and calls that ran before the agent's use was recorded: Autopilot's own records say they
 * ran, their tokens were never kept. For Codex, `calls` is its reviews.
 */
export interface Unrecorded {
  runs: number;
  calls: number;
  /** YYYY-MM-DD: the first day with recorded use; those counted ran before it. */
  before: string;
}

/** The most runs an agent lists for a period: the newest first. */
export const USAGE_PAGE_RUNS = 50;

export interface AgentUse {
  company: UsageCompany;
  /** YYYY-MM-DD: the first day with any of its use recorded or filled, from the data. Null: none yet. */
  knownFrom: string | null;
  /** The period's whole: cost, tokens, calls. */
  total: UseSpan & { runs: number };
  /** The period's days with use, oldest first (days without use are left out). */
  byDay: DayUse[];
  /** Every calendar month the kept days touch, oldest first, the period or not. */
  byMonth: MonthUse[];
  /** The period's runs, newest first: at most USAGE_PAGE_RUNS. */
  byRun: RunUse[];
  /** The period's runs in all, listed or not. */
  runsInPeriod: number;
  /** Null when nothing ran unrecorded, or it is not counted yet. */
  unrecorded: Unrecorded | null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const RUN_ID = /^[\w-]{1,64}$/;

function readTokens(value: unknown): UsageTokens | null {
  if (!isRecord(value)) return null;
  const { input, output, cacheRead, cacheWrite } = value;
  if (!isCount(input) || !isCount(output) || !isCount(cacheRead) || !isCount(cacheWrite)) return null;
  return { input, output, cacheRead, cacheWrite };
}

function readSpan(value: unknown): UseSpan | null {
  if (!isRecord(value)) return null;
  const tokens = readTokens(value.tokens);
  if (tokens === null || (value.costUsd !== null && !isCount(value.costUsd)) || !isCount(value.costMissing) || !isCount(value.calls)) return null;
  return { costUsd: value.costUsd as number | null, costMissing: value.costMissing, tokens, calls: value.calls };
}

const list = <T,>(value: unknown, read: (one: unknown) => T | null): T[] =>
  Array.isArray(value) ? value.map(read).filter((one): one is T => one !== null) : [];

function readDayUse(value: unknown): DayUse | null {
  const span = readSpan(value);
  if (span === null || !isRecord(value) || typeof value.day !== "string" || !DAY.test(value.day) || !isCount(value.runs)) return null;
  return { ...span, day: value.day, runs: value.runs };
}

function readMonthUse(value: unknown): MonthUse | null {
  const span = readSpan(value);
  if (span === null || !isRecord(value) || typeof value.month !== "string" || !MONTH.test(value.month) || !isCount(value.runs)) return null;
  if (typeof value.firstDay !== "string" || !DAY.test(value.firstDay) || typeof value.lastDay !== "string" || !DAY.test(value.lastDay)) return null;
  return { ...span, month: value.month, runs: value.runs, firstDay: value.firstDay, lastDay: value.lastDay };
}

function readRunUse(value: unknown): RunUse | null {
  const span = readSpan(value);
  if (span === null || !isRecord(value) || typeof value.runId !== "string" || !RUN_ID.test(value.runId) || !isNumber(value.at) || value.at <= 0) return null;
  const ticket = typeof value.ticket === "string" && TICKET.test(value.ticket) ? value.ticket : null;
  const title = typeof value.title === "string" && value.title !== "" ? value.title.slice(0, 200) : null;
  return { ...span, runId: value.runId, ticket, title, at: Math.round(value.at) };
}

function readUnrecorded(value: unknown): Unrecorded | null {
  if (!isRecord(value) || !isCount(value.runs) || !isCount(value.calls) || typeof value.before !== "string" || !DAY.test(value.before)) return null;
  if (value.runs === 0 && value.calls === 0) return null;
  return { runs: value.runs, calls: value.calls, before: value.before };
}

export const NO_USE: Readonly<UseSpan & { runs: number }> = { costUsd: null, costMissing: 0, tokens: { ...NO_TOKENS }, calls: 0, runs: 0 };

/** One agent's use, checked. Null when it is not one. */
export function readAgentUse(value: unknown): AgentUse | null {
  if (!isRecord(value) || !isCompany(value.company)) return null;
  const knownFrom = typeof value.knownFrom === "string" && DAY.test(value.knownFrom) ? value.knownFrom : null;
  const span = readSpan(value.total);
  const runs = isRecord(value.total) && isCount(value.total.runs) ? value.total.runs : null;
  if (span === null || runs === null) return null;
  const byRun = list(value.byRun, readRunUse).slice(0, USAGE_PAGE_RUNS);
  return {
    company: value.company,
    knownFrom,
    total: { ...span, runs },
    byDay: list(value.byDay, readDayUse),
    byMonth: list(value.byMonth, readMonthUse),
    byRun,
    runsInPeriod: isCount(value.runsInPeriod) ? Math.max(value.runsInPeriod, byRun.length) : byRun.length,
    unrecorded: value.unrecorded === null || value.unrecorded === undefined ? null : readUnrecorded(value.unrecorded),
  };
}

/** Each company's use, Anthropic's first; one not given has none. */
export function readAgentUses(value: unknown): AgentUse[] {
  const given = list(value, readAgentUse);
  return USAGE_COMPANY_ORDER.map(
    (company) =>
      given.find((one) => one.company === company) ?? {
        company,
        knownFrom: null,
        total: { ...NO_USE, tokens: { ...NO_TOKENS } },
        byDay: [],
        byMonth: [],
        byRun: [],
        runsInPeriod: 0,
        unrecorded: null,
      },
  );
}

const addCost = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : a + b);
const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** A cut over the period, for one company: by key, cost added up. */
function addCuts(days: readonly RollupDay[], pick: (day: RollupDay) => readonly RollupCut[] | undefined): Map<string, number> {
  const by = new Map<string, number>();
  for (const day of days) for (const cut of pick(day) ?? []) if (cut.company === "anthropic") by.set(cut.key, (by.get(cut.key) ?? 0) + (cut.costUsd ?? 0));
  return by;
}

function shares(by: Map<string, number>, total: number): PageCut[] {
  return [...by.entries()]
    .filter(([, cost]) => cost > 0)
    .map(([key, costUsd]) => ({ key, costUsd, share: total > 0 ? costUsd / total : 0 }))
    .sort((a, b) => b.costUsd - a.costUsd);
}

/** Anthropic's cost on a day, at API prices. */
const claudeCost = (day: RollupDay) => day.models.filter((one) => one.company === "anthropic").reduce((sum, one) => sum + (one.costUsd ?? 0), 0);

/**
 * This week's window from the ledger. The plan's latest reading (`reading`) can be ahead of it (a
 * reading kept while the sums' write failed, or of a kind the ledger did not take): when it is of
 * the same window, newer than the last stretch and higher, the rise between them is one stretch
 * not told apart, and the share and the pace are the reading's. Otherwise the ledger alone.
 */
function weekOf(doc: UsageRollup, nowMs: number, reading: LimitReading | null): PageWeek | null {
  return weekAndRenewal(doc, nowMs, reading).week;
}

/**
 * The week, and the time of a renewal the plan's latest reading shows before the ledger has learned
 * it: a reading of the same reset, later than the allowance's top and below it by more than
 * RENEWAL_FALL. The week is then the new allowance from that reading alone: one piece from 0 to its
 * share, not told apart, and no pace from a single point. Nothing is written: the ledger learns the
 * renewal when the run that read it hands in, and the two then agree.
 */
function weekAndRenewal(doc: UsageRollup, nowMs: number, reading: LimitReading | null): { week: PageWeek | null; renewal: { at: number; after: number } | null } {
  // The newest reset's newest allowance.
  const w = [...(doc.weekly ?? [])].sort((a, b) => b.resetsAt - a.resetsAt || (b.begins ?? 0) - (a.begins ?? 0))[0];
  if (!w || w.resetsAt <= nowMs) return { week: null, renewal: null };
  const startsAt = w.resetsAt - WEEK_MS;
  const renewedAt = w.begins ?? null;
  // The pace runs from when the allowance began.
  const paceFrom = renewedAt ?? startsAt;
  const pieces: PageWeekPiece[] = w.pieces.map(({ lo, hi, kind, at }) => ({ lo, hi, kind, at }));
  const weekly = reading?.windows.find((one) => one.name === WEEKLY_NAME);
  const last = pieces.at(-1);
  const top = last?.hi ?? w.floor;
  if (
    reading &&
    weekly?.share != null &&
    weekly.resetsAt !== null &&
    Math.abs(weekly.resetsAt - w.resetsAt) <= SAME_RESET_MS &&
    reading.at > (last?.at ?? paceFrom) &&
    reading.at <= nowMs &&
    weekly.share < top - RENEWAL_FALL
  ) {
    const share = weekly.share;
    const week: PageWeek = {
      startsAt,
      resetsAt: w.resetsAt,
      pieces: share > 0 ? [{ lo: 0, hi: share, kind: "unclear", at: reading.at }] : [],
      latest: { at: reading.at, share },
      reachesAt: null,
      atReset: round(share),
      renewedAt: reading.at,
    };
    return { week, renewal: { at: reading.at, after: last?.at ?? paceFrom } };
  }
  if (
    reading &&
    weekly?.share != null &&
    weekly.resetsAt !== null &&
    Math.abs(weekly.resetsAt - w.resetsAt) <= SAME_RESET_MS &&
    reading.at > (last?.at ?? paceFrom) &&
    reading.at <= nowMs &&
    weekly.share > top
  ) {
    pieces.push({ lo: top, hi: weekly.share, kind: "unclear", at: reading.at });
  }
  const end = pieces.at(-1);
  const latest = end ? { at: end.at, share: end.hi } : null;
  let reachesAt: number | null = null;
  let atReset = latest?.share ?? 0;
  if (latest && latest.at > paceFrom && latest.share > 0) {
    const rate = latest.share / (latest.at - paceFrom);
    atReset = rate * (w.resetsAt - paceFrom);
    if (latest.share >= 1) reachesAt = latest.at;
    else {
      const at = paceFrom + 1 / rate;
      reachesAt = at < w.resetsAt ? at : null;
    }
  }
  return { week: { startsAt, resetsAt: w.resetsAt, pieces, latest, reachesAt, atReset: round(atReset), renewedAt }, renewal: null };
}

/**
 * The renewals in the period, oldest first, with one the latest reading shows before the ledger
 * learned it. The ledger's own rule says which renewal a point is: the one begun after the top it
 * fell from. So the live one is left out only when a kept renewal lies between that top's time and
 * the reading (which the ledger, learning in order, never leaves while the week is drawn below it).
 */
function renewedIn(doc: UsageRollup | null, live: { at: number; after: number } | null, from: string, nowMs: number): number[] {
  const kept = (doc?.renewals ?? []).filter((at) => dayOf(at) >= from && at <= nowMs);
  if (live === null || dayOf(live.at) < from || kept.some((at) => at > live.after && at <= live.at)) return kept;
  return [...kept, live.at].sort((a, b) => a - b);
}

/**
 * The page for the last `days` days of the roll-up, up to `nowMs`. `reading` is the plan's latest
 * reading, the one the page's meter shows: this week's chart agrees with it (weekOf).
 */
export function usagePage(doc: UsageRollup | null, nowMs: number, days: UsagePeriod, reading: LimitReading | null = null): UsagePage {
  const from = dayOf(nowMs - (days - 1) * DAY_MS);
  const inPeriod = (doc?.days ?? []).filter((one) => one.day >= from);
  const sinceDay = doc ? dayOf(Date.parse(doc.since)) : null;
  const recordedDays = sinceDay === null ? 0 : Math.min(days, Math.floor((Date.parse(dayOf(nowMs)) - Date.parse(sinceDay)) / DAY_MS) + 1);

  // By company and model.
  const companies: PageCompany[] = [];
  for (const company of USAGE_COMPANY_ORDER) {
    const models = new Map<string, PageModel>();
    let runs = 0;
    for (const day of inPeriod) {
      runs += day.runs[company] ?? 0;
      for (const one of day.models) {
        if (one.company !== company) continue;
        const was = models.get(one.model ?? "") ?? { model: one.model, costUsd: null, costMissing: 0, tokens: { ...NO_TOKENS }, runs: 0 };
        models.set(one.model ?? "", {
          model: one.model,
          costUsd: addCost(was.costUsd, one.costUsd),
          costMissing: was.costMissing + one.costMissing,
          tokens: addTokens(was.tokens, one.tokens),
          runs: was.runs + one.runs,
        });
      }
    }
    if (models.size === 0) continue;
    const list = [...models.values()].sort((a, b) => tokenTotal(b.tokens) - tokenTotal(a.tokens));
    companies.push({
      company,
      model: null,
      costUsd: list.reduce<number | null>((sum, one) => addCost(sum, one.costUsd), null),
      costMissing: list.reduce((sum, one) => sum + one.costMissing, 0),
      tokens: list.reduce((sum, one) => addTokens(sum, one.tokens), { ...NO_TOKENS }),
      runs,
      models: list,
    });
  }

  // The plan's weekly window, day by day.
  const limitDays = inPeriod.filter((one) => one.limit).map((one) => ({ day: one.day, ...one.limit! }));
  const limit = limitDays.reduce((sum, one) => ({ autopilot: sum.autopilot + one.autopilot, outside: sum.outside + one.outside, unclear: sum.unclear + one.unclear }), {
    autopilot: 0,
    outside: 0,
    unclear: 0,
  });

  // Autopilot's use, cut; tickets with their estimated share of the weekly limit.
  const cutDays = inPeriod.filter((one) => one.cuts);
  const total = cutDays.reduce((sum, day) => sum + (day.cuts!.steps.filter((cut) => cut.company === "anthropic").reduce((s, cut) => s + (cut.costUsd ?? 0), 0)), 0);
  const ticketCost = addCuts(cutDays, (day) => day.cuts?.tickets);
  ticketCost.delete("");
  const ticketShare = new Map<string, number>();
  for (const day of cutDays) {
    const dayCost = claudeCost(day);
    const part = day.limit?.autopilot ?? 0;
    if (dayCost <= 0 || part <= 0) continue;
    for (const cut of day.cuts!.tickets) {
      if (cut.company !== "anthropic" || cut.key === "" || !cut.costUsd) continue;
      ticketShare.set(cut.key, (ticketShare.get(cut.key) ?? 0) + (part * cut.costUsd) / dayCost);
    }
  }
  const anyReading = limitDays.length > 0;
  const names = new Map((doc?.tickets ?? []).map((one) => [one.key, one]));
  const tickets = [...ticketCost.entries()]
    .filter(([, cost]) => cost > 0)
    .sort((a, b) => (ticketShare.get(b[0]) ?? 0) - (ticketShare.get(a[0]) ?? 0) || b[1] - a[1])
    .slice(0, USAGE_PAGE_TICKETS)
    .map(([key, costUsd]) => {
      const named = names.get(key);
      return { key, title: named?.title ?? null, repo: named?.repo ?? null, costUsd, weekShare: anyReading ? round(ticketShare.get(key) ?? 0) : null };
    });

  // Waits on the limit.
  const byHourUtc = Array.from({ length: 24 }, () => 0);
  const byWindow = new Map<string, number>();
  const byDay: { day: string; ms: number; byHour: number[] }[] = [];
  const waited = new Map<string, number>();
  for (const day of inPeriod) {
    if (!day.waits) continue;
    byDay.push({ day: day.day, ms: day.waits.ms, byHour: [...day.waits.byHour] });
    for (const one of day.waits.tickets ?? []) waited.set(one.key, (waited.get(one.key) ?? 0) + one.ms);
    day.waits.byHour.forEach((ms, hour) => (byHourUtc[hour] = (byHourUtc[hour] ?? 0) + ms));
    for (const [window, ms] of Object.entries(day.waits.byWindow)) byWindow.set(window, (byWindow.get(window) ?? 0) + ms);
  }

  const weekNow = doc ? weekAndRenewal(doc, nowMs, reading) : { week: null, renewal: null };
  const claude = companies.find((one) => one.company === "anthropic");
  const codex = companies.find((one) => one.company === "openai");
  const agents = USAGE_COMPANY_ORDER.map((company) => agentUse(doc, inPeriod, from, company));
  return {
    days,
    since: doc?.since ?? null,
    cutsSince: doc?.cutsSince ?? null,
    recordedDays,
    companies,
    limitDays,
    limit: { autopilot: round(limit.autopilot), outside: round(limit.outside), unclear: round(limit.unclear) },
    going: doc?.open?.length ?? 0,
    lost: inPeriod.reduce((sum, one) => sum + (one.lost ?? 0), 0),
    week: weekNow.week,
    renewed: renewedIn(doc, weekNow.renewal, from, nowMs),
    tickets,
    repos: shares(addCuts(cutDays, (day) => day.cuts?.repos), total),
    efforts: shares(addCuts(cutDays, (day) => day.cuts?.efforts), total),
    steps: shares(addCuts(cutDays, (day) => day.cuts?.steps), total),
    waits: {
      ms: byDay.reduce((sum, one) => sum + one.ms, 0),
      byDay,
      byWindow: [...byWindow.entries()].map(([window, ms]) => ({ window, ms })).sort((a, b) => b.ms - a.ms),
      byHourUtc,
      tickets: [...waited.entries()]
        .filter(([, ms]) => ms > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, USAGE_PAGE_WAITED)
        .map(([key, ms]) => ({ key, title: names.get(key)?.title ?? null, ms })),
    },
    worth: {
      costUsd: claude?.costUsd ?? null,
      costMissing: claude?.costMissing ?? 0,
      tickets: ticketCost.size,
      ticketCostUsd: ticketCost.size === 0 ? null : round([...ticketCost.values()].reduce((sum, cost) => sum + cost, 0)),
      allCut: inPeriod.every((day) => day.cuts !== undefined || !day.models.some((one) => one.company === "anthropic")),
    },
    codex: { runs: codex?.runs ?? 0, tokens: codex ? tokenTotal(codex.tokens) : 0, costUsd: codex?.costUsd ?? null, costMissing: codex?.costMissing ?? 0 },
    agents,
  };
}

/** A day's use by one company, from its models. Null when it used none. */
function dayUseOf(day: RollupDay, company: UsageCompany): DayUse | null {
  const mine = day.models.filter((one) => one.company === company);
  if (mine.length === 0) return null;
  return {
    day: day.day,
    runs: day.runs[company] ?? 0,
    costUsd: mine.reduce<number | null>((sum, one) => addCost(sum, one.costUsd), null),
    costMissing: mine.reduce((sum, one) => sum + one.costMissing, 0),
    tokens: mine.reduce((sum, one) => addTokens(sum, one.tokens), { ...NO_TOKENS }),
    calls: mine.reduce((sum, one) => sum + (one.calls ?? 0), 0),
  };
}

function addSpans<T extends UseSpan & { runs: number }>(into: T, one: UseSpan & { runs: number }): T {
  return {
    ...into,
    costUsd: addCost(into.costUsd, one.costUsd),
    costMissing: into.costMissing + one.costMissing,
    tokens: addTokens(into.tokens, one.tokens),
    calls: into.calls + one.calls,
    runs: into.runs + one.runs,
  };
}

/**
 * One company's use: its days in the period, its months over every kept day, its runs in the
 * period (newest first), when it is known from, and what ran unrecorded (both kept on the roll-up).
 */
function agentUse(doc: UsageRollup | null, inPeriod: readonly RollupDay[], from: string, company: UsageCompany): AgentUse {
  const byDay = inPeriod.map((day) => dayUseOf(day, company)).filter((one): one is DayUse => one !== null);
  const months = new Map<string, MonthUse>();
  for (const day of doc?.days ?? []) {
    const use = dayUseOf(day, company);
    if (use === null) continue;
    const month = day.day.slice(0, 7);
    const was = months.get(month);
    const base: MonthUse = was ?? { month, firstDay: day.day, lastDay: day.day, ...NO_USE, tokens: { ...NO_TOKENS } };
    months.set(month, { ...addSpans(base, use), firstDay: base.firstDay < day.day ? base.firstDay : day.day, lastDay: base.lastDay > day.day ? base.lastDay : day.day });
  }
  const runs = (doc?.runUses ?? []).filter((one) => one.company === company && dayOf(one.at) >= from).sort((a, b) => b.at - a.at);
  const firstDay = (doc?.days ?? []).find((day) => day.models.some((one) => one.company === company))?.day ?? null;
  const known = doc?.knownFrom?.[company] ?? null;
  const knownFrom = known !== null && (firstDay === null || known < firstDay) ? known : firstDay;
  const unrecorded = doc?.unrecorded?.[company] ?? null;
  return {
    company,
    knownFrom,
    total: byDay.reduce<UseSpan & { runs: number }>((sum, one) => addSpans(sum, one), { ...NO_USE, tokens: { ...NO_TOKENS } }),
    byDay,
    byMonth: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
    byRun: runs.slice(0, USAGE_PAGE_RUNS).map(({ company: _company, ...run }) => ({ ...run, title: run.title ?? (run.ticket === null ? null : (doc?.tickets ?? []).find((one) => one.key === run.ticket)?.title ?? null) })),
    runsInPeriod: runs.length,
    unrecorded: unrecorded !== null && (unrecorded.runs > 0 || unrecorded.calls > 0) ? { ...unrecorded } : null,
  };
}

/** Checks a page from the API: its shape, enough for the screen to draw it. Null when it is not one. */
export function readUsagePage(value: unknown): UsagePage | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Partial<UsagePage>;
  if (typeof v.days !== "number" || !isUsagePeriod(v.days) || !Array.isArray(v.companies) || !Array.isArray(v.limitDays)) return null;
  if (!v.limit || !v.waits || !Array.isArray(v.waits.byHourUtc) || !Array.isArray(v.waits.tickets) || !v.worth || !v.codex || !Array.isArray(v.tickets)) return null;
  if (!Array.isArray(v.repos) || !Array.isArray(v.efforts) || !Array.isArray(v.steps)) return null;
  // A page from an older control function (during a deploy) has no ticket cost: per ticket is not known.
  const worth = v.worth as Partial<UsagePage["worth"]>;
  const ticketCostUsd = typeof worth.ticketCostUsd === "number" ? worth.ticketCostUsd : null;
  const allCut = worth.allCut === true;
  // An older answer has no renewals, and its week no renewedAt.
  const renewed = Array.isArray(v.renewed) ? v.renewed.filter((at): at is number => typeof at === "number" && Number.isFinite(at)) : [];
  const week = v.week ? { ...v.week, renewedAt: typeof v.week.renewedAt === "number" ? v.week.renewedAt : null } : (v.week ?? null);
  return { ...(v as UsagePage), week, renewed, worth: { ...(v.worth as UsagePage["worth"]), ticketCostUsd, allCut }, agents: readAgentUses((v as { agents?: unknown }).agents) };
}
