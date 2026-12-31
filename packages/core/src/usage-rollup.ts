import {
  NO_TOKENS,
  USAGE_COMPANY_ORDER,
  addTokens,
  costMissingIn,
  sessionsIn,
  tokenTotal,
  type SessionUsage,
  type UsageCompany,
  type UsageTokens,
} from "./usage";
import type { LimitReading, LimitWait } from "./plan-limit";
import { accountRun, loseRun, readLost, readRenewals, readWeekly, type LedgerState, type LostRun, type WeeklyKind, type WeeklyWindow } from "./weekly-ledger";

/**
 * What runs used, added up by day: the one daily roll-up, for Runners' "Used in the last 30 days"
 * and the Usage page.
 *
 * The control function keeps one document in the bucket's config/ folder (USAGE_ROLLUP_KEY),
 * changed only by conditional writes over the version it read: each run's record (and each
 * review task's) is added once, when the run hands in its result. It is keyed by run: the ids of
 * the runs added are kept, so adding the same run twice changes nothing. A run is noted in the
 * open list as its task starts, and leaves it as it hands in.
 *
 * Each day holds what runs used by company and model (since 2026-12-13), and from part 3 on
 * (`cutsSince`) the same by repository, by model and effort, by step and by ticket, each per
 * company; the weekly window's share by Autopilot's runs and by use outside them, from its
 * ledger (weekly-ledger.ts, kept in the document); the waits on the plan's limit by hour; and the
 * runs started, ended and lost. Days from before part 3 keep only what they had: nothing is
 * filled in afterwards, and nothing is counted twice. A day that cannot be read is skipped, never
 * the whole document.
 *
 * A run that never hands in its result (stopped hard, or its worker lost) adds nothing: what it
 * used was never handed in, so it is not known. It is closed as lost when its task is found
 * stopped (or after OPEN_KEPT_MS): counted among the day's runs lost, and the stretches of the
 * weekly window it may have gone in stay unclear. One that hands in after all is ended, and its
 * loss is taken back (while it is among the ledger's LOST_RUNS newest lost runs).
 *
 * Bounded: the last ROLLUP_DAYS days, a cut of at most ROLLUP_TICKETS tickets a day, the ids of
 * the last ROLLUP_RUNS runs and at most ROLLUP_OPEN open runs; and never over ROLLUP_MAX_BYTES,
 * the oldest days going first. Nothing is ever deleted from the bucket: older days and ids fall
 * out of the document as it is written.
 *
 * Browser-safe: Runners reads the window's shape from here.
 */

export const USAGE_ROLLUP_KEY = "config/usage/rollup.json";
/** Where a roll-up that could not be read is kept, before it is started again. */
export const unreadableRollupKey = (atMs: number) => `config/usage/rollup-unreadable-${new Date(atMs).toISOString().replace(/[:.]/g, "-")}.json`;

/** Days of sums kept: a 30-day period and the one before it, so the Usage page can compare, and a late result still lands on its day. */
export const ROLLUP_DAYS = 70;
/** Run ids kept, so that a run handed in twice is added once. */
export const ROLLUP_RUNS = 5_000;
/** The days Runners shows. */
export const USAGE_WINDOW_DAYS = 30;

const DAY_MS = 86_400_000;

/** One model's sums on one day. */
export interface RollupModel {
  company: UsageCompany;
  model: string | null;
  costUsd: number | null;
  /** Sessions or calls whose cost is not known. */
  costMissing: number;
  tokens: UsageTokens;
  /** Runs that used it. */
  runs: number;
  /** Sessions or calls. Left out on days kept before calls were counted. */
  calls?: number;
}

/**
 * One cut of a day's sums: a repository, a model at an effort, a step or a ticket, for one
 * company. The companies' costs are never added together, so each cut is per company.
 */
export interface RollupCut {
  /**
   * What it is cut by: the repository ("example-org/web", or "" for a run of no one repository,
   * a planning run), "<model> <effort>" ("?" for one not known), the step ("work") or the
   * ticket's key ("" past ROLLUP_TICKETS a day: the rest, together).
   */
  key: string;
  company: UsageCompany;
  costUsd: number | null;
  costMissing: number;
  tokens: UsageTokens;
  /** Runs counted in it. */
  runs: number;
}

/** The cuts of one day. */
export interface RollupCuts {
  repos: RollupCut[];
  efforts: RollupCut[];
  steps: RollupCut[];
  tickets: RollupCut[];
}

/**
 * The weekly window of the Claude plan on one day, in its own share points (0.05 is 5% of the
 * window), as the ledger accounts it (weekly-ledger.ts): each point of share counted once, on the
 * day of the reading that closed it.
 * - `autopilot`: covered by a run's own readings;
 * - `outside`: risen while no run of Autopilot's went;
 * - `unclear`: risen while one may have gone; it turns into one of the two when that run hands in,
 *   or stays when the run was lost, or when it was before recording began.
 */
export interface RollupLimit {
  autopilot: number;
  outside: number;
  unclear: number;
}

/** The waits on the plan's limit on one day, in milliseconds. */
export interface RollupWaits {
  ms: number;
  /** By hour of the day, in UTC: 24 numbers. The page puts them in the reader's hours. */
  byHour: number[];
  /** By the window that refused the run ("" when the plan named none). */
  byWindow: Record<string, number>;
  /** By ticket: the ROLLUP_WAIT_TICKETS that waited longest that day. Left out before. */
  tickets?: { key: string; ms: number }[];
}

/** A ticket as the page names it: kept once, when a run of it starts (or hands in). */
export interface RollupTicket {
  key: string;
  /** Its title as it was when a run of it started, cut to TICKET_TITLE_MAX. Null when not kept. */
  title: string | null;
  /** The repository its run worked in; null for a planning run. */
  repo: string | null;
}

export interface RollupDay {
  /** YYYY-MM-DD, in UTC. */
  day: string;
  models: RollupModel[];
  /** Runs that used each company. */
  runs: Partial<Record<UsageCompany, number>>;
  /** From part 3 on (CUTS_SINCE): left out on the days before, which are never filled in. */
  cuts?: RollupCuts;
  limit?: RollupLimit;
  waits?: RollupWaits;
  /**
   * Runs started that day (as their task started); runs started so that handed in their result
   * that day; runs closed as lost that day (their task stopped without handing in, or they
   * passed OPEN_KEPT_MS). Ask Codex and the other tasks are in none of the three.
   */
  started?: number;
  ended?: number;
  lost?: number;
}

/** A run that has started and not handed in its result: going, waiting, or lost. */
export interface OpenRun {
  runId: string;
  /** Epoch ms, as its task started. */
  at: number;
}

export interface UsageRollup {
  v: 1;
  /** ISO 8601: when the first run was added. */
  since: string;
  /** ISO 8601: when the first run was added with its cuts, its waits and its limit (this part). Left out before. */
  cutsSince?: string;
  /** Oldest first. */
  days: RollupDay[];
  /** The runs added, oldest first. */
  ids: string[];
  /** Runs started and not yet handed in, oldest first: at most ROLLUP_OPEN, none older than OPEN_KEPT_MS. */
  open?: OpenRun[];
  /** The weekly window's ledger: its newest windows, and the runs lost (weekly-ledger.ts). */
  weekly?: WeeklyWindow[];
  lost?: LostRun[];
  /** When the plan renewed its weekly allowance within a week, epoch ms, oldest first (weekly-ledger.ts). */
  renewals?: number[];
  /** The earliest weekly reading the ledger has taken, epoch ms (weekly-ledger.ts). */
  ledgerFrom?: number;
  /**
   * The ledger's version: one written before LEDGER_VERSION is rebuilt once from the kept readings
   * (rebuiltLedger). A document begun by this version has it.
   */
  ledgerVersion?: number;
  /** The tickets the page names, newest last: at most ROLLUP_TICKET_NAMES. */
  tickets?: RollupTicket[];
  /** Each run's use by one company, oldest first, within the kept days: the page's "by run". */
  runUses?: RollupRun[];
  /** Per company, YYYY-MM-DD: the first day its use is known from, when older than the first kept day with it. */
  knownFrom?: Partial<Record<UsageCompany, string>>;
  /** Per company: runs and calls Autopilot's records say ran before its use was recorded. */
  unrecorded?: Partial<Record<UsageCompany, { runs: number; calls: number; before: string }>>;
}

/** One run's use by one company, as kept on the roll-up. */
export interface RollupRun {
  company: UsageCompany;
  runId: string;
  ticket: string | null;
  /** Null: the ticket's kept title is used, when there is one. */
  title: string | null;
  /** Epoch ms: when its use was put on the day. */
  at: number;
  costUsd: number | null;
  costMissing: number;
  tokens: UsageTokens;
  calls: number;
}

/** Tickets a day keeps a cut of: the rest are added up under "". */
export const ROLLUP_TICKETS = 60;
/** Tickets whose title and repository are kept. */
export const ROLLUP_TICKET_NAMES = 300;
/** Tickets a day keeps the waits of: the longest first. */
export const ROLLUP_WAIT_TICKETS = 30;
/** A kept title is cut to this. */
export const TICKET_TITLE_MAX = 120;
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;
const REPO_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

/** A ticket's title as kept: one line of plain text, no control characters, at most TICKET_TITLE_MAX. */
export function keptTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (text === "") return null;
  return text.length <= TICKET_TITLE_MAX ? text : `${text.slice(0, TICKET_TITLE_MAX - 1).trimEnd()}…`;
}

/** The list with `ticket` kept as the newest: what it says replaces what was kept, a title never lost to none. */
function withTicket(list: readonly RollupTicket[], ticket: RollupTicket): RollupTicket[] {
  if (!TICKET_KEY.test(ticket.key)) return [...list];
  const was = list.find((one) => one.key === ticket.key);
  const kept: RollupTicket = { key: ticket.key, title: ticket.title ?? was?.title ?? null, repo: ticket.repo ?? was?.repo ?? null };
  return [...list.filter((one) => one.key !== ticket.key), kept].slice(-ROLLUP_TICKET_NAMES);
}

function readTickets(value: unknown): RollupTicket[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((one): one is Record<string, unknown> => isRecord(one) && typeof one.key === "string" && TICKET_KEY.test(one.key))
    .map((one) => ({
      key: one.key as string,
      title: keptTitle(one.title),
      repo: typeof one.repo === "string" && REPO_NAME.test(one.repo) ? one.repo : null,
    }))
    .slice(-ROLLUP_TICKET_NAMES);
}

/** Runs the open list keeps. */
export const ROLLUP_OPEN = 200;
/**
 * How long a run that never hands in its result, and whose stopped task was never found, is
 * taken as maybe going: two weekly windows. Past this it is closed as lost.
 */
export const OPEN_KEPT_MS = 14 * 86_400_000;
/** The document is kept under this, well under the 1 MB a JSON read takes: the oldest days go first. */
export const ROLLUP_MAX_BYTES = 800_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const RUN_ID = /^[\w-]{1,64}$/;
const MODEL = /^[A-Za-z0-9][\w.:-]{0,59}$/;
const CUT_KEY = /^[\w./@ :?-]{0,120}$/;

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function readTokens(value: unknown): UsageTokens | null {
  if (!isRecord(value)) return null;
  const { input, output, cacheRead, cacheWrite } = value;
  if (!isCount(input) || !isCount(output) || !isCount(cacheRead) || !isCount(cacheWrite)) return null;
  return { input, output, cacheRead, cacheWrite };
}

function readModel(value: unknown): RollupModel | null {
  if (!isRecord(value)) return null;
  const { company, model, costUsd, costMissing, runs } = value;
  if (company !== "anthropic" && company !== "openai") return null;
  if (model !== null && !(typeof model === "string" && MODEL.test(model))) return null;
  if (costUsd !== null && !isCount(costUsd)) return null;
  if (!isCount(costMissing) || !isCount(runs)) return null;
  const tokens = readTokens(value.tokens);
  if (tokens === null) return null;
  return { company, model, costUsd, costMissing, tokens, runs, ...(isCount(value.calls) ? { calls: value.calls } : {}) };
}

/** Run uses the document keeps: the newest, within the kept days. */
export const ROLLUP_RUN_USES = 1_500;

function readRunUse(value: unknown): RollupRun | null {
  if (!isRecord(value) || (value.company !== "anthropic" && value.company !== "openai") || typeof value.runId !== "string" || !RUN_ID.test(value.runId)) return null;
  if (!isCount(value.at) || value.at <= 0 || (value.costUsd !== null && !isCount(value.costUsd)) || !isCount(value.costMissing) || !isCount(value.calls)) return null;
  const tokens = readTokens(value.tokens);
  if (tokens === null) return null;
  const ticket = typeof value.ticket === "string" && TICKET_KEY.test(value.ticket) ? value.ticket : null;
  return { company: value.company, runId: value.runId, ticket, title: keptTitle(value.title), at: value.at, costUsd: value.costUsd, costMissing: value.costMissing, tokens, calls: value.calls };
}

function readPerCompany<T>(value: unknown, read: (one: unknown) => T | null): Partial<Record<UsageCompany, T>> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Partial<Record<UsageCompany, T>> = {};
  for (const company of USAGE_COMPANY_ORDER) {
    const one = read(value[company]);
    if (one !== null) out[company] = one;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const readDay = (value: unknown): string | null => (typeof value === "string" && DAY.test(value) ? value : null);
const readUnrecorded = (value: unknown): { runs: number; calls: number; before: string } | null =>
  isRecord(value) && isCount(value.runs) && isCount(value.calls) && readDay(value.before) !== null ? { runs: value.runs, calls: value.calls, before: value.before as string } : null;

function readCut(value: unknown): RollupCut | null {
  if (!isRecord(value) || typeof value.key !== "string" || !CUT_KEY.test(value.key)) return null;
  const { company, costUsd, costMissing, runs } = value;
  if (company !== "anthropic" && company !== "openai") return null;
  if ((costUsd !== null && !isCount(costUsd)) || !isCount(costMissing) || !isCount(runs)) return null;
  const tokens = readTokens(value.tokens);
  return tokens === null ? null : { key: value.key, company, costUsd, costMissing, tokens, runs };
}

const readCuts = (value: unknown): RollupCut[] =>
  Array.isArray(value) ? value.map(readCut).filter((one): one is RollupCut => one !== null) : [];

function readDayExtras(one: Record<string, unknown>): Partial<RollupDay> {
  const extras: Partial<RollupDay> = {};
  if (isRecord(one.cuts)) {
    extras.cuts = { repos: readCuts(one.cuts.repos), efforts: readCuts(one.cuts.efforts), steps: readCuts(one.cuts.steps), tickets: readCuts(one.cuts.tickets) };
  }
  if (isRecord(one.limit) && isCount(one.limit.autopilot) && isCount(one.limit.outside) && isCount(one.limit.unclear)) {
    extras.limit = { autopilot: one.limit.autopilot, outside: one.limit.outside, unclear: one.limit.unclear };
  }
  const waits = one.waits;
  if (isRecord(waits) && isCount(waits.ms) && Array.isArray(waits.byHour) && waits.byHour.length === 24 && waits.byHour.every(isCount) && isRecord(waits.byWindow)) {
    const byWindow: Record<string, number> = {};
    for (const [name, ms] of Object.entries(waits.byWindow)) if (/^[a-z0-9_]{0,40}$/.test(name) && isCount(ms)) byWindow[name] = ms;
    const tickets = Array.isArray(waits.tickets)
      ? waits.tickets
          .filter((t): t is { key: string; ms: number } => isRecord(t) && typeof t.key === "string" && TICKET_KEY.test(t.key) && isCount(t.ms))
          .map((t) => ({ key: t.key, ms: t.ms }))
          .slice(0, ROLLUP_WAIT_TICKETS)
      : null;
    extras.waits = { ms: waits.ms, byHour: [...(waits.byHour as number[])], byWindow, ...(tickets ? { tickets } : {}) };
  }
  if (isCount(one.started)) extras.started = one.started;
  if (isCount(one.ended)) extras.ended = one.ended;
  if (isCount(one.lost)) extras.lost = one.lost;
  return extras;
}

/**
 * The document as kept, checked. Null when it is not one: it is then started again. A document
 * from before part 3 reads as it is: its days have no cuts, and nothing in them changes.
 */
export function readUsageRollup(value: unknown): UsageRollup | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.since !== "string" || Number.isNaN(Date.parse(value.since))) return null;
  if (!Array.isArray(value.days) || !Array.isArray(value.ids)) return null;
  const days: RollupDay[] = [];
  for (const one of value.days) {
    // A malformed day is left out, never the whole document.
    if (!isRecord(one) || typeof one.day !== "string" || !DAY.test(one.day) || !Array.isArray(one.models) || !isRecord(one.runs)) continue;
    const runs: Partial<Record<UsageCompany, number>> = {};
    for (const company of USAGE_COMPANY_ORDER) if (isCount(one.runs[company])) runs[company] = one.runs[company];
    days.push({ day: one.day, models: one.models.map(readModel).filter((model): model is RollupModel => model !== null), runs, ...readDayExtras(one) });
  }
  const ids = value.ids.filter((id): id is string => typeof id === "string" && RUN_ID.test(id));
  const doc: UsageRollup = { v: 1, since: value.since, days, ids };
  if (typeof value.cutsSince === "string" && !Number.isNaN(Date.parse(value.cutsSince))) doc.cutsSince = value.cutsSince;
  if (Array.isArray(value.open)) {
    doc.open = value.open
      .filter((one): one is OpenRun => isRecord(one) && typeof one.runId === "string" && RUN_ID.test(one.runId) && isCount(one.at))
      .map((one) => ({ runId: one.runId, at: one.at }))
      .slice(-ROLLUP_OPEN);
  }
  const weekly = readWeekly(value.weekly);
  if (weekly.length > 0) doc.weekly = weekly;
  const renewals = readRenewals(value.renewals);
  if (renewals.length > 0) doc.renewals = renewals;
  if (typeof value.ledgerFrom === "number" && Number.isFinite(value.ledgerFrom) && value.ledgerFrom > 0) doc.ledgerFrom = value.ledgerFrom;
  if (typeof value.ledgerVersion === "number" && Number.isInteger(value.ledgerVersion) && value.ledgerVersion > 0) doc.ledgerVersion = value.ledgerVersion;
  const lost = readLost(value.lost);
  if (lost.length > 0) doc.lost = lost;
  const tickets = readTickets(value.tickets);
  if (tickets.length > 0) doc.tickets = tickets;
  if (Array.isArray(value.runUses)) {
    const runUses = value.runUses.map(readRunUse).filter((one): one is RollupRun => one !== null).slice(-ROLLUP_RUN_USES);
    if (runUses.length > 0) doc.runUses = runUses;
  }
  const knownFrom = readPerCompany(value.knownFrom, readDay);
  if (knownFrom) doc.knownFrom = knownFrom;
  const unrecorded = readPerCompany(value.unrecorded, readUnrecorded);
  if (unrecorded) doc.unrecorded = unrecorded;
  return doc;
}

/** What the roll-up is told of a run besides what it used: where it ran and what it waited for. */
export interface RunFacts {
  /** The ticket's key, when the run is a ticket's. */
  ticket: string | null;
  /** The repository it worked in; null for a run of no one repository (a planning run). */
  repo: string | null;
  /** Its waits on the plan's limit (plan-limit.ts). */
  waits?: readonly LimitWait[];
  /** The plan's limit as its sessions read it: the weekly window's ledger accounts it (weekly-ledger.ts). */
  readings?: readonly LimitReading[];
  /**
   * Not a run: a read of the plan's limit (the Usage page's fresh read). Its use goes into the
   * day's sums, models, calls and cuts, and its readings into the ledger, but it adds no by-run
   * row and counts in no count of runs.
   */
  notARun?: boolean;
  /** The ticket's title, when the caller knows it (the fill, from Insights' rows): kept among the named tickets. */
  title?: string | null;
}

/** A copy of a day that can be changed without changing the one read. */
const copyDay = (one: RollupDay): RollupDay => structuredClone(one);

function dayIn(days: RollupDay[], day: string): RollupDay {
  let found = days.find((one) => one.day === day);
  if (!found) {
    found = { day, models: [], runs: {} };
    days.push(found);
    days.sort((a, b) => a.day.localeCompare(b.day));
  }
  return found;
}

const addCost = (was: number | null, one: number | null) => (one === null ? was : (was ?? 0) + one);

/** Adds a session to the cut `key` of `cuts`, counting the run once per cut. */
function addToCut(cuts: RollupCut[], key: string, one: SessionUsage, counted: Set<string>, tag: string, isRun = true): void {
  let cut = cuts.find((kept) => kept.key === key && kept.company === one.company);
  if (!cut) {
    cut = { key, company: one.company, costUsd: null, costMissing: 0, tokens: { ...NO_TOKENS }, runs: 0 };
    cuts.push(cut);
  }
  const mark = `${tag} ${one.company} ${key}`;
  cut.costUsd = addCost(cut.costUsd, one.costUsd);
  cut.costMissing += costMissingIn(one);
  cut.tokens = addTokens(cut.tokens, one.tokens);
  if (isRun && !counted.has(mark)) cut.runs += 1;
  counted.add(mark);
}

const emptyWaits = (): RollupWaits => ({ ms: 0, byHour: Array.from({ length: 24 }, () => 0), byWindow: {} });

/** Each wait, hour by hour, on the day each hour falls on. A wait the run ended in ends with the run. */
function addWaits(days: RollupDay[], waits: readonly LimitWait[], endMs: number, ticket: string | null): void {
  const HOUR = 3_600_000;
  // Counted only within the days kept and up to the run's end: a far end (a worker's fault, a
  // clock that jumped) must not walk the hours for ever.
  const kept = Date.parse(`${oldestDay(endMs)}T00:00:00Z`);
  for (const wait of waits) {
    const from = Math.max(wait.from, kept);
    const to = Math.min(wait.to ?? endMs, endMs);
    for (let at = from; at < to; ) {
      const next = Math.min(to, (Math.floor(at / HOUR) + 1) * HOUR);
      const day = dayIn(days, dayOf(at));
      day.waits ??= emptyWaits();
      const ms = next - at;
      day.waits.ms += ms;
      day.waits.byHour[new Date(at).getUTCHours()]! += ms;
      const window = wait.window ?? "";
      day.waits.byWindow[window] = (day.waits.byWindow[window] ?? 0) + ms;
      if (ticket !== null && TICKET_KEY.test(ticket)) {
        const tickets = (day.waits.tickets ??= []);
        const kept = tickets.find((one) => one.key === ticket);
        if (kept) kept.ms += ms;
        else tickets.push({ key: ticket, ms });
        tickets.sort((a, b) => b.ms - a.ms);
        tickets.splice(ROLLUP_WAIT_TICKETS);
      }
      at = next;
    }
  }
}

/** The document under ROLLUP_MAX_BYTES: the oldest days go first, never today. */
function withinBounds(doc: UsageRollup): UsageRollup {
  // The oldest runs' lines go before any day's sums.
  while ((doc.runUses?.length ?? 0) > 0 && JSON.stringify(doc).length > ROLLUP_MAX_BYTES) doc.runUses!.splice(0, Math.max(1, Math.ceil(doc.runUses!.length / 10)));
  if (doc.runUses?.length === 0) delete doc.runUses;
  while (doc.days.length > 1 && JSON.stringify(doc).length > ROLLUP_MAX_BYTES) doc.days.shift();
  return doc;
}

/** The days kept at `nowMs`. */
const oldestDay = (nowMs: number) => dayOf(nowMs - (ROLLUP_DAYS - 1) * DAY_MS);

/** The ledger on a copy of the document's parts: its moves land in `days`. */
function ledgerOf(doc: UsageRollup | null, days: RollupDay[], nowMs: number): LedgerState {
  const oldest = oldestDay(nowMs);
  return {
    weekly: structuredClone(doc?.weekly ?? []),
    lost: structuredClone(doc?.lost ?? []),
    renewals: [...(doc?.renewals ?? [])],
    from: doc?.ledgerFrom ?? null,
    open: [...(doc?.open ?? [])],
    addToDay(at: number, kind: WeeklyKind, amount: number) {
      const day = dayOf(at);
      if (day < oldest || amount === 0) return;
      const found = dayIn(days, day);
      const limit = (found.limit ??= { autopilot: 0, outside: 0, unclear: 0 });
      limit[kind] = Math.max(0, Math.round((limit[kind] + amount) * 1e6) / 1e6);
    },
  };
}

/** Runs open longer than OPEN_KEPT_MS are lost, on the day they are found so. */
function ageOut(state: LedgerState, days: RollupDay[], nowMs: number, handingIn?: string): void {
  // The run handing in is never aged out by its own hand-in: runs have no time limit.
  for (const one of state.open.filter((each) => each.at <= nowMs - OPEN_KEPT_MS && each.runId !== handingIn)) {
    loseRun(state, one.runId, one.at, nowMs);
    const today = dayIn(days, dayOf(nowMs));
    today.lost = (today.lost ?? 0) + 1;
  }
}

/** The document as written: the ledger's parts with it, the oldest days and ids let go, under its size. */
function written(
  doc: UsageRollup | null,
  days: RollupDay[],
  ids: string[],
  state: LedgerState,
  nowMs: number,
  cutsSince?: string,
  tickets: readonly RollupTicket[] = doc?.tickets ?? [],
  runUses: readonly RollupRun[] = doc?.runUses ?? [],
): UsageRollup {
  const oldest = oldestDay(nowMs);
  const uses = runUses.filter((one) => dayOf(one.at) >= oldest).slice(-ROLLUP_RUN_USES);
  return withinBounds({
    v: 1,
    since: doc?.since ?? new Date(nowMs).toISOString(),
    ...(cutsSince ? { cutsSince } : {}),
    days: days.filter((one) => one.day >= oldest),
    ids,
    open: state.open.slice(-ROLLUP_OPEN),
    ...(state.weekly.length > 0 ? { weekly: state.weekly } : {}),
    ...(state.lost.length > 0 ? { lost: state.lost } : {}),
    ...(state.renewals.length > 0 ? { renewals: state.renewals } : {}),
    ...(state.from !== null ? { ledgerFrom: state.from } : {}),
    // A document begun now is of this version; an older one stays as it was until it is rebuilt.
    ...(doc === null || doc.ledgerVersion !== undefined ? { ledgerVersion: doc?.ledgerVersion ?? LEDGER_VERSION } : {}),
    ...(tickets.length > 0 ? { tickets: [...tickets] } : {}),
    ...(uses.length > 0 ? { runUses: [...uses] } : {}),
    ...(doc?.knownFrom ? { knownFrom: { ...doc.knownFrom } } : {}),
    ...(doc?.unrecorded ? { unrecorded: structuredClone(doc.unrecorded) } : {}),
  });
}

/**
 * The document with a run's start noted: in the open list until it hands in its result, and
 * counted among the day's runs started. Null when it is there already (a start tried twice), or
 * the run handed in already. `ticket`, when the run is a ticket's, is kept among the tickets the
 * page names: its title and repository as they are now.
 */
export function runOpened(doc: UsageRollup | null, runId: string, atMs: number, ticket?: RollupTicket): UsageRollup | null {
  if (!RUN_ID.test(runId) || doc?.ids.includes(runId) || doc?.open?.some((one) => one.runId === runId)) return null;
  const days = (doc?.days ?? []).map(copyDay);
  const today = dayIn(days, dayOf(atMs));
  today.started = (today.started ?? 0) + 1;
  const state = ledgerOf(doc, days, atMs);
  ageOut(state, days, atMs);
  state.open = [...state.open, { runId, at: atMs }];
  const tickets = ticket ? withTicket(doc?.tickets ?? [], { ...ticket, title: keptTitle(ticket.title) }) : doc?.tickets;
  return written(doc, days, [...(doc?.ids ?? [])], state, atMs, doc?.cutsSince, tickets);
}

/**
 * The document with an open run closed as lost: its task stopped without handing in its result.
 * Null when there is nothing to change: it handed in, or it is not open.
 */
export function runLost(doc: UsageRollup | null, runId: string, atMs: number): UsageRollup | null {
  const open = doc?.open?.find((one) => one.runId === runId);
  if (!doc || !open || doc.ids.includes(runId)) return null;
  const days = doc.days.map(copyDay);
  const state = ledgerOf(doc, days, atMs);
  loseRun(state, runId, open.at, atMs);
  const today = dayIn(days, dayOf(atMs));
  today.lost = (today.lost ?? 0) + 1;
  ageOut(state, days, atMs);
  return written(doc, days, [...doc.ids], state, atMs, doc.cutsSince);
}

/**
 * The document with a run's record added on the day it ended, the oldest days and ids let go,
 * its readings accounted in the weekly window's ledger, and the run out of the open list. Without
 * `facts` (a test, or a run handed in as before part 3), only the models, steps and efforts are
 * cut. Null when there is nothing to change: the run was added before, or used nothing and was
 * not open. `notes`, when given, is told why a run's readings were not accounted.
 */
export function addToRollup(
  doc: UsageRollup | null,
  runId: string,
  atMs: number,
  sessions: readonly SessionUsage[],
  facts?: RunFacts,
  notes?: string[],
  /** Now, when the run's use is put on a past day (the fill, `atMs` its end): the ledger and the bounds go by it. */
  nowMs: number = atMs,
): UsageRollup | null {
  if (!RUN_ID.test(runId) || doc?.ids.includes(runId)) return null;
  const wasOpen = doc?.open?.some((one) => one.runId === runId) === true;
  // Given up as lost before it handed in (found stopped, or open past OPEN_KEPT_MS): it was not.
  const lostAs = doc?.lost?.find((one) => one.runId === runId);
  const wasLost = lostAs !== undefined;
  if (sessions.length === 0 && !wasOpen && !wasLost && (facts?.waits ?? []).length === 0) return null;
  const day = dayOf(atMs);
  const days = (doc?.days ?? []).map(copyDay);
  const today = dayIn(days, day);
  const counted = new Set<string>();
  const isRun = facts?.notARun !== true;
  for (const one of sessions) {
    let model = today.models.find((kept) => kept.company === one.company && kept.model === one.model);
    if (!model) {
      model = { company: one.company, model: one.model, costUsd: null, costMissing: 0, tokens: { ...NO_TOKENS }, runs: 0 };
      today.models.push(model);
    }
    const key = `${one.company} ${one.model ?? ""}`;
    model.costUsd = addCost(model.costUsd, one.costUsd);
    model.costMissing += costMissingIn(one);
    model.tokens = addTokens(model.tokens, one.tokens);
    model.calls = (model.calls ?? 0) + sessionsIn(one);
    if (isRun && !counted.has(key)) model.runs += 1;
    counted.add(key);
  }
  const runUses = [...(doc?.runUses ?? []), ...(isRun ? runRowsOf(runId, atMs, sessions, facts?.ticket ?? null) : [])].sort((a, b) => a.at - b.at);
  if (isRun) for (const company of new Set(sessions.map((one) => one.company))) today.runs[company] = (today.runs[company] ?? 0) + 1;
  if (sessions.length > 0) {
    const cuts = (today.cuts ??= { repos: [], efforts: [], steps: [], tickets: [] });
    const ticketKey = facts?.ticket ?? null;
    const ticketCut =
      ticketKey === null ? null : cuts.tickets.some((one) => one.key === ticketKey) || new Set(cuts.tickets.map((one) => one.key)).size < ROLLUP_TICKETS ? ticketKey : "";
    for (const one of sessions) {
      if (facts !== undefined) addToCut(cuts.repos, facts.repo ?? "", one, counted, "repo", isRun);
      addToCut(cuts.efforts, `${one.model ?? "?"} ${one.effort ?? "?"}`, one, counted, "effort", isRun);
      addToCut(cuts.steps, one.step, one, counted, "step", isRun);
      if (ticketCut !== null) addToCut(cuts.tickets, ticketCut, one, counted, "ticket", isRun);
    }
  }
  if (facts?.waits && facts.waits.length > 0) addWaits(days, facts.waits, atMs, facts.ticket);
  // Only a run that was open (started as a ticket's run) is counted as ended: started and ended
  // count the same runs. One lost before it handed in was open too: ended, and its loss taken back
  // on the day it was counted, the day it was found lost (its `to`), when that day is still kept.
  if (wasOpen || wasLost) today.ended = (today.ended ?? 0) + 1;
  if (lostAs) {
    const counted = days.find((one) => one.day === dayOf(lostAs.to));
    if (counted?.lost) counted.lost -= 1;
    if (counted?.lost === 0) delete counted.lost;
  }
  const state = ledgerOf(doc, days, nowMs);
  ageOut(state, days, nowMs, runId);
  const why = accountRun(state, runId, facts?.readings ?? []);
  if (why !== null) notes?.push(`run ${runId}: its readings of the weekly window were not split: ${why}`);
  // The earliest run added with its cuts, whatever order runs are added in.
  const cutsSince = facts !== undefined ? earlier(doc?.cutsSince, atMs) : doc?.cutsSince;
  // A ticket's run that hands in is kept among the named tickets too: its title as kept, if any.
  const tickets = facts?.ticket ? withTicket(doc?.tickets ?? [], { key: facts.ticket, title: keptTitle(facts.title), repo: facts.repo }) : doc?.tickets;
  return written(doc, days, [...(doc?.ids ?? []), runId].slice(-ROLLUP_RUNS), state, nowMs, cutsSince, tickets, runUses);
}

/** The earlier of a kept ISO time and `atMs`, as ISO. */
function earlier(kept: string | undefined, atMs: number): string {
  const was = kept === undefined ? NaN : Date.parse(kept);
  return Number.isFinite(was) && was <= atMs ? kept! : new Date(atMs).toISOString();
}

/** The weekly ledger's version (weekly-ledger.ts): 2 dates claimed parts by their readings and keeps the time before recording apart, in any order. */
export const LEDGER_VERSION = 2;

/**
 * The ledger rebuilt once from the kept readings (the plan-limit document's, with their runs):
 * its windows, renewals and every day's limit sums, the runs taken in the order of their last
 * reading, as if handed in in time order. Only runs the sums have (in `ids`) and that are not
 * open: an open run's readings come with its result. The lost runs stay as kept. Cost, tokens,
 * runs and cuts are untouched; `cutsSince` becomes the earliest run kept by row, when earlier.
 * Null when the document is of this version already. Gives the notes of runs whose readings were
 * not split.
 */
export function rebuiltLedger(
  doc: UsageRollup,
  readings: readonly (LimitReading & { runId: string })[],
  nowMs: number,
  notes?: string[],
): UsageRollup | null {
  if ((doc.ledgerVersion ?? 1) >= LEDGER_VERSION) return null;
  const handed = new Set(doc.ids);
  const open = new Set((doc.open ?? []).map((one) => one.runId));
  const byRun = new Map<string, LimitReading[]>();
  for (const { runId, ...reading } of readings) {
    if (!handed.has(runId) || open.has(runId)) continue;
    byRun.set(runId, [...(byRun.get(runId) ?? []), reading]);
  }
  const days = doc.days.map(copyDay);
  for (const day of days) delete day.limit;
  const state = ledgerOf({ ...doc, weekly: [], renewals: [] }, days, nowMs);
  state.from = null;
  const runs = [...byRun.entries()].sort((a, b) => Math.max(...a[1].map((r) => r.at)) - Math.max(...b[1].map((r) => r.at)));
  for (const [runId, kept] of runs) {
    const why = accountRun(state, runId, kept);
    if (why !== null) notes?.push(`run ${runId}: its readings of the weekly window were not split: ${why}`);
  }
  // accountRun takes each run out of the open and lost lists: they stay as kept.
  state.open = [...(doc.open ?? [])];
  state.lost = structuredClone(doc.lost ?? []);
  const firstRow = Math.min(...(doc.runUses ?? []).map((one) => one.at));
  const cutsSince = Number.isFinite(firstRow) ? earlier(doc.cutsSince, firstRow) : doc.cutsSince;
  return { ...written(doc, days, doc.ids, state, nowMs, cutsSince, doc.tickets, doc.runUses), ledgerVersion: LEDGER_VERSION };
}

/** A run's by-run rows: one per company it used. */
function runRowsOf(runId: string, atMs: number, sessions: readonly SessionUsage[], ticket: string | null): RollupRun[] {
  const rows: RollupRun[] = [];
  for (const company of USAGE_COMPANY_ORDER) {
    const mine = sessions.filter((one) => one.company === company);
    if (mine.length === 0) continue;
    const known = mine.filter((one) => one.costUsd !== null);
    rows.push({
      company,
      runId,
      ticket: ticket && TICKET_KEY.test(ticket) ? ticket : null,
      title: null,
      at: atMs,
      costUsd: known.length === 0 ? null : known.reduce((sum, one) => sum + one.costUsd!, 0),
      costMissing: mine.reduce((sum, one) => sum + costMissingIn(one), 0),
      tokens: mine.reduce((sum, one) => addTokens(sum, one.tokens), { ...NO_TOKENS }),
      calls: mine.reduce((sum, one) => sum + sessionsIn(one), 0),
    });
  }
  return rows;
}

/**
 * A run the sums counted before they kept runs by row and accounted readings (in `ids`, with no
 * by-run row): its rows added and its readings accounted in the weekly window's ledger, its use
 * added to no day, model or cut again. Null when it has a row already, or is not in `ids`, or
 * there is nothing to add. `notes` is told why its readings were not split, when they were not.
 */
export function withRunRows(
  doc: UsageRollup,
  runId: string,
  atMs: number,
  sessions: readonly SessionUsage[],
  facts: Pick<RunFacts, "ticket" | "readings" | "title"> & { repo?: string | null },
  nowMs: number,
  notes?: string[],
): UsageRollup | null {
  if (!doc.ids.includes(runId) || (doc.runUses ?? []).some((one) => one.runId === runId)) return null;
  const rows = runRowsOf(runId, atMs, sessions, facts.ticket);
  const readings = facts.readings ?? [];
  if (rows.length === 0 && readings.length === 0) return null;
  const days = doc.days.map(copyDay);
  const state = ledgerOf(doc, days, nowMs);
  const why = readings.length > 0 ? accountRun(state, runId, readings) : null;
  if (why !== null) notes?.push(`run ${runId}: its readings of the weekly window were not split: ${why}`);
  const runUses = [...(doc.runUses ?? []), ...rows].sort((a, b) => a.at - b.at);
  // Named among the tickets, its title kept when given; its repository is not cut again, only named.
  const tickets = facts.ticket ? withTicket(doc.tickets ?? [], { key: facts.ticket, title: keptTitle(facts.title), repo: facts.repo ?? null }) : doc.tickets;
  return written(doc, days, doc.ids, state, nowMs, doc.cutsSince, tickets, runUses);
}

/**
 * The document with what ran before `company`'s use was recorded: null to say nothing ran so.
 * Null when it says so already.
 */
export function withUnrecorded(doc: UsageRollup, company: UsageCompany, value: { runs: number; calls: number; before: string } | null): UsageRollup | null {
  const was = doc.unrecorded?.[company] ?? null;
  const none = value === null || (value.runs === 0 && value.calls === 0);
  if (none ? was === null : was !== null && was.runs === value.runs && was.calls === value.calls && was.before === value.before) return null;
  const unrecorded = { ...(doc.unrecorded ?? {}) };
  if (none) delete unrecorded[company];
  else unrecorded[company] = { ...value };
  const next: UsageRollup = { ...doc };
  if (Object.keys(unrecorded).length > 0) next.unrecorded = unrecorded;
  else delete next.unrecorded;
  return next;
}

/** One model in the window. */
export interface WindowModel {
  model: string | null;
  costUsd: number | null;
  costMissing: number;
  tokens: number;
  runs: number;
}

/** One company in the window: how it is paid is USAGE_COMPANIES'. */
export interface WindowCompany {
  company: UsageCompany;
  costUsd: number | null;
  costMissing: number;
  tokens: number;
  runs: number;
  /** The most tokens first. */
  models: WindowModel[];
}

/** GET /api/runners `used`: the last USAGE_WINDOW_DAYS days of what runs used. */
export interface UsageWindow {
  days: number;
  /** ISO 8601: when recording began, when that is within the window. Null when it began before. */
  since: string | null;
  /** Anthropic first. Empty when no run in the window recorded any. */
  companies: WindowCompany[];
}

/** The last `days` days of the document, up to today, by company and model. */
export function usageWindow(doc: UsageRollup | null, nowMs: number, days = USAGE_WINDOW_DAYS): UsageWindow {
  const from = dayOf(nowMs - (days - 1) * DAY_MS);
  const inWindow = (doc?.days ?? []).filter((one) => one.day >= from);
  // Recording began within the window, its first day too: that day is not whole.
  const since = doc !== null && dayOf(Date.parse(doc.since)) >= from ? doc.since : null;
  const companies: WindowCompany[] = [];
  for (const company of USAGE_COMPANY_ORDER) {
    const models = new Map<string, WindowModel>();
    let runs = 0;
    for (const day of inWindow) {
      runs += day.runs[company] ?? 0;
      for (const one of day.models) {
        if (one.company !== company) continue;
        const key = one.model ?? "";
        const was = models.get(key) ?? { model: one.model, costUsd: null, costMissing: 0, tokens: 0, runs: 0 };
        models.set(key, {
          model: one.model,
          costUsd: one.costUsd === null ? was.costUsd : (was.costUsd ?? 0) + one.costUsd,
          costMissing: was.costMissing + one.costMissing,
          tokens: was.tokens + tokenTotal(one.tokens),
          runs: was.runs + one.runs,
        });
      }
    }
    if (models.size === 0) continue;
    const list = [...models.values()].sort((a, b) => b.tokens - a.tokens);
    const known = list.filter((one) => one.costUsd !== null);
    companies.push({
      company,
      costUsd: known.length === 0 ? null : known.reduce((sum, one) => sum + one.costUsd!, 0),
      costMissing: list.reduce((sum, one) => sum + one.costMissing, 0),
      tokens: list.reduce((sum, one) => sum + one.tokens, 0),
      runs,
      models: list,
    });
  }
  return { days, since, companies };
}

/** The window read back from a page's answer, checked. Null when it is not one. */
export function readUsageWindow(value: unknown): UsageWindow | null {
  if (!isRecord(value) || !isCount(value.days) || !Array.isArray(value.companies)) return null;
  if (value.since !== null && typeof value.since !== "string") return null;
  const companies: WindowCompany[] = [];
  for (const one of value.companies) {
    if (!isRecord(one) || (one.company !== "anthropic" && one.company !== "openai") || !Array.isArray(one.models)) return null;
    if ((one.costUsd !== null && !isCount(one.costUsd)) || !isCount(one.costMissing) || !isCount(one.tokens) || !isCount(one.runs)) return null;
    const models: WindowModel[] = [];
    for (const model of one.models) {
      if (!isRecord(model) || (model.model !== null && typeof model.model !== "string")) return null;
      if ((model.costUsd !== null && !isCount(model.costUsd)) || !isCount(model.costMissing) || !isCount(model.tokens) || !isCount(model.runs)) return null;
      models.push({ model: model.model, costUsd: model.costUsd, costMissing: model.costMissing, tokens: model.tokens, runs: model.runs });
    }
    companies.push({ company: one.company, costUsd: one.costUsd, costMissing: one.costMissing, tokens: one.tokens, runs: one.runs, models });
  }
  return { days: value.days, since: value.since, companies };
}
