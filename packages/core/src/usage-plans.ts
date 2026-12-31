import type { ClaudePlan } from "./claude-plan";
import { PLAN_LIMIT_KEY, shownWindows, type LimitReading } from "./plan-limit";
import { USAGE_COMPANY_ORDER, addTokens, type UsageCompany } from "./usage";
import { USAGE_ROLLUP_KEY, type RollupCut, type RollupDay, type RollupModel, type RollupRun, type RollupTicket, type RollupWaits, type UsageRollup } from "./usage-rollup";
import type { UsagePage } from "./usage-page";
import type { SignInKind } from "./usage-view";
import type { TicketsView } from "./screens/team";

/**
 * Usage per Claude plan (Team, step 4; docs/how-it-works.md, "What runs used"). A Claude plan is
 * one person's, so each plan keeps its own: the readings of its windows (session and weekly), the
 * weekly ledger and its renewals, the fresh read, and what its runs used and cost. A run's use and
 * readings go to the plan it used (its ClaudePlan, handed in with its result).
 *
 * Each plan has its own three documents in the bucket. The shared token's (Settings, Connectors)
 * are the ones kept before teams, at the same keys: everything kept until now is the shared
 * plan's, read and written as before, nothing moved and nothing counted twice. Its weekly ledger
 * keeps its one-time rebuild (LEDGER_VERSION) from its own kept readings. A person's own plan's
 * live under `config/usage/plans/<GitHub id>/`, begun at this version: they are never rebuilt.
 *
 * The team's totals (an admin's Everyone, Runners' last 30 days, Insights' costs) are every
 * plan's sums added together (mergeRollups). Codex is one team key: its use is kept with the run
 * that used it, on that run's plan, so the team's is the sum and a person's own is their plan's.
 *
 * Browser-safe: the Usage page reads the rows' shape from here.
 */

/** Whose plan: the shared token's, or one person's own, by GitHub's number for them. */
export type PlanId = "shared" | number;

export const planIdOf = (plan: ClaudePlan | null | undefined): PlanId => (plan?.whose === "person" ? plan.person : "shared");

/** Where a person's plan's documents are kept. */
export const PLANS_PREFIX = "config/usage/plans/";
const isPerson = (plan: PlanId): plan is number => typeof plan === "number" && Number.isSafeInteger(plan) && plan > 0;

/** The plan's daily sums and weekly ledger. The shared plan's are the roll-up kept before teams. */
export const planRollupKey = (plan: PlanId): string => (isPerson(plan) ? `${PLANS_PREFIX}${plan}/rollup.json` : USAGE_ROLLUP_KEY);
/** The plan's kept readings. The shared plan's are the ones kept before teams. */
export const planLimitKey = (plan: PlanId): string => (isPerson(plan) ? `${PLANS_PREFIX}${plan}/limit.json` : PLAN_LIMIT_KEY);
/** Where the plan's kept readings that did not read are copied, beside them, before they are started again. */
export const planLimitUnreadableKey = (plan: PlanId, atMs: number): string =>
  planLimitKey(plan).replace(/\.json$/, `-unreadable-${new Date(atMs).toISOString().replace(/[:.]/g, "-")}.json`);
/** The plan's fresh read. The shared plan's is in the status document kept before teams. */
export const planStatusKey = (plan: PlanId, sharedKey: string): string => (isPerson(plan) ? `${PLANS_PREFIX}${plan}/status.json` : sharedKey);

/** The plan an address's view names: "shared", or a person's GitHub id. Null: not one. */
export function readPlanId(value: unknown): PlanId | null {
  if (value === "shared") return "shared";
  return isPerson(value as PlanId) ? (value as number) : null;
}

// Whose plan a page shows.

/**
 * The plan the Usage page shows for the person it shows (TokenChoice in apps/api): their own;
 * the shared one, when their runs use it (it is theirs, or the install keeps no personal tokens);
 * or none, when they have no token of their own and the shared one is not theirs.
 */
export type ShownPlan =
  | { whose: "shared" }
  | { whose: "person"; person: number }
  | { whose: "none"; person: number };

/** One window of a plan's newest reading, as a row shows it. */
export interface PlanWindow {
  /** 0 to 1. Null: the reading did not give it. */
  share: number | null;
  resetsAt: number | null;
  /** Its reset has passed since the reading: the share is no longer true. */
  resetSince: boolean;
}

/** One plan on an admin's Everyone: whose, how it signs in, its windows now, and the period's runs and cost. */
export interface PlanRow {
  plan: PlanId;
  /** The person's login and name; null for the shared token. */
  login: string | null;
  name: string | null;
  /** How it signs in: seen in a run, else from its shape when saved. Null: not known. */
  kind: SignInKind | null;
  /** The newest reading's five-hour window and weekly window. Null: not in the reading, or no reading. */
  session: PlanWindow | null;
  week: PlanWindow | null;
  /** When the newest reading was taken, epoch ms. Null: never read. */
  readAt: number | null;
  /** Runs on this plan in the period, and Claude Code's cost of them (at API prices on a plan, at list prices on a key). */
  runs: number;
  costUsd: number | null;
  costMissing: number;
}

/** What the Usage page says of whose it shows (Team, step 4). Left out by a server from before. */
export interface UsageShown {
  /** "mine": the signed-in person's own; "person": one other person an admin picked; "everyone": the team's totals and a row per plan. */
  view: TicketsView;
  /** An admin may pick; a member has no choice. */
  canSwitch: boolean;
  /** The person shown, with "mine" or "person". Null with "everyone". */
  person: { id: number; login: string } | null;
  /** The Claude plan the page shows. Null with "everyone": the totals of every plan. */
  plan: ShownPlan | null;
  /** Codex is one team key: "whole" for an admin's own page and Everyone, "own" (the person's runs' share) otherwise. */
  codex: "whole" | "own";
  /** With "everyone": one row per plan, the shared token's first, then people by login. */
  plans?: PlanRow[];
  /** An admin picked someone who is not in the team: the page says so in place of anyone's use. */
  notInTeam?: true;
}

/** A plan's windows from its newest reading: the five-hour and the weekly. */
export function planWindows(reading: LimitReading | null, nowMs: number): { session: PlanWindow | null; week: PlanWindow | null } {
  if (reading === null) return { session: null, week: null };
  const shown = shownWindows(reading, nowMs);
  const one = (name: string): PlanWindow | null => {
    const found = shown.find((w) => w.name === name);
    return found ? { share: found.share, resetsAt: found.resetsAt, resetSince: found.resetSince } : null;
  };
  return { session: one("five_hour"), week: one("seven_day") };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

function readWindow(value: unknown): PlanWindow | null {
  if (!isRecord(value) || typeof value.resetSince !== "boolean") return null;
  const share = value.share === null ? null : isCount(value.share) ? value.share : undefined;
  const resetsAt = value.resetsAt === null ? null : isCount(value.resetsAt) ? value.resetsAt : undefined;
  if (share === undefined || resetsAt === undefined) return null;
  return { share, resetsAt, resetSince: value.resetSince };
}

function readRow(value: unknown): PlanRow | null {
  if (!isRecord(value)) return null;
  const plan = readPlanId(value.plan);
  if (plan === null || !isCount(value.runs) || !isCount(value.costMissing)) return null;
  if (value.costUsd !== null && !isCount(value.costUsd)) return null;
  const text = (one: unknown) => (typeof one === "string" && one !== "" ? one : null);
  const kind = value.kind === "subscription" || value.kind === "api_key" ? value.kind : null;
  return {
    plan,
    login: text(value.login),
    name: text(value.name),
    kind,
    session: readWindow(value.session),
    week: readWindow(value.week),
    readAt: isCount(value.readAt) && value.readAt > 0 ? value.readAt : null,
    runs: value.runs,
    costUsd: value.costUsd as number | null,
    costMissing: value.costMissing,
  };
}

function readShownPlan(value: unknown): ShownPlan | null {
  if (!isRecord(value)) return null;
  if (value.whose === "shared") return { whose: "shared" };
  if ((value.whose === "person" || value.whose === "none") && isPerson(value.person as PlanId)) return { whose: value.whose, person: value.person as number };
  return null;
}

/** What the page says of whose it shows, checked. Undefined: not given (a server from before), or not one. */
export function readUsageShown(value: unknown): UsageShown | undefined {
  if (!isRecord(value) || (value.view !== "mine" && value.view !== "everyone" && value.view !== "person") || typeof value.canSwitch !== "boolean") return undefined;
  const person =
    isRecord(value.person) && isPerson(value.person.id as PlanId) && typeof value.person.login === "string" ? { id: value.person.id as number, login: value.person.login } : null;
  const plan = value.plan === null ? null : readShownPlan(value.plan);
  const codex = value.codex === "own" ? "own" : "whole";
  const plans = Array.isArray(value.plans) ? value.plans.map(readRow).filter((one): one is PlanRow => one !== null) : undefined;
  return { view: value.view, canSwitch: value.canSwitch, person, plan, codex, ...(plans ? { plans } : {}), ...(value.notInTeam === true ? { notInTeam: true as const } : {}) };
}

// The team's totals: every plan's sums added together.

const addCost = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : a + b);
const round = (n: number) => Math.round(n * 1e6) / 1e6;

function addModels(into: RollupModel[], from: readonly RollupModel[]): void {
  for (const one of from) {
    const kept = into.find((each) => each.company === one.company && each.model === one.model);
    if (!kept) {
      into.push(structuredClone(one));
      continue;
    }
    kept.costUsd = addCost(kept.costUsd, one.costUsd);
    kept.costMissing += one.costMissing;
    kept.tokens = addTokens(kept.tokens, one.tokens);
    kept.runs += one.runs;
    if (kept.calls !== undefined || one.calls !== undefined) kept.calls = (kept.calls ?? 0) + (one.calls ?? 0);
  }
}

function addCuts(into: RollupCut[], from: readonly RollupCut[]): void {
  for (const one of from) {
    const kept = into.find((each) => each.key === one.key && each.company === one.company);
    if (!kept) {
      into.push(structuredClone(one));
      continue;
    }
    kept.costUsd = addCost(kept.costUsd, one.costUsd);
    kept.costMissing += one.costMissing;
    kept.tokens = addTokens(kept.tokens, one.tokens);
    kept.runs += one.runs;
  }
}

function addWaits(into: RollupWaits | undefined, from: RollupWaits | undefined): RollupWaits | undefined {
  if (!from) return into;
  if (!into) return structuredClone(from);
  const byWindow = { ...into.byWindow };
  for (const [name, ms] of Object.entries(from.byWindow)) byWindow[name] = (byWindow[name] ?? 0) + ms;
  const tickets = new Map((into.tickets ?? []).map((one) => [one.key, one.ms]));
  for (const one of from.tickets ?? []) tickets.set(one.key, (tickets.get(one.key) ?? 0) + one.ms);
  const kept = into.tickets !== undefined || from.tickets !== undefined;
  return {
    ms: into.ms + from.ms,
    byHour: into.byHour.map((ms, hour) => ms + (from.byHour[hour] ?? 0)),
    byWindow,
    ...(kept ? { tickets: [...tickets.entries()].map(([key, ms]) => ({ key, ms })).sort((a, b) => b.ms - a.ms) } : {}),
  };
}

function addDay(into: RollupDay, from: RollupDay): void {
  addModels(into.models, from.models);
  for (const company of USAGE_COMPANY_ORDER) {
    const runs = (into.runs[company] ?? 0) + (from.runs[company] ?? 0);
    if (runs > 0 || into.runs[company] !== undefined || from.runs[company] !== undefined) into.runs[company] = runs;
  }
  if (from.cuts) {
    into.cuts ??= { repos: [], efforts: [], steps: [], tickets: [] };
    addCuts(into.cuts.repos, from.cuts.repos);
    addCuts(into.cuts.efforts, from.cuts.efforts);
    addCuts(into.cuts.steps, from.cuts.steps);
    addCuts(into.cuts.tickets, from.cuts.tickets);
  }
  const waits = addWaits(into.waits, from.waits);
  if (waits) into.waits = waits;
  for (const count of ["started", "ended", "lost"] as const) {
    if (from[count] !== undefined) into[count] = (into[count] ?? 0) + from[count]!;
  }
}

const earlierIso = (a: string | undefined, b: string | undefined): string | undefined =>
  a === undefined ? b : b === undefined ? a : Date.parse(a) <= Date.parse(b) ? a : b;

/**
 * Every plan's sums added together, as one roll-up the pages read as before: days, models, cuts,
 * waits, runs and their rows, the tickets named, and when each agent's use is known from. The
 * weekly ledger, its renewals and the open and lost runs are each plan's own and are left out: a
 * share of one plan's week added to another's means nothing. Null when there is none.
 */
export function mergeRollups(docs: readonly (UsageRollup | null)[]): UsageRollup | null {
  const kept = docs.filter((one): one is UsageRollup => one !== null);
  if (kept.length === 0) return null;
  if (kept.length === 1) {
    const { weekly: _weekly, renewals: _renewals, lost: _lost, open: _open, ledgerFrom: _from, ...rest } = structuredClone(kept[0]!);
    for (const day of rest.days) delete day.limit;
    return rest;
  }
  const days = new Map<string, RollupDay>();
  let since: string | undefined;
  let cutsSince: string | undefined;
  const ids: string[] = [];
  const runUses: RollupRun[] = [];
  const tickets = new Map<string, RollupTicket>();
  const knownFrom: Partial<Record<UsageCompany, string>> = {};
  const unrecorded: NonNullable<UsageRollup["unrecorded"]> = {};
  for (const doc of kept) {
    since = earlierIso(since, doc.since);
    cutsSince = earlierIso(cutsSince, doc.cutsSince);
    ids.push(...doc.ids);
    runUses.push(...(doc.runUses ?? []));
    for (const one of doc.tickets ?? []) {
      const was = tickets.get(one.key);
      tickets.set(one.key, { key: one.key, title: one.title ?? was?.title ?? null, repo: one.repo ?? was?.repo ?? null });
    }
    for (const day of doc.days) {
      const into = days.get(day.day);
      if (!into) {
        const copy = structuredClone(day);
        delete copy.limit;
        days.set(day.day, copy);
      } else addDay(into, day);
    }
    for (const company of USAGE_COMPANY_ORDER) {
      const from = doc.knownFrom?.[company];
      if (from !== undefined && (knownFrom[company] === undefined || from < knownFrom[company]!)) knownFrom[company] = from;
      const before = doc.unrecorded?.[company];
      if (before) {
        const was = unrecorded[company];
        unrecorded[company] = was
          ? { runs: was.runs + before.runs, calls: was.calls + before.calls, before: was.before < before.before ? was.before : before.before }
          : { ...before };
      }
    }
  }
  for (const day of days.values()) for (const model of day.models) if (model.costUsd !== null) model.costUsd = round(model.costUsd);
  return {
    v: 1,
    since: since!,
    ...(cutsSince ? { cutsSince } : {}),
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    ids,
    ...(runUses.length > 0 ? { runUses: runUses.sort((a, b) => a.at - b.at) } : {}),
    ...(tickets.size > 0 ? { tickets: [...tickets.values()] } : {}),
    ...(Object.keys(knownFrom).length > 0 ? { knownFrom } : {}),
    ...(Object.keys(unrecorded).length > 0 ? { unrecorded } : {}),
  };
}

/**
 * A page whose Claude Code part is one plan's and whose Codex part is another's: Codex is one team
 * key, shown whole to an admin, and as the person's own runs' share otherwise.
 */
export function withCodexOf(page: UsagePage, codex: UsagePage): UsagePage {
  return {
    ...page,
    companies: [...page.companies.filter((one) => one.company !== "openai"), ...codex.companies.filter((one) => one.company === "openai")],
    codex: codex.codex,
    agents: [...page.agents.filter((one) => one.company !== "openai"), ...codex.agents.filter((one) => one.company === "openai")],
  };
}
