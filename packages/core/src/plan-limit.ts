/**
 * The Claude plan's limit as runs read it (docs/how-it-works.md, "What runs used").
 *
 * Each answer from the model can bring Claude Code's `rate_limit_event` in its stream-json
 * output. On 2.1.346 (seen 2026-12-13) its `rate_limit_info.unifiedWindows` has one entry per
 * window the plan reports (`five_hour`, `seven_day`, `seven_day_opus`, …), each with the share
 * used (`utilization`, 0 to 1, above 1 past the cap), its reset (epoch seconds) and its status.
 * Claude Code calls that part internal, so it is read tolerantly: any field may be missing. When
 * it is absent (an older Claude Code), the top-level fields still give the window that limits
 * now: its name, reset and status, and its share only when `utilization` is there.
 *
 * Claude Code sends the event only when a window's rounded share, reset, status or threshold
 * moves, and never for a sign-in that is not a subscription. So a reading is "as of the last
 * run": between runs nothing asks the plan.
 *
 * A reading is the owner's private figure: nothing real goes into a test, the sample or a picture.
 * Only windows a reading has are ever drawn.
 *
 * Browser-safe: Runners and the Send sheet read the words from here.
 */

import { USAGE_STEPS, paidOf, type UsageStep } from "./usage";

/** How a run's Claude Code signed in: on a plan (a subscription), or paid by the token. */
export type RunBilling = "subscription" | "tokens";

/** How Claude Code signs in now, as USAGE_COMPANIES says: a run writes it as it starts, so old figures keep their meaning. */
export const claudeBilling = (): RunBilling => (paidOf("anthropic") === "subscription" ? "subscription" : "tokens");

/** One window of the plan, as one reading gave it. */
export interface LimitWindow {
  /** Claude Code's name for it: five_hour, seven_day, seven_day_opus… */
  name: string;
  /** The share used, 0 to 1, above 1 past the cap. Null when the reading did not give it. */
  share: number | null;
  /** When it resets, epoch ms. Null when not given. */
  resetsAt: number | null;
  /** allowed, allowed_warning or rejected. Null when not given. */
  status: string | null;
}

/** The plan's state at one moment of a session. */
export interface LimitReading {
  /** When the worker read it, epoch ms. */
  at: number;
  /** Whether requests are refused now: the top-level status ("rejected" refuses). */
  status: string;
  /** The window that limits now, when the reading named it. */
  limiting: string | null;
  /** Every window the reading had, in LIMIT_WINDOW_ORDER. Empty when it had none. */
  windows: LimitWindow[];
}

/** Readings one session keeps: its first, and the latest ones after it. */
export const LIMIT_READINGS_PER_SESSION = 6;
/** Windows one reading keeps: the plan reports a handful. */
const MAX_WINDOWS = 8;
/** A share above this is not one: past the cap is a little over 1. */
const MAX_SHARE = 100;
/** From this share of a window, the Send sheet says so. */
export const NEARLY_USED = 0.9;

const NAME = /^[a-z0-9_]{1,40}$/;
const STATUS = /^[a-z_]{1,30}$/;

/** The windows in the order the pages list them: the shortest first. Others after, as they came. */
export const LIMIT_WINDOW_ORDER: readonly string[] = [
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "seven_day_overage_included",
];

const WINDOW_NAMES: Readonly<Record<string, string>> = {
  five_hour: "Five-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly, Opus",
  seven_day_sonnet: "Weekly, Sonnet",
  seven_day_overage_included: "Weekly, with extra usage",
};

/** A window as people name it: "Five-hour", "Weekly". One this does not know, in plain words. */
export function limitWindowName(name: string): string {
  const known = Object.hasOwn(WINDOW_NAMES, name) ? WINDOW_NAMES[name] : undefined;
  if (known !== undefined) return known;
  const words = name.replace(/_/g, " ").trim();
  return words === "" ? "Plan" : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

const WINDOW_PHRASES: Readonly<Record<string, string>> = {
  five_hour: "five-hour",
  seven_day: "weekly",
  seven_day_opus: "weekly Opus",
  seven_day_sonnet: "weekly Sonnet",
  seven_day_overage_included: "weekly (with extra usage)",
};

/** A window inside a sentence: "The plan's weekly limit". */
export function limitWindowPhrase(name: string): string {
  const known = Object.hasOwn(WINDOW_PHRASES, name) ? WINDOW_PHRASES[name] : undefined;
  return known ?? limitWindowName(name).toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const shareOf = (value: unknown): number | null => (isNumber(value) && value >= 0 && value <= MAX_SHARE ? value : null);
const statusOf = (value: unknown): string | null => (typeof value === "string" && STATUS.test(value) ? value : null);
/** Claude Code gives epoch seconds. */
const resetOf = (value: unknown): number | null => (isNumber(value) && value > 0 && value < 1e11 ? Math.round(value * 1000) : null);

const order = (a: LimitWindow, b: LimitWindow): number => {
  const rank = (name: string) => {
    const at = LIMIT_WINDOW_ORDER.indexOf(name);
    return at === -1 ? LIMIT_WINDOW_ORDER.length : at;
  };
  return rank(a.name) - rank(b.name);
};

/**
 * The reading in one of Claude Code's messages, as read at `nowMs`. Null for any other message,
 * or one that says nothing of the plan.
 */
export function limitReadingOf(message: unknown, nowMs: number): LimitReading | null {
  if (!isRecord(message) || message.type !== "rate_limit_event" || !isRecord(message.rate_limit_info)) return null;
  const info = message.rate_limit_info;
  const status = statusOf(info.status);
  if (status === null) return null;
  const limiting = typeof info.rateLimitType === "string" && NAME.test(info.rateLimitType) ? info.rateLimitType : null;
  const windows: LimitWindow[] = [];
  if (isRecord(info.unifiedWindows)) {
    for (const [name, window] of Object.entries(info.unifiedWindows)) {
      if (windows.length >= MAX_WINDOWS) break;
      if (!NAME.test(name) || !isRecord(window)) continue;
      windows.push({ name, share: shareOf(window.utilization), resetsAt: resetOf(window.resetsAt), status: statusOf(window.status) });
    }
  }
  // An older Claude Code: the window that limits now is all there is.
  if (windows.length === 0 && limiting !== null) {
    windows.push({ name: limiting, share: shareOf(info.utilization), resetsAt: resetOf(info.resetsAt), status });
  }
  return { at: nowMs, status, limiting, windows: windows.sort(order) };
}

/**
 * A session's readings as they come: its first, and the latest after it, at most
 * LIMIT_READINGS_PER_SESSION in all.
 */
export function keepReading(kept: readonly LimitReading[], reading: LimitReading, max = LIMIT_READINGS_PER_SESSION): LimitReading[] {
  const next = [...kept, reading];
  return next.length <= max ? next : [next[0]!, ...next.slice(next.length - (max - 1))];
}

function readWindow(value: unknown): LimitWindow | null {
  if (!isRecord(value) || typeof value.name !== "string" || !NAME.test(value.name)) return null;
  const share = value.share === null ? null : shareOf(value.share);
  if (value.share !== null && share === null) return null;
  const resetsAt = value.resetsAt === null ? null : isNumber(value.resetsAt) && value.resetsAt > 0 ? Math.round(value.resetsAt) : undefined;
  if (resetsAt === undefined) return null;
  const status = value.status === null ? null : statusOf(value.status);
  if (value.status !== null && status === null) return null;
  return { name: value.name, share, resetsAt, status };
}

/** A reading as a worker sent it or a document kept it, checked. Null when it is not one. */
export function readLimitReading(value: unknown): LimitReading | null {
  if (!isRecord(value) || !isNumber(value.at) || value.at <= 0) return null;
  const status = statusOf(value.status);
  if (status === null) return null;
  const limiting = value.limiting === null || value.limiting === undefined ? null : typeof value.limiting === "string" && NAME.test(value.limiting) ? value.limiting : undefined;
  if (limiting === undefined || !Array.isArray(value.windows)) return null;
  const windows = value.windows
    .slice(0, MAX_WINDOWS)
    .map(readWindow)
    .filter((one): one is LimitWindow => one !== null);
  return { at: Math.round(value.at), status, limiting, windows };
}

/** A session's readings, checked: at most `max`, a session's LIMIT_READINGS_PER_SESSION by default. Undefined when it is not a list. */
export function readLimitReadings(value: unknown, max = LIMIT_READINGS_PER_SESSION): LimitReading[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .slice(0, max)
    .map(readLimitReading)
    .filter((one): one is LimitReading => one !== null);
}

// What the pages show.

/** A window as a page shows it: whether its reset has passed since the reading. */
export interface ShownWindow extends LimitWindow {
  label: string;
  /** Its reset has passed since: its share is no longer true, and is not shown. */
  resetSince: boolean;
}

/** The windows of a reading, each named, as of `nowMs`. */
export function shownWindows(reading: LimitReading, nowMs: number): ShownWindow[] {
  return reading.windows.map((one) => ({
    ...one,
    label: limitWindowName(one.name),
    resetSince: one.resetsAt !== null && one.resetsAt <= nowMs,
  }));
}

/** "65%", "under 1%". */
export function shareWords(share: number): string {
  if (share > 0 && share < 0.005) return "under 1%";
  return `${Math.round(share * 100)}%`;
}

// The plan's status: where the newest reading came from, and the fresh read.

/** Where a reading came from: a run or task as it worked, the read-the-plan task, or the fill of the past. */
export type ReadingFromKind = "run" | "read" | "fill";

export interface ReadingFrom {
  kind: ReadingFromKind;
  /** The ticket of the run that read it, when it had one. */
  ticket: string | null;
}

/**
 * The read-the-plan task: "idle" (none under way, the last one did not fail after the newest
 * reading), "reading" (one under way since `at`), "failed" (the last one, ended at `at`, brought no
 * reading: `failed` says why in one plain line).
 */
export interface FreshRead {
  state: "idle" | "reading" | "failed";
  at: number | null;
  failed: string | null;
}

export const NO_FRESH_READ: Readonly<FreshRead> = { state: "idle", at: null, failed: null };

/** A reading younger than this is fresh: the page asks for no read, and the control function starts none. */
export const FRESH_READING_MS = 15 * 60_000;

const TICKET = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;
const LINE_MAX = 300;

export function readReadingFrom(value: unknown): ReadingFrom | null {
  if (!isRecord(value) || (value.kind !== "run" && value.kind !== "read" && value.kind !== "fill")) return null;
  const ticket = typeof value.ticket === "string" && TICKET.test(value.ticket) ? value.ticket : null;
  return { kind: value.kind, ticket };
}

export function readFreshRead(value: unknown): FreshRead {
  if (!isRecord(value) || (value.state !== "idle" && value.state !== "reading" && value.state !== "failed")) return { ...NO_FRESH_READ };
  const at = isNumber(value.at) && value.at > 0 ? Math.round(value.at) : null;
  const failed = value.state === "failed" && typeof value.failed === "string" && value.failed.trim() !== "" ? value.failed.trim().slice(0, LINE_MAX) : null;
  if (value.state === "failed") return { state: "failed", at, failed: failed ?? "The plan could not be read." };
  return { state: value.state, at, failed: null };
}

/** GET /api/usage/limit: the plan's limit as the latest run read it. */
export interface PlanLimitView {
  /**
   * How Claude Code signs in, as seen in use (or as saved, before any is seen; usage-view.ts's
   * AgentSignIn says which and when): "tokens" for an API key, "subscription" for a plan or when
   * not known. "tokens": there is no plan window, and nothing is shown.
   */
  billing: RunBilling;
  /** The newest reading, whoever took it. Null when none was taken yet, or it could not be read. */
  reading: LimitReading | null;
  /** Where the newest reading came from. Null with no reading, or one kept before this was. */
  from: ReadingFrom | null;
  /** The read-the-plan task: under way, or its failure after the newest reading. */
  fresh: FreshRead;
  /** Whether the kept readings could be read: false says so rather than "not read yet". */
  read: boolean;
}

/**
 * The answer read back on a page, checked. Null when it is not one. One from an older control
 * function (during a deploy) has no `from` and no `fresh`: not known, and no read under way.
 */
export function readPlanLimitView(value: unknown): PlanLimitView | null {
  if (!isRecord(value) || (value.billing !== "subscription" && value.billing !== "tokens") || typeof value.read !== "boolean") return null;
  const reading = value.reading === null ? null : readLimitReading(value.reading);
  if (value.reading !== null && reading === null) return null;
  const from = reading === null ? null : readReadingFrom(value.from);
  return { billing: value.billing, reading, from, fresh: readFreshRead(value.fresh), read: value.read };
}

/**
 * The window nearest its end, when one is at least NEARLY_USED used and has not reset since. Null
 * otherwise: the Send sheet says nothing then.
 */
export function nearlyUsed(reading: LimitReading | null, nowMs: number): ShownWindow | null {
  if (reading === null) return null;
  const near = shownWindows(reading, nowMs)
    .filter((one) => !one.resetSince && one.share !== null && one.share >= NEARLY_USED)
    .sort((a, b) => b.share! - a.share!);
  return near[0] ?? null;
}

// The kept readings (apps/api/src/plan-limit.ts).

/**
 * One document in the bucket's config/ folder: the latest reading, for the meters, and the
 * readings runs handed in, oldest first, each with its run. Changed only by conditional writes
 * over the version read, as each run hands in its result. Bounded: the last LIMIT_KEPT_READINGS
 * readings (each a few hundred bytes, so well under 400 KB) and the ids of the last
 * LIMIT_KEPT_RUNS runs added, so that a run handed in twice is added once. Nothing is deleted
 * from the bucket: older readings fall out of the document as it is written.
 */
export const PLAN_LIMIT_KEY = "config/insights/limit.json";
export const LIMIT_KEPT_READINGS = 600;
export const LIMIT_KEPT_RUNS = 2_000;

export interface KeptReading extends LimitReading {
  runId: string;
  /** Where it came from (usage-view.ts's ReadingFrom). Left out on a reading kept before this was: a run's. */
  from?: ReadingFromKind;
  /** The ticket of the run that read it. Left out: none, or not kept. */
  ticket?: string;
}

export interface PlanLimitDoc {
  v: 1;
  /** The reading taken last, whichever run handed it in. */
  latest: KeptReading | null;
  /** Oldest first. */
  readings: KeptReading[];
  /** The runs added, oldest first. */
  ids: string[];
}

const RUN_ID = /^[\w-]{1,64}$/;

function readKept(value: unknown): KeptReading | null {
  if (!isRecord(value) || typeof value.runId !== "string" || !RUN_ID.test(value.runId)) return null;
  const reading = readLimitReading(value);
  if (reading === null) return null;
  const from = value.from === "run" || value.from === "read" || value.from === "fill" ? value.from : undefined;
  const ticket = typeof value.ticket === "string" && TICKET.test(value.ticket) ? value.ticket : undefined;
  return { runId: value.runId, ...reading, ...(from ? { from } : {}), ...(ticket ? { ticket } : {}) };
}

/** Where the kept reading came from, for the page. Null with none. */
export const keptFrom = (kept: KeptReading | null): ReadingFrom | null =>
  kept === null ? null : { kind: kept.from ?? "run", ticket: kept.ticket ?? null };

/** The document as kept, checked. Null when it is not one: it is copied aside, then started again (apps/api's addKept). */
export function readPlanLimitDoc(value: unknown): PlanLimitDoc | null {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.readings) || !Array.isArray(value.ids)) return null;
  const latest = value.latest === null ? null : readKept(value.latest);
  return {
    v: 1,
    latest,
    readings: value.readings.map(readKept).filter((one): one is KeptReading => one !== null).slice(-LIMIT_KEPT_READINGS),
    ids: value.ids.filter((id): id is string => typeof id === "string" && RUN_ID.test(id)).slice(-LIMIT_KEPT_RUNS),
  };
}

/** How readings are added: where they came from, the run's ticket, and whether they come with its result. */
export interface ReadingsAdded {
  from: ReadingFromKind;
  ticket?: string | null;
  /**
   * With the run's result (or the fill's once-only read of its stream): the run is then noted as
   * added, and a second hand-in of it changes nothing. A live reading sent while the run works is
   * not: its result still adds the rest.
   */
  handIn: boolean;
}

/**
 * The document with a run's readings added, in time order, the oldest let go. A reading the run
 * sent before (the same run, the same time) is not added twice, so a reading sent live and again
 * with the result is kept once. The latest moves only to a reading taken later than it: a run
 * that hands in late never puts an older reading on the meters. Null when there is nothing to
 * change: the run was handed in before, or brought nothing new.
 */
export function addReadings(doc: PlanLimitDoc | null, runId: string, readings: readonly LimitReading[], how: ReadingsAdded = { from: "run", handIn: true }): PlanLimitDoc | null {
  if (!RUN_ID.test(runId) || doc?.ids.includes(runId)) return null;
  const had = new Set((doc?.readings ?? []).filter((one) => one.runId === runId).map((one) => one.at));
  if (doc?.latest?.runId === runId) had.add(doc.latest.at);
  const ticket = how.ticket !== null && how.ticket !== undefined && TICKET.test(how.ticket) ? how.ticket : undefined;
  const added: KeptReading[] = readings.filter((one) => !had.has(one.at)).map((one) => ({ runId, ...one, from: how.from, ...(ticket ? { ticket } : {}) }));
  const ids = how.handIn ? [...(doc?.ids ?? []), runId].slice(-LIMIT_KEPT_RUNS) : [...(doc?.ids ?? [])];
  if (added.length === 0) return how.handIn && doc !== null && had.size > 0 ? { ...doc, ids } : null;
  const all = [...(doc?.readings ?? []), ...added].sort((a, b) => a.at - b.at).slice(-LIMIT_KEPT_READINGS);
  const newest = added.reduce((a, b) => (b.at >= a.at ? b : a));
  const latest = doc?.latest && doc.latest.at > newest.at ? doc.latest : newest;
  return { v: 1, latest, readings: all, ids };
}

// The waits on the limit (part of a run's record).

/** One wait of a run on the plan's limit: a step of its own, from start to end, and the window that refused the run. */
export interface LimitWait {
  /** The step of the run that waited. */
  step: UsageStep;
  /** Epoch ms. */
  from: number;
  /** Epoch ms. Null when the run ended while it waited. */
  to: number | null;
  /** The window that refused the run, when the plan named it. */
  window: string | null;
}

/** The most waits one run records: a run waits a few times at most. */
export const LIMIT_WAITS_PER_RUN = 50;

/** A run's waits as a worker sent them, checked: at most LIMIT_WAITS_PER_RUN. Undefined when it is not a list. */
export function readLimitWaits(value: unknown): LimitWait[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const waits: LimitWait[] = [];
  for (const one of value.slice(0, LIMIT_WAITS_PER_RUN)) {
    if (!isRecord(one) || !(USAGE_STEPS as readonly unknown[]).includes(one.step) || !isNumber(one.from) || one.from <= 0) continue;
    if (one.to !== null && !(isNumber(one.to) && one.to >= one.from)) continue;
    if (one.window !== null && !(typeof one.window === "string" && NAME.test(one.window))) continue;
    waits.push({ step: one.step as UsageStep, from: Math.round(one.from), to: one.to === null ? null : Math.round(one.to), window: one.window });
  }
  return waits;
}
