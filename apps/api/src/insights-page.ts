import {
  EVERYONE_VIEW,
  INSIGHTS_DAYS_KEY,
  INSIGHTS_TICKETS_KEY,
  USAGE_ROLLUP_KEY,
  VIEW_PARAM,
  insightsOf,
  isInsightsPeriod,
  mergeRollups,
  personInView,
  readInsightsDays,
  readInsightsRows,
  withRunUseCosts,
  type InsightsData,
  type InsightsQuery,
  type InsightsShown,
  type Role,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { UpstreamError } from "./home";
import { json } from "./http";
import type { Deps } from "./ports";
import { readAllRollups } from "./usage-rollup";
import type { WebCall, WebRoute } from "./web/route";
import { keptMembers } from "./web/team/members";
import { readPeople, teamLinksOf, teamOf, type PeopleDoc } from "./web/team/people";

/**
 * Insights' page in one read (core's insights-sums.ts): three documents whatever the period, the
 * ticket rows (config/insights/tickets.json), the daily lines (config/insights/days.json) and the
 * Usage page's roll-up (config/usage/rollup.json), whose by-run rows give a run its Claude Code
 * cost so the two pages agree, added up for the period and the filters asked. Nothing is asked of Linear, GitHub or AWS. A
 * document that is not there, or cannot be read, is no rows: the page says there is nothing yet.
 * The people's links (config/people.json) say whose each ticket is: a person's page is never
 * made while they cannot be read.
 */

export const INSIGHTS_READS = [INSIGHTS_TICKETS_KEY, INSIGHTS_DAYS_KEY] as const;
/** The shared plan's roll-up: each person's own plan's is read beside it (Team, step 4). */
export const INSIGHTS_ROLLUP = USAGE_ROLLUP_KEY;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const MODEL = /^[\w.:\[\]-]{1,60}$/;

/** The query as asked, checked. A string: what is wrong with it. */
export function insightsQueryOf(params: URLSearchParams): InsightsQuery | string {
  const period = Number(params.get("period") ?? "30");
  if (!isInsightsPeriod(period)) return "the period is 7, 30 or 90 days";
  const repo = params.get("repo");
  const model = params.get("model");
  if (repo !== null && repo !== "" && !REPO.test(repo)) return "the repository is owner/name";
  if (model !== null && model !== "" && !MODEL.test(model)) return "that is not a model's id";
  const view = params.get(VIEW_PARAM);
  return { period, ...(params.get("mine") === "1" ? { mine: true } : {}), ...(view ? { view } : {}), ...(repo ? { repo } : {}), ...(model ? { model } : {}) };
}

/**
 * The page for whoever the person dropdown names (Team, step 4): an admin's Everyone (the whole
 * team, with the people table), their own (Me), or one person's: exactly what that person sees. A
 * member's page is always their own, and has no table. Without `who` (a caller from before), the
 * page as it was: everyone's, or the signed-in person's with `mine`.
 */
export async function insightsView(deps: Deps, query: InsightsQuery, login: string, who?: { id: number; login: string; role: Role }, team?: () => Promise<{ id: number; login: string; name: string | null }[]>): Promise<InsightsData> {
  // Whose each ticket is, by the one rule (core's whose.ts): the person linked to its Linear
  // assignee, else who sent it, else nobody. The people's links are read once, with the rest.
  const objects = deps.ui.development.writes;
  const [rows, days] = objects ? await Promise.all(INSIGHTS_READS.map(async (key) => (await objects.getJsonTagged(key))?.value)) : [undefined, undefined];
  // No links kept (none made yet, one person on their own) is an empty team, and the rule holds.
  // Links that cannot be read are not: without them whose a ticket is goes by who sent it alone,
  // so a person's page is never made then: it fails, as when its own documents cannot be read.
  // Everyone's goes on without them, as it shows every ticket anyway.
  const everyone = who ? who.role === "admin" && (query.view ?? null) === EVERYONE_VIEW : query.mine !== true;
  let people: PeopleDoc | null = null;
  if (objects) {
    try {
      people = await readPeople(deps);
    } catch (error) {
      if (!everyone) throw new UpstreamError("AWS", error);
      deps.recent.note("insights", `the people's links could not be read, so whose each ticket is goes by who sent it: ${safeReason(error)}`);
    }
  }
  // Every plan's by-run rows give each run its Claude Code cost, as Usage counts it.
  const docs = objects ? await readAllRollups(deps, Object.keys(people?.people ?? {}).map(Number).filter((id) => id > 0)).catch(() => null) : null;
  const runUses = docs === null ? undefined : mergeRollups([...docs.values()])?.runUses;
  let shown: InsightsShown | undefined;
  let asked: InsightsQuery = query;
  let as = login;
  let asId: number | undefined = who?.id;
  let table: { login: string; name: string | null; id: number }[] | undefined;
  let alone = false;
  if (who) {
    const view = query.view ?? null;
    if (who.role === "admin" && view === EVERYONE_VIEW) {
      shown = { view: "everyone", canSwitch: true, login: null };
      asked = { ...query, mine: false };
      table = (await team?.()) ?? [];
    } else {
      const picked = who.role === "admin" ? personInView(view) : null;
      const person = picked !== null && picked !== who.id ? ((await team?.()) ?? []).find((one) => one.id === picked) : undefined;
      if (picked !== null && picked !== who.id && person === undefined) {
        // Someone not in the team: said so, never the admin's own page in their place.
        shown = { view: "person", canSwitch: true, login: null, notInTeam: true };
        as = "";
        asId = picked;
      } else {
        as = person?.login ?? who.login;
        asId = person?.id ?? who.id;
        // An admin's own page reads as one person's when they are the team's only one: a member,
        // or the person an admin picked, is one of several. Not known: as a team's.
        alone = who.role === "admin" && !person && ((await team?.().catch(() => null)) ?? null)?.length === 1;
        shown = { view: person ? "person" : "mine", canSwitch: who.role === "admin", login: as, ...(alone ? { alone: true as const } : {}) };
      }
      asked = { ...query, mine: true };
    }
  }
  const data = insightsOf({
    rows: withRunUseCosts(readInsightsRows(rows)?.rows ?? [], runUses),
    days: readInsightsDays(days),
    query: asked,
    login: as,
    nowMs: deps.now(),
    // Money by person is an admin's: their own, one person's, and everyone's.
    money: who?.role === "admin",
    ...(table ? { people: table } : {}),
    ...(people ? { team: teamLinksOf(people) } : {}),
    ...(asId !== undefined ? { personId: asId } : {}),
    ...(alone ? { alone: true } : {}),
  });
  return shown ? { ...data, shown } : data;
}

/** The team as Settings, Team lists them: from what is kept, GitHub and Linear not asked. */
async function teamList(call: WebCall): Promise<{ id: number; login: string; name: string | null }[]> {
  const [kept, people] = await Promise.all([keptMembers(call.deps), readPeople(call.deps)]);
  return teamOf({ web: call.web, kept, people, linear: null }).map((one) => ({ id: one.id, login: one.login, name: one.name }));
}

export const INSIGHTS_ROUTES: readonly WebRoute[] = [
  {
    method: "GET",
    path: "/api/insights",
    handle: async (call) => {
      const asked = insightsQueryOf(call.query);
      if (typeof asked === "string") return json(400, { error: asked });
      return json(200, await insightsView(call.deps, asked, call.who.login, call.who, () => teamList(call)));
    },
  },
];
