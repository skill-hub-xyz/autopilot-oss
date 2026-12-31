import {
  EVERYONE_VIEW,
  INSIGHTS_TICKETS_KEY,
  READ_PLAN_PATH,
  VIEW_PARAM,
  isUsagePeriod,
  mergeRollups,
  peopleUse,
  personInView,
  planWindows,
  readInsightsRows,
  ticketOwners,
  signInsOf,
  usagePage,
  usageWindow,
  withCodexOf,
  type AgentSignIn,
  type PlanId,
  type PlanRow,
  type PlanUse,
  type ReadPlanAnswer,
  type Role,
  type ShownPlan,
  type SignInKind,
  type UsagePeriod,
  type UsageRollup,
  type UsageShown,
  type UsageView,
  type UsagePeople,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { json, publicBaseUrl } from "./http";
import { askFreshRead, limitOfPlan, readKeptLimit, type ReadTarget } from "./plan-limit";
import type { Deps } from "./ports";
import { chargedView } from "./openai-billing";
import { readAllRollups, readRollup } from "./usage-rollup";
import { usageSignIns } from "./usage-status";
import type { WebCall, WebRoute } from "./web/route";
import { chooseClaudeToken } from "./web/team/claude-token";
import { readPeople, teamLinksOf, type PeopleDoc } from "./web/team/people";

/**
 * The Usage page per Claude plan (Team, step 4; core's usage-plans.ts). Whose it shows follows
 * the person dropdown, cut on the server: a member always sees their own; an admin their own (Me),
 * one person's (`?view=<GitHub id>`: exactly what that person sees), or Everyone (`?view=everyone`):
 * the team's totals, and a row per plan.
 *
 * A person's page shows the plan their runs use: their own token's, else the shared one when it
 * is theirs (or the install keeps no personal tokens), else none, said plainly. Codex is one team
 * key: an admin's own page and Everyone show it whole, with what OpenAI charged; a person's page
 * shows their own runs' share, from their plan's sums.
 */

/** Whose the page shows, as the server has cut it. */
export type UsageTarget =
  | { view: "everyone" }
  | { view: "mine" | "person"; person: { id: number; login: string }; codex: "whole" | "own" };

/** The person a GitHub id names, by the login kept for them; the id itself when none is. */
const loginOf = (people: PeopleDoc, id: number): string => people.people[String(id)]?.login ?? `#${id}`;

/** Whose the call's page shows: a member's own whatever they ask; an admin's own, one person's, or Everyone. */
export function usageTargetOf(who: { id: number; login: string; role: Role }, asked: string | null, people: PeopleDoc): UsageTarget {
  if (who.role === "admin") {
    if (asked === EVERYONE_VIEW) return { view: "everyone" };
    const person = personInView(asked);
    if (person !== null && person !== who.id) return { view: "person", person: { id: person, login: loginOf(people, person) }, codex: "own" };
    return { view: "mine", person: { id: who.id, login: who.login }, codex: "whole" };
  }
  return { view: "mine", person: { id: who.id, login: who.login }, codex: "own" };
}

/**
 * The plan a person's runs use, and how its token signs in. Never throws: when whose the shared
 * token is cannot be read, a person with a token of their own is shown their own plan, and anyone
 * else the shared one when `orShared` (an admin's own page, as before teams), else none.
 */
export async function shownPlanOf(
  deps: Deps,
  person: { id: number; login: string },
  people: PeopleDoc,
  sharedKind: SignInKind | null,
  orShared = false,
): Promise<{ plan: ShownPlan; kind: SignInKind | null }> {
  let choice: Awaited<ReturnType<typeof chooseClaudeToken>>;
  try {
    choice = await chooseClaudeToken(deps, { linear: "", person: person.id, login: person.login });
  } catch (error) {
    deps.recent.note("usage", `whose plan ${person.login}'s runs use could not be read: ${safeReason(error)}`);
    if (people.people[String(person.id)]?.claude) choice = { use: "own", plan: { whose: "person", person: person.id, login: person.login }, kind: null };
    else if (orShared) choice = { use: "shared", plan: { whose: "shared" } };
    else choice = { use: "none", person: person.id, login: person.login };
  }
  if (choice.use === "own") return { plan: { whose: "person", person: person.id }, kind: ownKindOf(people, person.id) };
  if (choice.use === "shared") return { plan: { whose: "shared" }, kind: sharedKind };
  return { plan: { whose: "none", person: person.id }, kind: null };
}

/** How a person's own token signs in: as a run saw it, else from its shape when saved. */
function ownKindOf(people: PeopleDoc, id: number): SignInKind | null {
  const kept = people.people[String(id)]?.claude ?? null;
  return kept ? (kept.seen?.kind ?? kept.kind) : null;
}

/** A person's own token as the page's sign-in line says it: seen in a run, else as saved. */
function ownSignIn(people: PeopleDoc, id: number): AgentSignIn {
  const kept = people.people[String(id)]?.claude ?? null;
  if (kept?.seen) return { company: "anthropic", kind: kept.seen.kind, how: "seen", at: kept.seen.at };
  const at = kept ? Date.parse(kept.at) : Number.NaN;
  if (kept?.kind && Number.isFinite(at)) return { company: "anthropic", kind: kept.kind, how: "saved", at };
  return { company: "anthropic", kind: null, how: null, at: null };
}

const planIdOfShown = (plan: ShownPlan): PlanId => (plan.whose === "shared" ? "shared" : plan.person);

/** People who may have a plan of their own: everyone kept in people.json. */
const personIds = (people: PeopleDoc): number[] =>
  Object.keys(people.people)
    .map(Number)
    .filter((id) => Number.isSafeInteger(id) && id > 0);

/**
 * One row per plan for Everyone: the shared token's, then each person who has a token of their own
 * or sums of their own plan, by login. Each with how it signs in, its windows now, and the period's
 * runs and Claude Code cost.
 */
async function planRows(deps: Deps, people: PeopleDoc, docs: Map<PlanId, UsageRollup>, sharedKind: SignInKind | null, days: UsagePeriod): Promise<PlanRow[]> {
  const now = deps.now();
  const ids = personIds(people)
    .filter((id) => docs.has(id) || people.people[String(id)]?.claude)
    .sort((a, b) => loginOf(people, a).localeCompare(loginOf(people, b)));
  const plans: PlanId[] = ["shared", ...ids];
  return await Promise.all(
    plans.map(async (plan): Promise<PlanRow> => {
      const kind = plan === "shared" ? sharedKind : ownKindOf(people, plan);
      const limit = await limitOfPlan(deps, plan, kind);
      const claude = usageWindow(docs.get(plan) ?? null, now, days).companies.find((one) => one.company === "anthropic");
      const kept = plan === "shared" ? null : people.people[String(plan)];
      return {
        plan,
        login: kept?.login ?? null,
        name: kept?.name ?? null,
        kind,
        ...planWindows(limit.reading, now),
        readAt: limit.reading?.at ?? null,
        runs: claude?.runs ?? 0,
        costUsd: claude?.costUsd ?? null,
        costMissing: claude?.costMissing ?? 0,
      };
    }),
  );
}

/**
 * Each person's use by the one rule of whose a run is (core's usage-people.ts): every plan's by-run
 * rows, each ticket's person from Insights' rows and the people's Linear links, and each plan's
 * kept readings for this week's share. `only`: one person's page. Null when what it needs could
 * not be read: the page shows the rest.
 */
async function peopleOf(
  deps: Deps,
  days: UsagePeriod,
  people: PeopleDoc,
  docs: Map<PlanId, UsageRollup>,
  sharedKind: SignInKind | null,
  money: boolean,
  only?: { id: number; login: string },
): Promise<UsagePeople | null> {
  try {
    const objects = deps.ui.development.writes;
    const rows = readInsightsRows((await objects?.getJsonTagged(INSIGHTS_TICKETS_KEY))?.value ?? null)?.rows ?? [];
    const team = teamLinksOf(people);
    const ids: PlanId[] = ["shared", ...personIds(people)];
    const plans = new Map<PlanId, PlanUse>();
    await Promise.all(
      ids.map(async (plan) => {
        // Kept readings that do not read throw: the page shows the rest, never their week as empty.
        const readings = (objects ? await readKeptLimit(objects, plan) : null)?.readings ?? [];
        const doc = docs.get(plan) ?? null;
        if (doc === null && readings.length === 0) return;
        plans.set(plan, { doc, kind: plan === "shared" ? sharedKind : ownKindOf(people, plan), readings });
      }),
    );
    return peopleUse({ plans, owners: ticketOwners(rows, team), team, nowMs: deps.now(), days, money, ...(only ? { only } : {}) });
  } catch (error) {
    deps.recent.note("usage", `each person's use could not be read: ${safeReason(error)}`);
    return null;
  }
}

/**
 * The Usage page for whoever the call's view names (usageTargetOf). Throws when the people or the
 * shared token's holder cannot be read: a member's page must not show another person's plan on a guess.
 */
export async function usageViewFor(deps: Deps, days: UsagePeriod, target: UsageTarget, canSwitch: boolean): Promise<UsageView> {
  const now = deps.now();
  const [{ signIn: shared, doc: status }, people] = await Promise.all([usageSignIns(deps), readPeople(deps).catch((): PeopleDoc => ({ v: 1, people: {} }))]);
  const sharedKind = shared.find((one) => one.company === "anthropic")?.kind ?? null;
  const ids = personIds(people);
  // Every plan's sums, read once: null when they could not be read, and the page says so.
  let all: Map<PlanId, UsageRollup> | null | undefined;
  const allRollups = async () => {
    if (all === undefined) {
      all = await readAllRollups(deps, ids).catch((error: unknown) => {
        deps.recent.note("usage", `the Usage page's sums could not be read: ${safeReason(error)}`);
        return null;
      });
    }
    return all;
  };
  if (target.view === "everyone") {
    const [docs, charged] = await Promise.all([allRollups(), chargedView(deps, days)]);
    const limit = await limitOfPlan(deps, "shared", sharedKind, status);
    const plans = await planRows(deps, people, docs ?? new Map(), sharedKind, days);
    const shown: UsageShown = { view: "everyone", canSwitch, person: null, plan: null, codex: "whole", plans };
    // Everyone is an admin's: money by person shows.
    const byPerson = docs === null ? null : await peopleOf(deps, days, people, docs, sharedKind, true);
    return { limit, page: docs === null ? null : usagePage(mergeRollups([...docs.values()]), now, days, null), signIn: shared, charged, shown, ...(byPerson ? { people: byPerson } : {}) };
  }
  const { plan, kind } = await shownPlanOf(deps, target.person, people, sharedKind, target.codex === "whole");
  const id = planIdOfShown(plan);
  const limit = plan.whose === "none" ? { ...(await limitOfPlan(deps, id, null)), reading: null, from: null } : await limitOfPlan(deps, id, kind, id === "shared" ? status : undefined);
  // The shared plan's sums hold the runs of everyone on it: only an admin's own page shows them.
  // A person on the shared token sees its windows, and no one else's runs.
  let claudeDoc: UsageRollup | null = null;
  let page = null;
  let charged = null;
  try {
    claudeDoc = plan.whose === "shared" && target.codex === "own" ? null : await readRollup(deps, id);
    page = usagePage(claudeDoc, now, days, limit.billing === "subscription" ? limit.reading : null);
  } catch (error) {
    deps.recent.note("usage", `the Usage page's sums could not be read: ${safeReason(error)}`);
  }
  if (target.codex === "whole") {
    const [docs, billing] = await Promise.all([allRollups(), chargedView(deps, days)]);
    if (page !== null && docs !== null) page = withCodexOf(page, usagePage(mergeRollups([...docs.values()]), now, days, null));
    else page = null;
    charged = billing;
  } else if (page !== null) {
    // Their own runs' share: Codex used on their own plan. Runs on the shared token are not told
    // apart by person, so a person on it sees none of them.
    page = withCodexOf(page, usagePage(plan.whose === "shared" ? null : claudeDoc, now, days, null));
  }
  const claudeIn = plan.whose === "shared" ? shared[0]! : plan.whose === "person" ? ownSignIn(people, plan.person) : { company: "anthropic" as const, kind: null, how: null, at: null };
  const signIn = signInsOf({}, {}).map((one) => (one.company === "anthropic" ? claudeIn : (shared.find((each) => each.company === one.company) ?? one)));
  const shown: UsageShown = {
    view: target.view,
    canSwitch,
    person: target.person,
    plan,
    codex: target.codex,
    // An admin picked someone the team does not keep: said so, never another page in their place.
    ...(target.view === "person" && people.people[String(target.person.id)] === undefined ? { notInTeam: true as const } : {}),
  };
  // Their own runs, by the one rule: an admin sees anyone's money, a member only their own (the
  // only page a member has).
  const docs = await allRollups();
  const own = docs === null ? null : await peopleOf(deps, days, people, docs, sharedKind, canSwitch || target.view === "mine", target.person);
  return { limit, page, signIn, charged, shown, ...(own ? { people: own } : {}) };
}

/** The fresh read the call asks for: the plan of the person shown, never Everyone's. */
async function freshReadFor(call: WebCall): Promise<ReadPlanAnswer> {
  const { deps, who, query, request } = call;
  const people = await readPeople(deps).catch((): PeopleDoc => ({ v: 1, people: {} }));
  const asked = usageTargetOf(who, query.get(VIEW_PARAM), people);
  const person = asked.view === "everyone" ? { id: who.id, login: who.login } : asked.person;
  const { signIn } = await usageSignIns(deps);
  const sharedKind = signIn.find((one) => one.company === "anthropic")?.kind ?? null;
  const { plan, kind } = await shownPlanOf(deps, person, people, sharedKind, who.role === "admin" && person.id === who.id);
  if (plan.whose === "none") return { started: false, why: "no_token" };
  const target: ReadTarget = plan.whose === "shared" ? { plan: "shared" } : { plan: "person", person: plan.person, login: people.people[String(plan.person)]?.login ?? person.login, kind };
  return await askFreshRead(deps, publicBaseUrl(request, deps.publicBaseUrl), target);
}

/** GET /api/usage/limit: the plan the caller's own runs use (Runners' meters, the Send sheet). */
async function ownLimit(call: WebCall) {
  const { deps, who } = call;
  const [{ signIn, doc }, people] = await Promise.all([usageSignIns(deps), readPeople(deps).catch((): PeopleDoc => ({ v: 1, people: {} }))]);
  const sharedKind = signIn.find((one) => one.company === "anthropic")?.kind ?? null;
  const { plan, kind } = await shownPlanOf(deps, { id: who.id, login: who.login }, people, sharedKind, who.role === "admin");
  if (plan.whose === "none") return { ...(await limitOfPlan(deps, plan.person, null)), reading: null, from: null };
  return await limitOfPlan(deps, planIdOfShown(plan), kind, plan.whose === "shared" ? doc : undefined);
}

export const PLAN_LIMIT_ROUTES: readonly WebRoute[] = [
  { method: "POST", path: READ_PLAN_PATH, handle: async (call) => json(200, await freshReadFor(call)) },
  { method: "GET", path: "/api/usage/limit", handle: async (call) => json(200, await ownLimit(call)) },
  {
    method: "GET",
    path: "/api/usage",
    handle: async (call) => {
      const days = Number(call.query.get("days") ?? "30");
      if (!isUsagePeriod(days)) return json(400, { error: "the period is 7, 30 or 70 days" });
      const target = usageTargetOf(call.who, call.query.get(VIEW_PARAM), await readPeople(call.deps).catch((): PeopleDoc => ({ v: 1, people: {} })));
      return json(200, await usageViewFor(call.deps, days, target, call.who.role === "admin"));
    },
  },
];
