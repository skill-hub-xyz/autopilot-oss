import { tokenTotal, type UsageTokens } from "./usage";
import type { KeptReading } from "./plan-limit";
import type { RollupRun, UsageRollup } from "./usage-rollup";
import type { PageWeek, PageWeekPiece } from "./usage-page";
import type { PlanId } from "./usage-plans";
import type { SignInKind } from "./usage-view";
import { RENEWAL_FALL, WEEKLY_NAME } from "./weekly-ledger";
import { NOBODY_WORDS, isOwner, teamIndex, type Owner, type TeamLink } from "./whose";

/**
 * Usage per person (docs/design/README.md, "Each person's numbers"): each run's use, from every
 * plan's by-run rows (the roll-ups' `runUses`), given to a person by the one rule (whose.ts): a
 * ticket's run is its ticket's person's; a run of no ticket is the person's whose own Claude plan
 * it ran on (only their own work uses it), and otherwise nobody's.
 *
 * For each person, over the period: runs, tokens and cost by day (Claude Code's at API prices on a
 * plan, as charged by the token on a key, never added to Codex's), Codex's, and the share of their
 * plan's week their runs used this week: each run from its first reading of the weekly window to
 * its last, as the plan's own chart counts Autopilot's runs, a person's overlapping runs counted
 * once. Money shows only when the caller may see it (an admin, or the person themselves).
 *
 * The by-run rows hold runs only: a fresh read of the plan is no one's run, and adds to no person.
 * Browser-safe and pure: the time is given.
 */

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const SAME_RESET_MS = 60 * 60_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const round = (n: number, places = 6) => Math.round(n * 10 ** places) / 10 ** places;

/** Claude Code's money, each way of paying apart, as Insights keeps it: at API prices on a plan, charged on a key. */
export interface PersonMoney {
  /** On a Claude plan: at API prices, not charged. Null: none. */
  subscription: number | null;
  /** On an API key: charged, an estimate at list prices. Null: none. */
  tokens: number | null;
  /** Sessions that did not say what they cost: the figures are "at least". */
  missing: number;
}

/** One day of a person's use. */
export interface PersonDay {
  /** YYYY-MM-DD, UTC. */
  day: string;
  runs: number;
  /** Claude Code's tokens, every kind. */
  tokens: number;
  codexTokens: number;
  /** Claude Code's figure that day, however paid. Null: none known, or money not shown. */
  cost: number | null;
  /** Codex's estimate that day. Null: none known, or money not shown. */
  codexCost: number | null;
}

/** One person's use in the period, or (id null) what is nobody's. */
export interface PersonUse {
  /** GitHub's number for them. Null: nobody's. */
  id: number | null;
  login: string | null;
  name: string | null;
  /** Runs in the period. */
  runs: number;
  /** Claude Code's tokens in the period, every kind. */
  tokens: number;
  codexTokens: number;
  /** Claude Code's money. Null when money is not shown. */
  claude: PersonMoney | null;
  /** Codex's estimate. Null when money is not shown. */
  codex: { costUsd: number | null; missing: number } | null;
  /**
   * The share of a week's limit their runs used this week, on the Claude plan their runs use
   * (`own`: the plan is theirs). Null: no run of theirs read a plan's weekly window this week.
   */
  week: { share: number; resetsAt: number; own: boolean } | null;
  /** Every day of the period, oldest first. */
  days: PersonDay[];
}

/** UsageView.people: each person's use (Team, step 4). Left out by a server from before. */
export interface UsagePeople {
  /** Everyone: each person in the team by login, then nobody's when there is any. A person's page: theirs alone. */
  people: PersonUse[];
  /** Whether money is shown: an admin's, or a person's own. */
  money: boolean;
  /** A person's page, on a Claude plan: this week's window as their runs used it, the pace only on a plan of their own. */
  week?: PageWeek | null;
}

/** One plan's sums and readings, and how it signs in. */
export interface PlanUse {
  doc: UsageRollup | null;
  kind: SignInKind | null;
  /** The plan's kept readings (its limit.json), oldest first. */
  readings: readonly KeptReading[];
}

export interface PeopleUseInput {
  plans: ReadonlyMap<PlanId, PlanUse>;
  /** Each ticket's person, by the one rule (whose.ts' ticketOwners). A ticket not in it is nobody's. */
  owners: ReadonlyMap<string, Owner | null>;
  team: readonly TeamLink[];
  nowMs: number;
  /** The period, in days, up to today. */
  days: number;
  money: boolean;
  /** One person's page. Left out: Everyone. */
  only?: { id: number; login: string };
}

interface Use {
  plan: PlanId;
  run: RollupRun;
}

/** Whose a run is: its ticket's person, else the person whose own plan it ran on, else nobody. */
function personOfRun(run: { ticket: string | null | undefined }, plan: PlanId, owners: ReadonlyMap<string, Owner | null>, byId: ReadonlyMap<number, TeamLink>): Owner | null {
  if (run.ticket) return owners.get(run.ticket) ?? null;
  if (plan === "shared") return null;
  const kept = byId.get(plan);
  return kept ? { id: kept.id, login: kept.login, name: kept.name } : { id: plan, login: `#${plan}`, name: null };
}

const personKey = (owner: Owner | null): string => (owner === null ? "" : owner.id !== null ? `#${owner.id}` : `@${owner.login.toLowerCase()}`);

/** A person's runs' stretches of one plan's week: each run from its first weekly reading to its last, overlaps counted once. */
interface Stretch {
  from: number;
  at: number;
  lo: number;
  hi: number;
}

/**
 * The week now of one plan, from its readings: the newest weekly reset still ahead, and within it
 * the newest allowance (a fall of more than RENEWAL_FALL from the top starts a new one).
 */
function weekNow(readings: readonly KeptReading[], nowMs: number): { resetsAt: number; begins: number; points: { runId: string; ticket: string | null; at: number; share: number }[] } | null {
  const points = readings
    .filter((one) => one.from !== "read" && one.at <= nowMs)
    .flatMap((one) => {
      const w = one.windows.find((each) => each.name === WEEKLY_NAME);
      return w && w.share !== null && w.resetsAt !== null ? [{ runId: one.runId, ticket: one.ticket ?? null, at: one.at, share: w.share, resetsAt: w.resetsAt }] : [];
    })
    .filter((one) => one.resetsAt > nowMs)
    .sort((a, b) => a.at - b.at);
  if (points.length === 0) return null;
  const resetsAt = Math.max(...points.map((one) => one.resetsAt));
  const same = points.filter((one) => Math.abs(one.resetsAt - resetsAt) <= SAME_RESET_MS && one.at >= resetsAt - WEEK_MS);
  let begins = resetsAt - WEEK_MS;
  let top = 0;
  for (const one of same) {
    if (one.share < top - RENEWAL_FALL) {
      begins = one.at;
      top = one.share;
    } else top = Math.max(top, one.share);
  }
  return { resetsAt, begins, points: same.filter((one) => one.at >= begins).map(({ runId, ticket, at, share }) => ({ runId, ticket, at, share })) };
}

/** The share stretches of one person's runs in a plan's week, joined where they overlap, in order. */
function stretchesOf(points: readonly { runId: string; at: number; share: number }[]): Stretch[] {
  const byRun = new Map<string, { at: number; share: number }[]>();
  for (const one of points) byRun.set(one.runId, [...(byRun.get(one.runId) ?? []), one]);
  const spans = [...byRun.values()]
    .map((list) => ({ from: list[0]!.at, at: list[list.length - 1]!.at, lo: Math.min(...list.map((p) => p.share)), hi: Math.max(...list.map((p) => p.share)) }))
    .filter((one) => one.hi > one.lo)
    .sort((a, b) => a.lo - b.lo);
  const joined: Stretch[] = [];
  for (const one of spans) {
    const last = joined[joined.length - 1];
    if (last && one.lo <= last.hi) {
      last.hi = Math.max(last.hi, one.hi);
      last.at = Math.max(last.at, one.at);
      last.from = Math.min(last.from, one.from);
    } else joined.push({ ...one });
  }
  return joined.sort((a, b) => a.at - b.at);
}

/** A person's runs' week as the plan's chart draws a week: their stretches stacked from 0, with the pace when asked. */
export function personWeekOf(stretches: readonly Stretch[], week: { resetsAt: number; begins: number }, pace: boolean): PageWeek {
  const startsAt = week.resetsAt - WEEK_MS;
  let sum = 0;
  const pieces: PageWeekPiece[] = stretches.map((one) => {
    const lo = sum;
    sum = round(sum + (one.hi - one.lo));
    return { lo, hi: sum, kind: "autopilot", at: one.at, from: one.from };
  });
  const last = pieces[pieces.length - 1];
  const latest = last ? { at: last.at, share: last.hi } : null;
  const renewedAt = week.begins > startsAt ? week.begins : null;
  const paceFrom = renewedAt ?? startsAt;
  let reachesAt: number | null = null;
  let atReset = latest?.share ?? 0;
  if (pace && latest && latest.at > paceFrom && latest.share > 0) {
    const rate = latest.share / (latest.at - paceFrom);
    atReset = rate * (week.resetsAt - paceFrom);
    if (latest.share >= 1) reachesAt = latest.at;
    else {
      const at = paceFrom + 1 / rate;
      reachesAt = at < week.resetsAt ? at : null;
    }
  }
  return { startsAt, resetsAt: week.resetsAt, pieces, latest, reachesAt, atReset: round(atReset), renewedAt };
}

const addMoney = (a: number | null, b: number | null) => (b === null ? a : round((a ?? 0) + b));

/** Each person's use in the period, by the one rule. */
export function peopleUse(input: PeopleUseInput): UsagePeople {
  const { nowMs, owners, money } = input;
  const index = teamIndex(input.team);
  const from = dayOf(nowMs - (input.days - 1) * DAY_MS);
  const today = dayOf(nowMs);
  const dayList = Array.from({ length: input.days }, (_, i) => dayOf(Date.parse(`${from}T00:00:00Z`) + i * DAY_MS));

  // Every plan's by-run rows in the period, each with its plan.
  const uses: Use[] = [];
  for (const [plan, one] of input.plans) {
    for (const run of one.doc?.runUses ?? []) {
      const day = dayOf(run.at);
      if (day >= from && day <= today && run.at <= nowMs) uses.push({ plan, run });
    }
  }

  const rows = new Map<string, PersonUse & { runIds: Set<string>; dayRuns: Map<string, Set<string>> }>();
  const rowOf = (owner: Owner | null) => {
    const key = personKey(owner);
    let row = rows.get(key);
    if (!row) {
      row = {
        id: owner?.id ?? null,
        login: owner?.login ?? null,
        name: owner === null ? NOBODY_WORDS : owner.name,
        runs: 0,
        tokens: 0,
        codexTokens: 0,
        claude: money ? { subscription: null, tokens: null, missing: 0 } : null,
        codex: money ? { costUsd: null, missing: 0 } : null,
        week: null,
        days: dayList.map((day) => ({ day, runs: 0, tokens: 0, codexTokens: 0, cost: null, codexCost: null })),
        runIds: new Set(),
        dayRuns: new Map(),
      };
      rows.set(key, row);
    }
    return row;
  };
  // Everyone in the team has a row, whether or not they ran anything.
  if (!input.only) for (const one of input.team) rowOf({ id: one.id, login: one.login, name: one.name });
  else rowOf(index.byId.get(input.only.id) ? { id: input.only.id, login: index.byId.get(input.only.id)!.login, name: index.byId.get(input.only.id)!.name } : { id: input.only.id, login: input.only.login, name: null });

  const wanted = (owner: Owner | null) => input.only === undefined || isOwner(owner, input.only);
  for (const { plan, run } of uses) {
    const owner = personOfRun(run, plan, owners, index.byId);
    if (!wanted(owner)) continue;
    const row = rowOf(input.only ? { id: input.only.id, login: input.only.login, name: null } : owner);
    const day = row.days.find((one) => one.day === dayOf(run.at))!;
    row.runIds.add(run.runId);
    const dayRuns = row.dayRuns.get(day.day) ?? new Set<string>();
    dayRuns.add(run.runId);
    row.dayRuns.set(day.day, dayRuns);
    const tokens = tokenTotal(run.tokens as UsageTokens);
    if (run.company === "anthropic") {
      row.tokens += tokens;
      day.tokens += tokens;
      if (money) {
        const paid = input.plans.get(plan)?.kind === "api_key" ? "tokens" : "subscription";
        row.claude![paid] = addMoney(row.claude![paid], run.costUsd);
        row.claude!.missing += run.costMissing;
        day.cost = addMoney(day.cost, run.costUsd);
      }
    } else {
      row.codexTokens += tokens;
      day.codexTokens += tokens;
      if (money) {
        row.codex!.costUsd = addMoney(row.codex!.costUsd, run.costUsd);
        row.codex!.missing += run.costMissing;
        day.codexCost = addMoney(day.codexCost, run.costUsd);
      }
    }
  }

  // This week's share of each plan, by person; a person's is the plan their runs used most.
  let shownWeek: PageWeek | null | undefined;
  for (const [plan, one] of input.plans) {
    if (one.kind === "api_key") continue;
    const week = weekNow(one.readings, nowMs);
    if (week === null) continue;
    const byPerson = new Map<string, { owner: Owner | null; points: typeof week.points }>();
    for (const point of week.points) {
      const owner = personOfRun({ ticket: point.ticket }, plan, owners, index.byId);
      if (!wanted(owner)) continue;
      const key = input.only ? personKey({ id: input.only.id, login: input.only.login, name: null }) : personKey(owner);
      const kept = byPerson.get(key) ?? { owner, points: [] };
      kept.points.push(point);
      byPerson.set(key, kept);
    }
    for (const [key, { owner, points }] of byPerson) {
      const stretches = stretchesOf(points);
      const share = round(stretches.reduce((sum, s) => sum + (s.hi - s.lo), 0));
      if (share <= 0) continue;
      const row = rows.get(key) ?? rowOf(input.only ? { id: input.only.id, login: input.only.login, name: null } : owner);
      const own = typeof plan === "number" && row.id === plan;
      if (row.week === null || share > row.week.share) {
        row.week = { share, resetsAt: week.resetsAt, own };
        if (input.only) shownWeek = personWeekOf(stretches, week, own);
      }
    }
  }

  const people = [...rows.values()].map(({ runIds, dayRuns, ...row }) => ({
    ...row,
    runs: runIds.size,
    days: row.days.map((day) => ({ ...day, runs: dayRuns.get(day.day)?.size ?? 0 })),
  }));
  const persons = people.filter((one) => one.id !== null || one.login !== null).sort((a, b) => (a.login ?? "").localeCompare(b.login ?? ""));
  const nobody = people.filter((one) => one.id === null && one.login === null && (one.runs > 0 || one.week !== null));
  return { people: [...persons, ...nobody], money, ...(input.only ? { week: shownWeek ?? null } : {}) };
}

// Read back on the page.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const moneyOrNull = (value: unknown): number | null => (value === null ? null : isCount(value) ? value : null);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function readDay(value: unknown): PersonDay | null {
  if (!isRecord(value) || typeof value.day !== "string" || !DAY.test(value.day)) return null;
  if (!isCount(value.runs) || !isCount(value.tokens) || !isCount(value.codexTokens)) return null;
  return { day: value.day, runs: value.runs, tokens: value.tokens, codexTokens: value.codexTokens, cost: moneyOrNull(value.cost), codexCost: moneyOrNull(value.codexCost) };
}

function readPerson(value: unknown): PersonUse | null {
  if (!isRecord(value) || !isCount(value.runs) || !isCount(value.tokens) || !isCount(value.codexTokens) || !Array.isArray(value.days)) return null;
  const id = typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id > 0 ? value.id : null;
  const text = (one: unknown) => (typeof one === "string" && one !== "" ? one.slice(0, 200) : null);
  const claude = isRecord(value.claude) && isCount(value.claude.missing) ? { subscription: moneyOrNull(value.claude.subscription), tokens: moneyOrNull(value.claude.tokens), missing: value.claude.missing } : null;
  const codex = isRecord(value.codex) && isCount(value.codex.missing) ? { costUsd: moneyOrNull(value.codex.costUsd), missing: value.codex.missing } : null;
  const week =
    isRecord(value.week) && isCount(value.week.share) && isCount(value.week.resetsAt) ? { share: value.week.share, resetsAt: value.week.resetsAt, own: value.week.own === true } : null;
  return {
    id,
    login: text(value.login),
    name: text(value.name),
    runs: value.runs,
    tokens: value.tokens,
    codexTokens: value.codexTokens,
    claude,
    codex,
    week,
    days: value.days.map(readDay).filter((one): one is PersonDay => one !== null),
  };
}

function readWeek(value: unknown): PageWeek | null {
  if (!isRecord(value) || !isCount(value.startsAt) || !isCount(value.resetsAt) || !Array.isArray(value.pieces) || !isCount(value.atReset)) return null;
  const pieces = value.pieces.flatMap((one): PageWeekPiece[] =>
    isRecord(one) && isCount(one.lo) && isCount(one.hi) && isCount(one.at) && (one.kind === "autopilot" || one.kind === "outside" || one.kind === "unclear")
      ? [{ lo: one.lo, hi: one.hi, kind: one.kind, at: one.at, ...(isCount(one.from) ? { from: one.from } : {}) }]
      : [],
  );
  const latest = isRecord(value.latest) && isCount(value.latest.at) && isCount(value.latest.share) ? { at: value.latest.at, share: value.latest.share } : null;
  return {
    startsAt: value.startsAt,
    resetsAt: value.resetsAt,
    pieces,
    latest,
    reachesAt: isCount(value.reachesAt) ? value.reachesAt : null,
    atReset: value.atReset,
    renewedAt: isCount(value.renewedAt) ? value.renewedAt : null,
  };
}

/** The people's use as the page reads it, checked. Undefined: not given (a server from before), or not one. */
export function readUsagePeople(value: unknown): UsagePeople | undefined {
  if (!isRecord(value) || !Array.isArray(value.people) || typeof value.money !== "boolean") return undefined;
  const people = value.people.map(readPerson).filter((one): one is PersonUse => one !== null);
  return { people, money: value.money, ...(value.week !== undefined ? { week: readWeek(value.week) } : {}) };
}
