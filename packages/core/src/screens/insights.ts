/**
 * Insights (GET /api/insights): where a ticket's time goes, what Autopilot ships, how good it is
 * and what it costs, for one person and for a team. One answer for the whole page, added up on
 * the server once; the period and the filters cut all of it.
 *
 * What is not recorded is said so, never guessed: records of who sent a ticket and who merged it
 * began on 2026-12-13 (a merge made with the Merge button before then never kept the person), and
 * runs from before steps were recorded have a plain bar. Cost is Claude Code's, at API prices,
 * kept apart by how it was paid (as the Usage page says it); Codex's is the Usage page's alone.
 * Nobody is ranked and there is no cost by person.
 *
 * Browser-safe: types and a reader only.
 */

/** The period the page covers, in days. */
export type InsightsPeriod = 7 | 30 | 90;
export const INSIGHTS_PERIODS: readonly InsightsPeriod[] = [7, 30, 90];
export const isInsightsPeriod = (n: number): n is InsightsPeriod => (INSIGHTS_PERIODS as readonly number[]).includes(n);

/** What the page asks for: the period, and the filters. Each left out is everything. */
export interface InsightsQuery {
  period: InsightsPeriod;
  /**
   * Only one person's tickets, by the one rule (core's whose.ts: the person linked to the ticket's
   * Linear assignee, else who sent it): the signed-in person's, or, for an admin who picked one,
   * that person's (Team, step 4). A member's page is always their own.
   */
  mine?: boolean;
  /** Whose the page shows, as the person dropdown says (`?view=`): "everyone" or a GitHub id. Left out: Me. */
  view?: string;
  /** owner/name */
  repo?: string;
  /** A model's id, as `modelNames` lists it. */
  model?: string;
}

/** GET /api/insights?period=30&view=everyone&repo=owner%2Fname&model=… */
export function insightsPath(query: InsightsQuery): string {
  const params = new URLSearchParams({ period: String(query.period) });
  if (query.mine) params.set("mine", "1");
  if (query.view) params.set("view", query.view);
  if (query.repo) params.set("repo", query.repo);
  if (query.model) params.set("model", query.model);
  return `/api/insights?${params.toString()}`;
}

/**
 * What happened in one stretch of a ticket's time, from Send to merged: every hour has one.
 * "working" is Autopilot working in a run from before steps were recorded (its plain bar), never
 * in a ticket with steps. "waiting" is, in a plain bar, waiting on anything; in a ticket with
 * steps, no run was going and it was nobody's turn (held behind a ticket that blocks it, or
 * waiting for a place among the runs at once).
 */
export type BallKind = "claude" | "codex" | "checks" | "person" | "limit" | "working" | "waiting";
export const BALL_KINDS: readonly BallKind[] = ["claude", "codex", "checks", "person", "limit", "working", "waiting"];

/** What a person was waited on for: "again" is a run that stopped, failed or was lost, waiting to be sent again. */
export type PersonTurn = "plan" | "question" | "merge" | "again";

export interface BallStretch {
  kind: BallKind;
  /** Hours from Send. */
  from: number;
  hours: number;
  /** Whose turn it was, for a "person" stretch. Null: not recorded (or anyone's, for a merge nobody was asked for). */
  who?: string | null;
  turn?: PersonTurn;
}

export interface BallTicket {
  key: string;
  title: string;
  /** owner/name: the repository of the ticket's first coding run. */
  repo: string;
  /** Who pressed Send. Null: not recorded. */
  sender: string | null;
  /** ISO 8601: the Send, when a person pressed it; otherwise the start of its first run. */
  sentAt: string;
  /** Null: not merged yet, and its last stretch runs to now. `by` null: merged, by someone not recorded. */
  /** `auto`: Autopilot merged it by itself (Settings, Runs), and `by` is null: nobody pressed Merge. */
  merged: { at: string; by: string | null; auto?: true } | null;
  /** The model of its first coding run. */
  model: string;
  /**
   * Over without a merge (taken off Autopilot, or closed or cancelled in Linear): its bar ends
   * there, not now. Null: not dropped. An answer from before it was kept may leave it out.
   */
  dropped?: { at: string } | null;
  /** False for a ticket from before steps were recorded: its stretches are "working" and "waiting" only. */
  steps: boolean;
  stretches: BallStretch[];
}

/** The totals over the bars, in hours: the sums of the bars' stretches, so they add up on screen. */
export interface BallTotals {
  hours: Record<BallKind, number>;
  /** The "person" hours by whose turn they were, most first; `who` null: not recorded. Adds up to `hours.person`. */
  byPerson: { who: string | null; hours: number }[];
}

/**
 * Claude Code's cost at API prices, kept apart by how it was paid: on a subscription it is what
 * the work was worth and nothing was charged; paid by the token it is what was charged, an
 * estimate. The two are never added. Codex's cost is not here (the Usage page has it).
 * A run's cost counts on the day it handed in its result, as the Usage page counts it, so the
 * two pages agree for the same days. There is no money by person: with `mine` asked, every cost
 * in the answer is null.
 */
export interface InsightsCost {
  /** Runs on a subscription. Null: none of them said what it cost. */
  subscription: number | null;
  /** Runs paid by the token. Null: none of them said what it cost. */
  tokens: number | null;
  /** Sessions that did not say what they cost: the figures are then "at least". */
  missing: number;
}

export interface Headline {
  /** Tickets merged in the period, and in the period before it. */
  shipped: number;
  shippedBefore: number;
  /** Median hours from Send to merged, for those shipped. Null with none shipped. */
  medianHours: number | null;
  medianHoursBefore: number | null;
  /** Of those shipped: no question asked and no plan sent back. */
  handsOff: number;
  /** Of those Codex reviewed: approved the first time. */
  firstTime: number;
  reviewed: number;
  /** Null when `mine` was asked: no money by person. */
  cost: InsightsCost | null;
}

export type FlowStage = "open" | "ready" | "sent" | "approved" | "pull" | "merged";

export interface FlowStep {
  stage: FlowStage;
  /** "Open", "Ready", "Sent", "Plan approved", "Pull request open", "Merged". */
  label: string;
  /** How many are in it now; for Merged, how many merged in the period. For Open and Ready, `board`'s count, or 0 when not counted. */
  now: number;
  /** Median hours a ticket spent in it, in the period. Null where it is not counted. */
  medianHours: number | null;
  /** Open and Ready only: Home's count of the team's board, which nothing on this page cuts. Left out by a server from before. */
  board?: FlowBoard;
}

/**
 * Open and Ready are not counted from the tickets: they are Home's numbers, the team's whole
 * board, from the newest daily line that counted them. No filter and no person's page cuts them.
 */
export interface FlowBoard {
  /** Null: not counted (no line has it yet, or Home could not count it). */
  count: number | null;
  /** The UTC day (YYYY-MM-DD) of the line it came from. Null with no count. */
  day: string | null;
  /** The page is cut (one person's page, or a repository or model filter) and this is the whole team's. */
  cut: boolean;
}

export interface Stuck {
  key: string;
  title: string;
  stage: FlowStage;
  days: number;
  /** Whose turn it is now. Null: Autopilot's or nobody's. */
  who: string | null;
  /** "Waiting for the plan's approval", "Draft pull request". */
  why: string;
}

export interface QualityWeek {
  /** ISO day the week starts: its Monday. */
  week: string;
  /**
   * ISO days, inclusive: the days it really covers, cut to the period and to today. The first
   * and the last are often part weeks. Left out by a server from before.
   */
  from?: string;
  to?: string;
  reviewed: number;
  firstTime: number;
}

/**
 * Why a run stopped: a question, the usage limit, tests, failing checks, a conflict, stopped
 * by a person, or another reason (an error in the worker, a start that failed, a lost
 * worker). The rows add up to every stopped run in the period.
 */
export type StopReason = "question" | "limit" | "tests" | "checks" | "conflict" | "person" | "other";

export interface StopRow {
  reason: StopReason;
  label: string;
  count: number;
  tickets: string[];
}

export interface Quality {
  weeks: QualityWeek[];
  /** How many tickets had 0, 1, 2, and 3 or more rounds of fixes after Codex's first review. */
  rounds: [number, number, number, number];
  testsCaught: number;
  checksFixed: number;
  checksFailed: number;
  stops: StopRow[];
}

/** One model at one effort, side by side with the others. */
export interface ModelRow {
  model: string;
  effort: string;
  runs: number;
  shipped: number;
  /** Null when `mine` was asked. */
  cost: InsightsCost | null;
  firstTime: number;
  reviewed: number;
  /** Median hours of Claude's own work per shipped ticket. Null with none shipped. */
  workHours: number | null;
}

export interface RepoCost {
  /** owner/name */
  repo: string;
  shipped: number;
  /** Null when `mine` was asked. */
  cost: InsightsCost | null;
}

/** The signed-in person's own row. */
export interface PersonRow {
  login: string;
  sent: number;
  /** Plans they approved. */
  approved: number;
  merged: number;
  /** Median hours a ticket waited when it was their turn. Null: never their turn. */
  waitHours: number | null;
  /** Tickets waiting on them now, by key. */
  waitingNow: string[];
}

/**
 * One person in the admins' people table (Team, step 4): the tickets they sent that were merged
 * in the period, the runs of the tickets they sent, the median from Send to merged, and Claude
 * Code's cost of those runs, worded as Usage words it. Nobody is ranked: by login.
 */
export interface PeopleRow {
  /** Empty for the tickets that are nobody's (`nobody`). */
  login: string;
  name: string | null;
  /** GitHub's number for them: their row opens their own page. Left out by a server from before, and on `nobody`. */
  id?: number;
  /** The last row: tickets that are nobody's (unassigned, and nobody sent them), so the rows add up to Everyone. */
  nobody?: true;
  shipped: number;
  runs: number;
  medianHours: number | null;
  cost: InsightsCost | null;
}

/** Whose the page shows, as the server cut it (Team, step 4). Left out by a server from before. */
export interface InsightsShown {
  view: "mine" | "everyone" | "person";
  /** An admin picks; a member has no choice. */
  canSwitch: boolean;
  /** The person shown, with "mine" or "person". */
  login: string | null;
  /** An admin picked someone who is not in the team: nothing is shown in their place. */
  notInTeam?: true;
  /**
   * On a person's page: they are the only person in the team, so the page reads as one person's
   * (People in one line). Left out: one of a team, or not known. A person's page says nothing of
   * anyone else's tickets, so it cannot tell this from `senders`.
   */
  alone?: true;
}

export interface InsightsData {
  /** ISO 8601 */
  generatedAt: string;
  /** Whose the page shows. Left out by a server from before. */
  shown?: InsightsShown;
  /** An admin's table of everyone, on Everyone. Left out for a member, and on one person's page. */
  people?: PeopleRow[];
  period: InsightsPeriod;
  /** ISO days, inclusive. */
  from: string;
  to: string;
  /** When the first ticket was sent to Autopilot, under these filters. Null: never. */
  firstSendAt: string | null;
  /**
   * How many people have tickets, by the one rule (whose.ts): on Everyone, with more than one, the
   * page reads as a team's. On a person's page, theirs alone: 1, or 0 with none.
   */
  senders: number;
  /** For the filters: the repositories and models with a run in the period; on a person's page, of their own tickets. */
  repos: string[];
  modelNames: string[];
  headline: Headline;
  tickets: BallTicket[];
  totals: BallTotals;
  flow: FlowStep[];
  stuck: Stuck[];
  quality: Quality;
  models: ModelRow[];
  repoCost: RepoCost[];
  /**
   * Waits on the plan's usage limit: their hours, and the hour of the day (UTC) with most. The
   * most runs at once is kept live from 2026-12-13, not for days filled from the past: null, not known.
   * It counts everyone's work: null on a person's page.
   */
  limit: { hours: number; peakHourUtc: number | null; busiest: number | null };
  /** The signed-in person's own row. Null: they have sent, approved and merged nothing. */
  you: PersonRow | null;
  /** Merges made by someone other than the sender, of the merges where both are recorded. */
  mergedByOther: { other: number; of: number };
  /**
   * Plans Autopilot approved by itself in the period, by Settings, Runs' "Approve plans
   * automatically", of the tickets the page shows: their own count, never a person's. Left out
   * by a server from before the switch.
   */
  autoApproved?: number;
  /**
   * Tickets Autopilot merged by itself in the period, by Settings, Runs' "Merge automatically", of
   * the tickets the page shows: their own count, never a person's merge. Left out by a server from
   * before the switch.
   */
  autoMerged?: number;
}

/** Checks an answer from the API: enough of its shape for the page to draw it. Null when it is not one. */
export function readInsights(value: unknown): InsightsData | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Partial<InsightsData>;
  if (typeof v.period !== "number" || !isInsightsPeriod(v.period) || typeof v.from !== "string" || typeof v.to !== "string") return null;
  if (!v.headline || !Array.isArray(v.tickets) || !v.totals || !Array.isArray(v.totals.byPerson)) return null;
  if (!Array.isArray(v.flow) || !Array.isArray(v.stuck) || !v.quality || !Array.isArray(v.models) || !Array.isArray(v.repoCost)) return null;
  if (!v.limit || !v.mergedByOther || !Array.isArray(v.repos) || !Array.isArray(v.modelNames) || typeof v.senders !== "number") return null;
  return v as InsightsData;
}
