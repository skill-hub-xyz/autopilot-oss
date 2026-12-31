import { describe, expect, it } from "vitest";
import {
  INSIGHTS_TICKETS_KEY,
  CLAUDE_PLAN_ENV,
  CLAUDE_TOKEN_ROUTE,
  LEDGER_VERSION,
  READ_PLAN_PATH,
  SKILLS_SAID,
  USAGE_ROLLUP_KEY,
  planLimitKey,
  planRollupKey,
  readPlanLimitDoc,
  readUsageRollup,
  readUsageView,
  signSession,
  verifyTaskToken,
  type LimitReading,
  type PeopleList,
  type RowRun,
  type SessionUsage,
  type TeamData,
  type SkillsSettingsData,
  type UsageView,
} from "@autopilot/core";
import type { OrgMember } from "@autopilot/connectors/github";
import type { LinearAssignee, LinearTeamPerson } from "@autopilot/connectors/linear";
import { keepLiveReading } from "../src/plan-limit";
import type { Deps } from "../src/ports";
import { keepUsage, openRun, readAllRollups } from "../src/usage-rollup";
import { CONNECTORS_KEY } from "../src/web/settings/connector-config";
import { SAVE_TRIES, STILL_DELETING } from "../src/web/team/claude-token";
import { viewOf, viewWord } from "../src/web/team/mine";
import { refreshMembers } from "../src/web/team/members";
import { PEOPLE_KEY, type KeptPerson, type PeopleDoc } from "../src/web/team/people";
import { NOW, RUN_KEY, http, httpEvent, madeUpOrg, madeUpTokenSecrets, setup, taggedObjects, teamPortWith, type World } from "./world";

/**
 * Team, step 4: one person dropdown (Me, Everyone, one person) cut on the server; Usage by plan,
 * each person's own and the shared token's; the fresh read of the plan shown, on that person's
 * token; the skills changed only by an admin; and a token saved again while AWS still deletes the
 * last one. GitHub, Linear and Secrets Manager are made up, and so is every token.
 */

const ORIGIN = "https://autopilot.example.com";
const OWNER: OrgMember = { id: 11, login: "org-owner", avatarUrl: null, owner: true };
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
const QA: OrgMember = { id: 13, login: "qa-tester", avatarUrl: null, owner: false };
/** The owner is the account set at install: they stored the shared token then. */
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [OWNER.id] } };

const DEV_LINEAR: LinearAssignee = { id: "lin-dev", name: "Backend Dev" };
const OWNER_LINEAR: LinearAssignee = { id: "lin-owner", name: "Org Owner" };
const LINEAR: LinearTeamPerson[] = [DEV_LINEAR, OWNER_LINEAR].map((one) => ({ ...one, email: null, avatarUrl: null }));

/** A made-up token: the right shape, never real. */
const DEV_TOKEN = "sk-ant-oat01-madeUpDevToken0000000000000000000000000000Ab12";
const PREFIX = "example/autopilot/people/";

const kept = (login: string, linear: LinearAssignee | null): KeptPerson => ({
  login,
  name: null,
  avatarUrl: null,
  linear: linear ? { account: { ...linear, email: null, avatarUrl: null }, how: "admin", by: "org-owner", at: new Date(NOW - 3_600_000).toISOString() } : null,
  lastSignedInAt: null,
});

const PEOPLE: PeopleDoc = { v: 1, people: { [OWNER.id]: kept(OWNER.login, OWNER_LINEAR), [DEV.id]: kept(DEV.login, DEV_LINEAR), [QA.id]: kept(QA.login, null) } };

/** A copy of the function with a team of three: the owner (admin, the shared token's), DEV and QA (members). */
async function team() {
  const org = madeUpOrg({ members: [OWNER, DEV, QA], linear: LINEAR });
  const people = taggedObjects();
  people.saved.set(PEOPLE_KEY, structuredClone(PEOPLE));
  const secrets = madeUpTokenSecrets(PREFIX);
  const connectors = taggedObjects();
  connectors.saved.set(CONNECTORS_KEY, {
    v: 1,
    fields: { "claude-token": { set: true, last4: "Zz99", shown: null, by: OWNER.login, byId: OWNER.id, at: new Date(NOW).toISOString(), checked: true, previous: null, proof: null } },
    webhook: null,
    versions: {},
    test: null,
  });
  const made = setup({ web: WEB_ON, person: null });
  made.deps.ui.team = teamPortWith(people, org, secrets);
  made.deps.ui.connectors = { control: null as never, worker: null, writes: connectors, checks: null as never };
  await refreshMembers(made.deps);
  const bucket = taggedObjects();
  (made.deps.ui as { development: unknown }).development = { writes: bucket };
  return { ...made, people, secrets, bucket };
}

const sessionFor = (as: OrgMember) => signSession({ v: 1, id: as.id, login: as.login, name: null, avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
const call = (deps: Deps, method: string, path: string, as: OrgMember, body?: unknown) =>
  http(
    httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
      origin: ORIGIN,
      host: "control.example.com",
      authorization: `Bearer ${sessionFor(as)}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    }),
    deps,
  );
const bodyOf = <T = Record<string, unknown>>(answer: { body: string }) => JSON.parse(answer.body) as T;
const usageOf = async (deps: Deps, as: OrgMember, view?: string) =>
  readUsageView(bodyOf(await call(deps, "GET", `/api/usage?days=30${view === undefined ? "" : `&view=${view}`}`, as))) as UsageView;

const reading = (share: number, minutesAgo = 5): LimitReading => ({
  at: NOW - minutesAgo * 60_000,
  status: "allowed",
  limiting: "seven_day",
  windows: [
    { name: "five_hour", share: share / 2, resetsAt: NOW + 3_600_000, status: "allowed" },
    { name: "seven_day", share, resetsAt: NOW + 86_400_000, status: "allowed" },
  ],
});

const work = (costUsd: number, limits?: LimitReading[]): SessionUsage => ({
  company: "anthropic",
  step: "work",
  model: "claude-opus-5-5",
  effort: "max",
  costUsd,
  tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
  turns: 3,
  ms: 60_000,
  ...(limits ? { limits } : {}),
});

const DEV_PLAN = { whose: "person" as const, person: DEV.id, login: DEV.login };

describe("whose a screen shows: Me, Everyone, or one person", () => {
  it("gives a member their own, whatever they ask for", async () => {
    const scene = await team();
    for (const asked of [null, "everyone", String(OWNER.id), "not-an-id"]) {
      const view = await viewOf({
        who: { v: 1, id: DEV.id, login: DEV.login, name: null, avatarUrl: null, exp: 0, role: "member" },
        query: new URLSearchParams(asked === null ? "" : `view=${asked}`),
        deps: scene.deps,
      });
      expect(view).toEqual({ everyone: false, linear: DEV_LINEAR.id, login: DEV.login, role: "member", person: null, account: DEV.id });
      expect(viewWord(view)).toEqual({ view: "mine", canSwitch: false, linked: true });
    }
  });

  it("gives an admin one person's exactly as that person's own, or everyone's, when asked", async () => {
    const scene = await team();
    const admin = (asked: string | null) =>
      viewOf({ who: { v: 1, id: OWNER.id, login: OWNER.login, name: null, avatarUrl: null, exp: 0, role: "admin" }, query: new URLSearchParams(asked === null ? "" : `view=${asked}`), deps: scene.deps });
    const theirs = await admin(String(DEV.id));
    expect(theirs).toEqual({ everyone: false, linear: DEV_LINEAR.id, login: DEV.login, role: "admin", person: DEV.id, account: DEV.id });
    expect(viewWord(theirs)).toEqual({ view: "person", canSwitch: true, linked: true, person: DEV.id });
    // One with no Linear account linked: as they see it, only the unassigned tickets.
    expect(await admin(String(QA.id))).toMatchObject({ everyone: false, linear: null, person: QA.id });
    expect(await admin("everyone")).toMatchObject({ everyone: true, person: null });
    // Their own id, or nothing: Me.
    for (const asked of [String(OWNER.id), null, "1e3"]) expect(await admin(asked)).toEqual({ everyone: false, linear: OWNER_LINEAR.id, login: OWNER.login, role: "admin", person: null, account: OWNER.id });
  });

  it("lists the team for an admin's dropdown, and for nobody else", async () => {
    const scene = await team();
    const listed = await call(scene.deps, "GET", "/api/people", OWNER);
    expect(listed.statusCode).toBe(200);
    expect(bodyOf<PeopleList>(listed).people.map((one) => [one.id, one.login, one.role])).toEqual([
      [OWNER.id, OWNER.login, "admin"],
      [DEV.id, DEV.login, "member"],
      [QA.id, QA.login, "member"],
    ]);
    expect((await call(scene.deps, "GET", "/api/people", DEV)).statusCode).toBe(403);
  });
});

describe("Usage, plan by plan", () => {
  it("keeps a run's use and readings with the plan it used, and the shared plan's apart", async () => {
    const scene = await team();
    await openRun(scene.deps, "aaaaaaaaaaaa", undefined, DEV_PLAN);
    await keepUsage(scene.deps, "aaaaaaaaaaaa", [work(2, [reading(0.3)])], { ticket: "ENG-1", repo: "example-org/backend", waits: [], plan: DEV_PLAN });
    await keepLiveReading(scene.deps, "aaaaaaaaaaaa", reading(0.35, 1), "ENG-1", DEV.id);
    const theirs = readUsageRollup(scene.bucket.saved.get(planRollupKey(DEV.id)))!;
    expect(theirs.days.reduce((sum, day) => sum + (day.runs.anthropic ?? 0), 0)).toBe(1);
    // A person's own plan begins at the ledger's version: nothing of it is rebuilt.
    expect(theirs.ledgerVersion).toBe(LEDGER_VERSION);
    expect(readPlanLimitDoc(scene.bucket.saved.get(planLimitKey(DEV.id)))!.latest!.at).toBe(NOW - 60_000);
    // Nothing went to the shared plan's.
    expect(scene.bucket.saved.has(USAGE_ROLLUP_KEY)).toBe(false);
    expect(scene.bucket.saved.has(planLimitKey("shared"))).toBe(false);
  });

  it("keeps what was recorded before teams as the shared token's plan: counted once, lost nowhere", async () => {
    const scene = await team();
    // From before: a run with no plan named, in the documents that were the only ones.
    await keepUsage(scene.deps, "bbbbbbbbbbbb", [work(3)], { ticket: "ENG-2", repo: "example-org/web", waits: [] });
    expect(planRollupKey("shared")).toBe(USAGE_ROLLUP_KEY);
    await keepUsage(scene.deps, "aaaaaaaaaaaa", [work(2)], { ticket: "ENG-1", repo: "example-org/backend", waits: [], plan: DEV_PLAN });
    const all = await readAllRollups(scene.deps, [OWNER.id, DEV.id, QA.id]);
    expect([...all.keys()]).toEqual(["shared", DEV.id]);
    const everyone = await usageOf(scene.deps, OWNER, "everyone");
    expect(everyone.shown?.plans?.map((row) => [row.plan, row.runs, row.costUsd])).toEqual([
      ["shared", 1, 3],
      [DEV.id, 1, 2],
    ]);
    const claude = everyone.page!.companies.find((one) => one.company === "anthropic")!;
    expect([claude.runs, claude.costUsd]).toEqual([2, 5]);
    // The admin's own page, on the shared token: what it always showed.
    const own = await usageOf(scene.deps, OWNER);
    expect(own.shown).toMatchObject({ view: "mine", plan: { whose: "shared" }, codex: "whole" });
    expect(own.page!.companies.find((one) => one.company === "anthropic")!.costUsd).toBe(3);
  });

  it("shows each person their own plan, an admin anyone's, and a member nobody else's", async () => {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    await keepUsage(scene.deps, "aaaaaaaaaaaa", [work(2, [reading(0.3)])], { ticket: "ENG-1", repo: "example-org/backend", waits: [], plan: DEV_PLAN });
    await keepLiveReading(scene.deps, "aaaaaaaaaaaa", reading(0.3), "ENG-1", DEV.id);
    await keepUsage(scene.deps, "bbbbbbbbbbbb", [work(3)], { ticket: "ENG-2", repo: "example-org/web", waits: [] });
    const mine = await usageOf(scene.deps, DEV);
    expect(mine.shown).toMatchObject({ view: "mine", canSwitch: false, person: { id: DEV.id }, plan: { whose: "person", person: DEV.id }, codex: "own" });
    expect(mine.page!.companies.find((one) => one.company === "anthropic")!.costUsd).toBe(2);
    expect(mine.limit.reading?.windows.find((one) => one.name === "seven_day")?.share).toBe(0.3);
    // A member's ask for another's, or everyone's, is their own page.
    for (const asked of ["everyone", String(OWNER.id)]) expect((await usageOf(scene.deps, DEV, asked)).shown).toEqual(mine.shown);
    // An admin on DEV's: what DEV sees.
    const theirs = await usageOf(scene.deps, OWNER, String(DEV.id));
    expect(theirs.shown).toMatchObject({ view: "person", canSwitch: true, plan: { whose: "person", person: DEV.id }, codex: "own" });
    expect(theirs.page).toEqual(mine.page);
    // QA has no token of their own, and the shared one is the owner's: no plan to show.
    expect((await usageOf(scene.deps, QA)).shown?.plan).toEqual({ whose: "none", person: QA.id });
    expect((await usageOf(scene.deps, OWNER, String(QA.id))).shown?.plan).toEqual({ whose: "none", person: QA.id });
  });

  it("says a plan's sums that do not read could not be read: on its own page, and on Everyone's, never dropped from the totals", async () => {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    await keepUsage(scene.deps, "aaaaaaaaaaaa", [work(2)], { ticket: "ENG-1", repo: "example-org/backend", waits: [], plan: DEV_PLAN });
    await keepUsage(scene.deps, "bbbbbbbbbbbb", [work(3)], { ticket: "ENG-2", repo: "example-org/web", waits: [] });
    scene.bucket.saved.set(planRollupKey(DEV.id), { v: 2, held: "by a later version" });
    expect((await usageOf(scene.deps, DEV)).page).toBeNull();
    expect((await usageOf(scene.deps, OWNER, String(DEV.id))).page).toBeNull();
    expect((await usageOf(scene.deps, OWNER, "everyone")).page).toBeNull();
    // The admin's own page on the shared token shows Codex's team-wide use, which needs every plan's.
    expect((await usageOf(scene.deps, OWNER)).page).toBeNull();
    // Settings, Team: each person's numbers are not read, rather than a month of nothing.
    const answer = bodyOf<TeamData>(await call(scene.deps, "GET", "/api/settings/team", OWNER));
    expect(answer.numbers ?? null).toBeNull();
  });
});

describe("each person's use and runs, by the one rule", () => {
  const ran = (runId: string, sentBy: string | null): RowRun => ({
    runId,
    rev: 1,
    kind: "code",
    startedAt: NOW - 3_600_000,
    endedAt: NOW - 1_800_000,
    lostAt: null,
    repo: "example-org/backend",
    model: null,
    effort: null,
    sentBy,
    sentAt: NOW - 3_600_000,
    reason: null,
    note: null,
    stoppedBy: null,
    pr: null,
    steps: true,
    stretches: [],
    reviews: [],
    marks: { testsCaught: 0, testsFixed: 0, testsLeft: 0, checksFailed: 0, checksFixed: 0, checksLeft: 0 },
    asked: { questions: 0, sentBack: 0 },
    approvals: [],
    cost: null,
    costDay: null,
    limitHours: 0,
  });
  /**
   * ENG-1 is DEV's by its assignee, though the owner sent it; ENG-2 is QA's, unassigned and sent by
   * them; ENG-4 is the owner's, unassigned and sent by nobody, created by them; ENG-3 is nobody's,
   * its creator not in the team.
   */
  const ROWS = {
    v: 1,
    rows: [
      { key: "ENG-1", title: null, runs: [ran("aaaaaaaaaaaa", OWNER.login)], merges: [], dropped: null, at: NOW, assignee: DEV_LINEAR.id },
      { key: "ENG-2", title: null, runs: [ran("bbbbbbbbbbbb", QA.login)], merges: [], dropped: null, at: NOW, assignee: null },
      { key: "ENG-3", title: null, runs: [ran("cccccccccccc", null)], merges: [], dropped: null, at: NOW, assignee: null, creator: "lin-someone-else" },
      { key: "ENG-4", title: null, runs: [ran("dddddddddddd", null)], merges: [], dropped: null, at: NOW, assignee: null, creator: OWNER_LINEAR.id },
    ],
  };

  async function scene() {
    const made = await team();
    made.bucket.saved.set(INSIGHTS_TICKETS_KEY, structuredClone(ROWS));
    await keepUsage(made.deps, "aaaaaaaaaaaa", [work(2)], { ticket: "ENG-1", repo: "example-org/backend", waits: [], plan: DEV_PLAN });
    await keepUsage(made.deps, "bbbbbbbbbbbb", [work(3)], { ticket: "ENG-2", repo: "example-org/web", waits: [] });
    await keepUsage(made.deps, "cccccccccccc", [work(1)], { ticket: "ENG-3", repo: "example-org/web", waits: [] });
    await keepUsage(made.deps, "dddddddddddd", [work(4)], { ticket: "ENG-4", repo: "example-org/web", waits: [] });
    return made;
  }

  it("gives an admin's Everyone a row for each person with their money, and one for what is nobody's", async () => {
    const made = await scene();
    const everyone = await usageOf(made.deps, OWNER, "everyone");
    expect(everyone.people!.money).toBe(true);
    expect(everyone.people!.people.map((one) => [one.login, one.runs, one.claude?.subscription ?? null])).toEqual([
      [DEV.login, 1, 2],
      [OWNER.login, 1, 4],
      [QA.login, 1, 3],
      [null, 1, 1],
    ]);
  });

  it("gives a member their own runs alone, never another person's or their money, whatever they ask for", async () => {
    const made = await scene();
    const mine = await usageOf(made.deps, DEV);
    expect(mine.people!.people.map((one) => [one.login, one.runs, one.claude?.subscription ?? null])).toEqual([[DEV.login, 1, 2]]);
    for (const asked of ["everyone", String(QA.id)]) expect((await usageOf(made.deps, DEV, asked)).people).toEqual(mine.people);
    // QA's own page: their ticket's run on the shared plan is theirs.
    expect((await usageOf(made.deps, QA)).people!.people.map((one) => [one.login, one.runs])).toEqual([[QA.login, 1]]);
    // An admin on QA's: what QA sees.
    expect((await usageOf(made.deps, OWNER, String(QA.id))).people).toEqual((await usageOf(made.deps, QA)).people);
  });

  it("shows no one's use when a plan's kept readings do not read, rather than that plan's week as empty", async () => {
    const made = await scene();
    made.bucket.saved.set(planLimitKey(DEV.id), { v: 2, held: "by a later version" });
    const everyone = await usageOf(made.deps, OWNER, "everyone");
    expect(everyone.people).toBeUndefined();
    // The rest of the page shows.
    expect(everyone.page).not.toBeNull();
    expect(made.deps.recent.list().some((one) => one.outcome.includes("each person's use could not be read"))).toBe(true);
  });

  it("says when an admin picks someone not in the team, in place of their own page", async () => {
    const made = await scene();
    const picked = await usageOf(made.deps, OWNER, "999999");
    expect(picked.shown).toMatchObject({ view: "person", notInTeam: true });
  });

  it("counts Settings, Team's runs this week by the one rule", async () => {
    const made = await scene();
    const answer = bodyOf<TeamData>(await call(made.deps, "GET", "/api/settings/team", OWNER));
    expect([OWNER, DEV, QA].map((one) => answer.numbers?.[String(one.id)]?.runsWeek)).toEqual([1, 1, 1]);
  });
});

describe("the fresh read of the plan shown", () => {
  it("reads a person's own plan on their own token, given only through its task token", async () => {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    const started = await call(scene.deps, "POST", READ_PLAN_PATH, DEV, {});
    expect(bodyOf(started)).toEqual({ started: true, why: "started" });
    const environment = scene.launches.at(-1)!.environment;
    expect(environment[CLAUDE_PLAN_ENV]).toBe(`person:${DEV.id}:${DEV.login}`);
    const token = environment.AUTOPILOT_RUN_TOKEN!;
    expect(verifyTaskToken(token, RUN_KEY, NOW / 1000)).toMatchObject({ kind: "plan-read", person: DEV.id });
    expect(JSON.stringify(environment)).not.toContain(DEV_TOKEN);
    const given = await http(httpEvent("POST", CLAUDE_TOKEN_ROUTE, "{}", { authorization: `Bearer ${token}` }), scene.deps);
    expect([given.statusCode, bodyOf(given)]).toEqual([200, { token: DEV_TOKEN }]);
    // The read is DEV's plan's: the shared plan's status is untouched.
    expect((await usageOf(scene.deps, DEV)).limit.fresh.state).toBe("reading");
    expect((await usageOf(scene.deps, OWNER)).limit.fresh.state).toBe("idle");
  });

  it("reads one person's plan when an admin asks on their page, and the shared one on the admin's own", async () => {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    await call(scene.deps, "POST", `${READ_PLAN_PATH}?view=${DEV.id}`, OWNER, {});
    expect(scene.launches.at(-1)!.environment[CLAUDE_PLAN_ENV]).toBe(`person:${DEV.id}:${DEV.login}`);
    await call(scene.deps, "POST", READ_PLAN_PATH, OWNER, {});
    const shared = scene.launches.at(-1)!.environment;
    expect(shared[CLAUDE_PLAN_ENV]).toBeUndefined();
    expect(verifyTaskToken(shared.AUTOPILOT_RUN_TOKEN!, RUN_KEY, NOW / 1000)).not.toHaveProperty("person");
  });

  it("starts nothing for a person with no token of their own and no right to the shared one, and says why", async () => {
    const scene = await team();
    const asked = await call(scene.deps, "POST", READ_PLAN_PATH, QA, {});
    expect(bodyOf(asked)).toEqual({ started: false, why: "no_token" });
    expect(scene.launches).toHaveLength(0);
  });
});

describe("the skills, changed only by an admin", () => {
  it("are read by a member, who may change nothing of them", async () => {
    const scene = await team();
    // Kept in the bucket, as an install keeps them.
    (scene.deps.ui as { objects: unknown }).objects = taggedObjects();
    const read = await call(scene.deps, "GET", "/api/settings/skills", DEV);
    expect(read.statusCode).toBe(200);
    expect(bodyOf<SkillsSettingsData>(read)).toMatchObject({ canSave: false, whyNot: SKILLS_SAID.adminsOnly });
    const put = await call(scene.deps, "PUT", "/api/settings/skills", DEV, { repo: "example-org/backend", settings: {} });
    expect(put.statusCode).toBe(403);
    expect((await call(scene.deps, "POST", "/api/settings/skills/imported/ap-extra/remove", DEV, {})).statusCode).toBe(403);
    expect(bodyOf<SkillsSettingsData>(await call(scene.deps, "GET", "/api/settings/skills", OWNER)).whyNot).not.toBe(SKILLS_SAID.adminsOnly);
  });
});

describe("a token saved while AWS still deletes the last one", () => {
  const deleting = () => Object.assign(new Error("You can't create this secret because a secret with this name is already scheduled for deletion."), { name: "InvalidRequestException" });

  it("is tried again a few times with short waits, and kept once AWS lets it", async () => {
    const scene = await team();
    const put = scene.secrets.put;
    let refusals = 2;
    scene.secrets.put = async (name, text, description) => {
      if (refusals-- > 0) throw deleting();
      await put(name, text, description);
    };
    const waits: number[] = [];
    scene.deps.sleep = async (ms) => {
      waits.push(ms);
    };
    const saved = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    expect(saved.statusCode).toBe(200);
    expect(waits).toHaveLength(2);
    expect(waits.every((ms) => ms > 0 && ms <= 5_000)).toBe(true);
    expect(scene.secrets.held.get(`${PREFIX}${DEV.id}`)).toContain(DEV_TOKEN);
  });

  it("says so plainly when AWS still has it after every try, and keeps nothing", async () => {
    const scene = await team();
    let tries = 0;
    scene.secrets.put = async () => {
      tries++;
      throw deleting();
    };
    const refused = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    expect([refused.statusCode, bodyOf(refused)]).toEqual([409, { error: STILL_DELETING }]);
    expect(tries).toBe(SAVE_TRIES);
    expect(scene.secrets.held.size).toBe(0);
    expect(refused.body).not.toContain(DEV_TOKEN);
  });
});
