/**
 * Insights' daily lines (config/insights/days.json): what is not one ticket's and what no filter
 * cuts, one line per UTC day. Today: Home's four numbers as Home counted them that day, with what
 * the open pull requests were, and the most runs at once. Written by conditional writes over the
 * version read (apps/api/src/insights-days.ts). Only Put and Get: older days fall out as it is
 * written.
 *
 * Bounded: INSIGHTS_DAYS days, each a few hundred bytes: under 60 KB after a year.
 */

export const INSIGHTS_DAYS_KEY = "config/insights/days.json";
export const unreadableDaysKey = (atMs: number) => `config/insights/days-unreadable-${new Date(atMs).toISOString().replace(/[:.]/g, "-")}.json`;
/** Days kept: the page shows 90, and compares them with the 90 before. */
export const INSIGHTS_DAYS = 190;

const DAY_MS = 86_400_000;

/** Home's four numbers on a day, as Home counted them; one Home could not count is null. */
export interface HomeLine {
  openTickets: number | null;
  ready: number | null;
  openPulls: number | null;
  shippedWeek: number | null;
  /** Of the open pull requests: how many are drafts. Null: not known. */
  drafts: number | null;
  /** When the oldest open pull request was opened, ISO 8601. Null: none, or not known. */
  oldestOpenAt: string | null;
  /** ISO 8601: when Home counted them. */
  at: string;
}

export interface InsightsDay {
  /** YYYY-MM-DD, UTC. */
  day: string;
  home?: HomeLine;
  /** The most worker tasks going at once that day, as each start counted them (Runs at once's count). */
  busiest?: number;
}

export interface InsightsDays {
  v: 1;
  /** Oldest first. */
  days: InsightsDay[];
}

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : null);
const iso = (value: unknown): string | null => (typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? value : null);

function homeOf(value: unknown): HomeLine | undefined {
  if (!isRecord(value)) return undefined;
  const at = iso(value.at);
  if (at === null) return undefined;
  return {
    openTickets: count(value.openTickets),
    ready: count(value.ready),
    openPulls: count(value.openPulls),
    shippedWeek: count(value.shippedWeek),
    drafts: count(value.drafts),
    oldestOpenAt: iso(value.oldestOpenAt),
    at,
  };
}

/** The document as kept, checked. Null when it is not one: the caller keeps it aside and starts again. */
export function readInsightsDays(value: unknown): InsightsDays | null {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.days)) return null;
  const days: InsightsDay[] = [];
  for (const one of value.days) {
    if (!isRecord(one) || typeof one.day !== "string" || !DAY.test(one.day)) continue;
    const home = homeOf(one.home);
    const busiest = count(one.busiest);
    days.push({ day: one.day, ...(home ? { home } : {}), ...(busiest !== null && busiest > 0 ? { busiest } : {}) });
  }
  days.sort((a, b) => a.day.localeCompare(b.day));
  return { v: 1, days: days.slice(-INSIGHTS_DAYS) };
}

/** The document with one day changed, and the days past INSIGHTS_DAYS dropped. Null when the change changes nothing. */
function withDay(doc: InsightsDays | null, nowMs: number, change: (day: InsightsDay) => InsightsDay | null): InsightsDays | null {
  const day = dayOf(nowMs);
  const days = (doc?.days ?? []).slice();
  const at = days.findIndex((one) => one.day === day);
  const changed = change(at === -1 ? { day } : days[at]!);
  if (changed === null) return null;
  if (at === -1) days.push(changed);
  else days[at] = changed;
  const oldest = dayOf(nowMs - (INSIGHTS_DAYS - 1) * DAY_MS);
  return { v: 1, days: days.filter((one) => one.day >= oldest).sort((a, b) => a.day.localeCompare(b.day)) };
}

/** How many of Home's four numbers a line knows. */
export const homeKnown = (home: Omit<HomeLine, "at">): number =>
  [home.openTickets, home.ready, home.openPulls, home.shippedWeek].filter((one) => one !== null).length;

/**
 * Today's line with Home's numbers. The first whole count of the day stays: a count that knows
 * more of the four replaces one that knew fewer (Linear or GitHub did not answer), and nothing
 * else changes it. Null when there is nothing to change.
 */
export function withHomeLine(doc: InsightsDays | null, nowMs: number, home: Omit<HomeLine, "at">): InsightsDays | null {
  return withDay(doc, nowMs, (day) =>
    day.home && homeKnown(day.home) >= homeKnown(home) ? null : { ...day, home: { ...home, at: new Date(nowMs).toISOString() } },
  );
}

/** Today's line with a count of the runs going at once, when it is the most today. Null when it is not. */
export function withBusiest(doc: InsightsDays | null, nowMs: number, running: number): InsightsDays | null {
  if (!Number.isInteger(running) || running < 1) return null;
  return withDay(doc, nowMs, (day) => ((day.busiest ?? 0) >= running ? null : { ...day, busiest: running }));
}

/** Whether the document has all four of Home's numbers for the day of `nowMs`. */
export const hasHomeLine = (doc: InsightsDays | null, nowMs: number): boolean =>
  (doc?.days ?? []).some((one) => one.day === dayOf(nowMs) && one.home !== undefined && homeKnown(one.home) === 4);

/**
 * A pull request's merge, as Autopilot saw it (config/insights/pulls/<owner>/<name>/<number>.json):
 * who merged it and how. A press of Merge in Autopilot is kept here as the person presses (`how`
 * "autopilot"), or as they pressed before its conflicts were fixed ("after_fix"): GitHub names
 * them too since Autopilot merges in their name, and named the App's bot before that, or still
 * does on an install that keeps no one's GitHub permission. A merge Autopilot made by itself
 * (Settings, Runs' "Merge automatically") is "auto": nobody pressed, and `mergedBy` is the person
 * it went out in the name of (the run's), or the App's bot. A merge made on GitHub is kept as
 * GitHub says it ("github"). Written once: the first write stays.
 */
export interface PullMerge {
  v: 1;
  /** owner/name */
  repo: string;
  number: number;
  /** The ticket it is for, when Autopilot knows. */
  ticket: string | null;
  /** Epoch ms. */
  mergedAt: number;
  /** GitHub login. Null: GitHub did not say. */
  mergedBy: string | null;
  how: MergeHow;
  /** The commit the merge made on the base branch, when Autopilot merged it. Left out before it was kept. */
  sha?: string;
}

/** How a merge came about: a press in Autopilot, the merge after a fix of conflicts, Autopilot by itself, or on GitHub. */
export type MergeHow = "autopilot" | "after_fix" | "auto" | "github";
export const MERGE_HOWS: readonly MergeHow[] = ["autopilot", "after_fix", "auto", "github"];

const OWNER = /^[\w.-]{1,100}$/;
const LOGIN = /^[\w.@-]{1,100}$/;
const TICKET = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;

/** Where a pull request's merge is kept. Null for a name that is not one. */
export function pullMergeKey(owner: string, name: string, number: number): string | null {
  if (!OWNER.test(owner) || !OWNER.test(name) || owner.startsWith(".") || name.startsWith(".")) return null;
  if (!Number.isInteger(number) || number < 1 || number > 999_999_999) return null;
  return `config/insights/pulls/${owner.toLowerCase()}/${name.toLowerCase()}/${number}.json`;
}

export function readPullMerge(value: unknown): PullMerge | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.repo !== "string") return null;
  const [owner, name, extra] = value.repo.split("/");
  if (!owner || !name || extra !== undefined || !OWNER.test(owner) || !OWNER.test(name)) return null;
  const number = value.number;
  const mergedAt = value.mergedAt;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) return null;
  if (typeof mergedAt !== "number" || !Number.isFinite(mergedAt) || mergedAt <= 0) return null;
  if (!MERGE_HOWS.includes(value.how as MergeHow)) return null;
  return {
    v: 1,
    repo: value.repo,
    number,
    ticket: typeof value.ticket === "string" && TICKET.test(value.ticket) ? value.ticket : null,
    mergedAt,
    mergedBy: typeof value.mergedBy === "string" && LOGIN.test(value.mergedBy) ? value.mergedBy : null,
    how: value.how as MergeHow,
    ...(typeof value.sha === "string" && /^[0-9a-f]{40}$/.test(value.sha) ? { sha: value.sha } : {}),
  };
}
