import { PEOPLE_PATH, isRecord, type AccountData, type PeopleList, type LinearPerson, type LinkLinearResult, type TeamData, type TeamPerson } from "@autopilot/core";
import { json, type HttpResponse } from "../../http";
import { moveStamp } from "../../stamp";
import type { WebCall, WebRoute } from "../route";
import { CLAUDE_TOKEN_ROUTES, ownTokenView } from "./claude-token";
import { GITHUB_TOKEN_ROUTES, githubView } from "./github-token";
import { emailsAccess, relink, whyUnlinked } from "./link";
import { keptMembers, refreshMembers, teamOrg } from "./members";
import { teamNumbers } from "./numbers";
import { asLinearPerson, changePeople, choicesOf, linearPeople, linksOf, newPerson, personShown, readPeople, teamOf, type PeopleDoc } from "./people";

/**
 * Settings, Team: who is in the team and each person's Linear account. Autopilot links each
 * person's account by itself (link.ts); only an admin changes one, and sees why someone has none.
 * A member sees their own, and changes nothing.
 */

const NO_BUCKET = "Autopilot has no bucket to keep the setting in yet";

/** What a person's call says about the team, as it stands now. */
async function teamNow(call: WebCall) {
  const { deps } = call;
  const [kept, people, linear] = await Promise.all([keptMembers(deps), readPeople(deps), linearPeople(deps)]);
  return { kept, people, linear, team: teamOf({ web: call.web, kept, people, linear }) };
}

/**
 * GET /api/settings/team: everyone, for an admin, each with why they have no Linear account when
 * they have none. Asks GitHub first when the kept list is over a minute old, and matches again.
 */
async function showTeam(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  await refreshMembers(deps);
  const relinked = await relink(deps, call.web);
  const { kept, people, linear } = await teamNow(call);
  const org = await teamOrg(deps);
  const emails = emailsAccess(kept, people);
  const team = teamOf({ web: call.web, kept, people, linear, why: whyUnlinked(linear === null ? null : relinked) });
  const numbers = await teamNumbers(deps, team);
  const answer: TeamData = {
    ...(numbers === null ? {} : { numbers }),
    org,
    rolesUrl: `https://github.com/orgs/${encodeURIComponent(org)}/people`,
    members: kept?.access ?? { state: "not-approved", url: `https://github.com/organizations/${encodeURIComponent(org)}/settings/installations` },
    people: team,
    readAt: kept && Date.parse(kept.readAt) > 0 ? kept.readAt : null,
    linear: choicesOf(deps, linear),
    ...(emails ? { emails } : {}),
    generatedAt: new Date(deps.now()).toISOString(),
  };
  return json(200, answer);
}

/**
 * GET /api/settings/account: the person's own row, who the admins are, their own Claude token,
 * and whether Autopilot acts as them on GitHub (checked with GitHub when the last check is old).
 * Only ever the caller's own: nothing of another person's tokens is shown to anyone, admins too.
 */
async function showAccount(call: WebCall): Promise<HttpResponse> {
  const { deps, who } = call;
  const { people, linear, team } = await teamNow(call);
  const me = team.find((one) => one.id === who.id) ?? selfRow(call, people, linear);
  const answer: AccountData = {
    me: { ...me, role: who.role, name: me.name ?? who.name, avatarUrl: me.avatarUrl ?? who.avatarUrl },
    org: await teamOrg(deps),
    admins: team.filter((one) => one.role === "admin").map((one) => ({ login: one.login, name: one.name })),
    claude: await ownTokenView(deps, who.id, who.login, people),
    github: await githubView(deps, who, people),
    generatedAt: new Date(deps.now()).toISOString(),
  };
  return json(200, answer);
}

/** The caller's own row when the list read does not have them yet: GitHub said at sign-in a moment ago. */
const selfRow = (call: WebCall, people: PeopleDoc, linear: LinearPerson[] | null): TeamPerson =>
  personShown({
    id: call.who.id,
    role: call.who.role,
    setAtInstall: false,
    member: { login: call.who.login, avatarUrl: call.who.avatarUrl },
    kept: people.people[String(call.who.id)],
    linear,
  });

type LinkAsk = { linear: string | null } | { match: true };

function linkAsk(body: unknown): LinkAsk | null {
  if (!isRecord(body)) return null;
  const keys = Object.keys(body);
  if (keys.length === 1 && body.match === true) return { match: true };
  if (keys.length === 1 && "linear" in body && (body.linear === null || (typeof body.linear === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(body.linear)))) {
    return { linear: body.linear };
  }
  return null;
}

/**
 * POST /api/people/:id/linear, admins only (the route says so): links a person's Linear account,
 * sets them to Not linked, or gives them back to the matching. A Linear account must be in the
 * Linear team now, and linked to nobody else. A member is refused before this runs, on their own
 * row too: nobody links themselves.
 */
async function linkLinear(call: WebCall): Promise<HttpResponse> {
  const { deps, who } = call;
  const raw = call.params.id ?? "";
  const id = /^\d{1,15}$/.test(raw) ? Number(raw) : null;
  if (id === null) return json(404, { error: "no such person" });
  const ask = linkAsk(call.body);
  if (ask === null) return json(400, { error: "bad request" });

  const { kept, linear, team } = await teamNow(call);
  const target = team.find((one) => one.id === id);
  if (target === undefined) return json(404, { error: "no such person" });
  const wanted = "linear" in ask ? ask.linear : null;
  const account = wanted === null ? null : (linear?.find((one) => one.id === wanted) ?? null);
  if (wanted !== null) {
    if (linear === null) return json(502, { error: "Linear could not be read" });
    if (account === null) return json(409, { error: "no such Linear account" });
  }
  const at = new Date(deps.now()).toISOString();
  const login = target.login;
  const changed = await changePeople(deps, (doc) => {
    const { dropped: _dropped, noLink: _noLink, ...person } = doc.people[String(id)] ?? newPerson(login);
    if ("match" in ask) {
      // An admin's link comes off; anything else stays as the matching left it.
      if (person.linear?.how === "admin") person.linear = null;
    } else if (account === null) {
      person.linear = null;
      return { v: 1, people: { ...doc.people, [String(id)]: { ...person, noLink: { by: who.login, at } } } };
    } else {
      const holder = linksOf(doc).get(account.id);
      if (holder !== undefined && holder !== id) return { refused: "Linear account taken" };
      person.linear = { account: asLinearPerson(account), how: "admin", by: who.login, at };
    }
    return { v: 1, people: { ...doc.people, [String(id)]: person } };
  });
  if (changed === null) return json(503, { error: NO_BUCKET });
  if ("refused" in changed) return json(409, { error: changed.refused });
  deps.recent.note(
    "team",
    "match" in ask
      ? `${who.login} gave ${login}'s Linear link back to the matching`
      : account === null
        ? `${who.login} set ${login} to no Linear account`
        : `${who.login} linked ${login} to a Linear account`,
  );
  // Matched again at once, when the admin asked for it: the row shows what the matching says.
  const relinked = "match" in ask ? await relink(deps, call.web) : null;
  const people = relinked?.doc ?? changed;
  // Whose tickets each person sees follows the link: every page reads again.
  await moveStamp(deps);
  const person = teamOf({ web: call.web, kept, people, linear, why: whyUnlinked(relinked) }).find((one) => one.id === id) ?? selfRow(call, people, linear);
  const answer: LinkLinearResult = { ok: true, person };
  return json(200, answer);
}

/**
 * GET /api/people: the team as the person dropdown lists them, for an admin (Team, step 4). From
 * what is kept: GitHub and Linear are not asked.
 */
async function listPeople(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const [kept, people] = await Promise.all([keptMembers(deps), readPeople(deps)]);
  const answer: PeopleList = {
    people: teamOf({ web: call.web, kept, people, linear: null }).map((one) => ({ id: one.id, login: one.login, name: one.name, role: one.role })),
  };
  return json(200, answer);
}

export const TEAM_ROUTES: readonly WebRoute[] = [
  { method: "GET", path: "/api/settings/team", admin: true, handle: showTeam },
  { method: "GET", path: PEOPLE_PATH, admin: true, handle: listPeople },
  { method: "GET", path: "/api/settings/account", handle: showAccount },
  { method: "POST", path: "/api/people/:id/linear", admin: true, handle: linkLinear },
  ...CLAUDE_TOKEN_ROUTES,
  ...GITHUB_TOKEN_ROUTES,
];
