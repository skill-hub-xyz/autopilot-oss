import { describe, expect, it } from "vitest";
import {
  CLAUDE_PLAN_ENV,
  CLAUDE_TOKEN_ROUTE,
  OWN_TOKEN_BUSY,
  OWN_TOKEN_NOT_ALLOWED,
  OWN_TOKEN_REFUSED,
  TOKEN_WELCOME_DISMISS_PATH,
  claudePlanOfSetting,
  claudePlanSetting,
  readRunRecord,
  runRecordKey,
  runStarted,
  signRunToken,
  signSession,
  verifyRunToken,
  verifyTaskToken,
  type RunClaims,
  signTaskToken,
  type AccountData,
  type CodeClaims,
  type HeldWord,
  type HomeScreen,
  type RunOwner,
} from "@autopilot/core";
import type { OrgMember } from "@autopilot/connectors/github";
import type { LinearAssignee, LinearTeamPerson } from "@autopilot/connectors/linear";
import { peopleSecretPrefix } from "../src/config";
import { handle } from "../src/handler";
import * as say from "../src/messages";
import { HELD_KEY, LOOK_EVERY_MS, heldListOf, heldWords, letGoHeld } from "../src/held";
import type { Deps, StartJob } from "../src/ports";
import type { StartOutcome } from "../src/start";
import { CONNECTORS_KEY } from "../src/web/settings/connector-config";
import { PERMISSION_KEEP_MS, SAVED_LINE_MS, chooseClaudeToken, readyForToken, tokenWelcome } from "../src/web/team/claude-token";
import { LEASE_MARGIN_MS, LEASE_MS } from "../src/web/team/github-token";
import { refreshMembers } from "../src/web/team/members";
import { STAMP_KEY } from "../src/stamp";
import { PEOPLE_KEY, type KeptPerson, type PeopleDoc } from "../src/web/team/people";
import { BASE, ISSUE, ISSUE_ID, NOW, RUN_KEY, http, httpEvent, madeUpOrg, madeUpTokenSecrets, setup, taggedObjects, teamPortWith, type World } from "./world";

/**
 * Team, step 3: each person's own Claude token. A run uses its person's own; the shared token in
 * Settings, Connectors only for its owner and for runs with no person; otherwise the run waits,
 * and starts by itself once the token is there. No value ever leaves the save: not in an answer,
 * a note, a record or a task's settings. Secrets Manager, Linear and GitHub are made up; every
 * token here is made up.
 */

const ORIGIN = "https://autopilot.example.com";
const OWNER: OrgMember = { id: 11, login: "org-owner", avatarUrl: null, owner: true };
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
const QA: OrgMember = { id: 13, login: "qa-tester", avatarUrl: null, owner: false };
/** The owner is the account set at install too: they stored the shared token then. */
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [OWNER.id] } };

const DEV_LINEAR: LinearAssignee = { id: "lin-dev", name: "Backend Dev" };
const QA_LINEAR: LinearAssignee = { id: "lin-qa", name: "Qa Tester" };
const OWNER_LINEAR: LinearAssignee = { id: "lin-owner", name: "Org Owner" };
const LINEAR: LinearTeamPerson[] = [DEV_LINEAR, QA_LINEAR, OWNER_LINEAR].map((one) => ({ ...one, email: null, avatarUrl: null }));

/** Made-up tokens: the right shape, never real. */
const DEV_TOKEN = "sk-ant-oat01-madeUpDevToken0000000000000000000000000000Ab12";
const QA_TOKEN = "sk-ant-oat01-madeUpQaToken11111111111111111111111111111111Cd34";
const PREFIX = "example/autopilot/people/";

const kept = (login: string, linear: LinearAssignee | null): KeptPerson => ({
  login,
  name: null,
  avatarUrl: null,
  linear: linear ? { account: { ...linear, email: null, avatarUrl: null }, how: "self", by: null, at: new Date(NOW - 3_600_000).toISOString() } : null,
  lastSignedInAt: null,
});

const PEOPLE: PeopleDoc = {
  v: 1,
  people: {
    [OWNER.id]: kept(OWNER.login, OWNER_LINEAR),
    [DEV.id]: kept(DEV.login, DEV_LINEAR),
    [QA.id]: kept(QA.login, QA_LINEAR),
  },
};

const startJob = (): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId: "delivery-1",
  baseUrl: BASE,
  receivedAt: NOW,
});

/** A copy of the function with a team of three, the people's secrets made up, and ENG-42 assigned to `assignee`. */
async function team(assignee: LinearAssignee | null = DEV_LINEAR, change: Partial<World> = {}) {
  const org = madeUpOrg({ members: [OWNER, DEV, QA], linear: LINEAR });
  const people = taggedObjects();
  people.saved.set(PEOPLE_KEY, structuredClone(PEOPLE));
  const secrets = madeUpTokenSecrets(PREFIX);
  const connectors = taggedObjects();
  const made = setup({ web: WEB_ON, person: null, issue: { ...structuredClone(ISSUE), assignee }, ...change });
  made.deps.ui.team = teamPortWith(people, org, secrets);
  made.deps.ui.connectors = { ...fakeConnectors(), writes: connectors };
  await refreshMembers(made.deps);
  // Where each run's own record is kept.
  const records = taggedObjects();
  (made.deps.ui as { development: unknown }).development = { writes: records };
  const ops = made.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
  const held = () => heldListOf(ops.saved.get(HELD_KEY)).tickets;
  return { ...made, people, secrets, connectors, held, records };
}

/** Only the record of Settings, Connectors is read here: nothing else of the port is. */
const fakeConnectors = (): Deps["ui"]["connectors"] => ({ control: null as never, worker: null, writes: null, checks: null as never });

/** The shared token in Settings, Connectors, saved by `by` (and, since Team, with their GitHub id). */
function sharedSavedBy(connectors: ReturnType<typeof taggedObjects>, by: { login: string; id?: number } | null) {
  const record = by === null
    ? { set: false, last4: null, shown: null, by: "org-owner", at: new Date(NOW).toISOString(), checked: true, previous: null, proof: null }
    : { set: true, last4: "Zz99", shown: null, by: by.login, at: new Date(NOW).toISOString(), checked: true, previous: null, proof: null, ...(by.id === undefined ? {} : { byId: by.id }) };
  connectors.saved.set(CONNECTORS_KEY, { v: 1, fields: { "claude-token": record }, webhook: null, versions: {}, test: null });
}

const ownerOf = (member: OrgMember, linear: LinearAssignee): RunOwner => ({ linear: linear.id, person: member.id, login: member.login });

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
/** What a run token the function signed says. */
const claimsOf = (token: string): RunClaims | null => verifyRunToken(token, RUN_KEY, NOW / 1000);
const withoutPerson = (claims: RunClaims): RunClaims => {
  const { person: _gone, ...rest } = claims;
  return rest as RunClaims;
};
const run = async (deps: Deps) => (await handle(startJob(), deps)) as StartOutcome;

/** Everything a copy of the function keeps or answers, as text: no token may be in any of it. */
function everythingKept(scene: Awaited<ReturnType<typeof team>>, answers: readonly string[] = []): string {
  const ops = scene.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
  return JSON.stringify({
    people: [...scene.people.saved.entries()],
    records: [...scene.records.saved.entries()],
    ops: [...ops.saved.entries()],
    connectors: [...scene.connectors.saved.entries()],
    notes: scene.deps.recent.list(),
    launches: scene.launches,
    comments: scene.comments,
    answers,
  });
}

describe("which Claude token a run uses", () => {
  it("is the shared one for a run with no person: an unassigned ticket, or one nobody in Autopilot is linked to", async () => {
    const { deps } = await team();
    expect(await chooseClaudeToken(deps, null)).toEqual({ use: "shared", plan: { whose: "shared" } });
    expect(await chooseClaudeToken(deps, { linear: "lin-else", person: null, login: null })).toEqual({ use: "shared", plan: { whose: "shared" } });
  });

  it("is the person's own when they saved one, named by its secret, whoever the shared one is", async () => {
    const { deps, connectors } = await team();
    expect((await call(deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN })).statusCode).toBe(200);
    sharedSavedBy(connectors, { login: DEV.login, id: DEV.id });
    expect(await chooseClaudeToken(deps, ownerOf(DEV, DEV_LINEAR))).toEqual({
      use: "own",
      plan: { whose: "person", person: DEV.id, login: DEV.login },
      kind: "subscription",
    });
  });

  it("is the shared one for the person who saved it in Settings, Connectors, by GitHub id or, from before, by login", async () => {
    const scene = await team();
    sharedSavedBy(scene.connectors, { login: DEV.login, id: DEV.id });
    expect((await chooseClaudeToken(scene.deps, ownerOf(DEV, DEV_LINEAR))).use).toBe("shared");
    expect((await chooseClaudeToken(scene.deps, ownerOf(QA, QA_LINEAR))).use).toBe("none");
    sharedSavedBy(scene.connectors, { login: "Backend-Dev" });
    expect((await chooseClaudeToken(scene.deps, ownerOf(DEV, DEV_LINEAR))).use).toBe("shared");
    // The one set at install is no longer theirs once another saved it.
    expect((await chooseClaudeToken(scene.deps, ownerOf(OWNER, OWNER_LINEAR))).use).toBe("none");
  });

  it("keeps an install of one person as it was: the token stored at install runs the accounts set at install", async () => {
    const { deps } = await team();
    expect(await chooseClaudeToken(deps, ownerOf(OWNER, OWNER_LINEAR))).toEqual({ use: "shared", plan: { whose: "shared" } });
    expect(await chooseClaudeToken(deps, ownerOf(DEV, DEV_LINEAR))).toEqual({ use: "none", person: DEV.id, login: DEV.login });
  });

  it("is nobody's once the shared one was taken out", async () => {
    const scene = await team();
    sharedSavedBy(scene.connectors, null);
    expect((await chooseClaudeToken(scene.deps, ownerOf(OWNER, OWNER_LINEAR))).use).toBe("none");
  });

  it("runs everyone on the shared one where the install cannot keep personal tokens, and asks AWS once a while", async () => {
    const scene = await team();
    scene.secrets.denied = true;
    expect(await chooseClaudeToken(scene.deps, ownerOf(DEV, DEV_LINEAR))).toEqual({ use: "shared", plan: { whose: "shared" } });
    expect(await chooseClaudeToken(scene.deps, ownerOf(QA, QA_LINEAR))).toEqual({ use: "shared", plan: { whose: "shared" } });
    expect(scene.secrets.calls).toEqual([`describe ${PREFIX}${DEV.id}`]);
    expect([...(await readyForToken(scene.deps, [DEV.id, QA.id]))].sort()).toEqual([DEV.id, QA.id]);
    // Once the change is applied, it is seen within minutes.
    scene.secrets.denied = false;
    const at = NOW + PERMISSION_KEEP_MS + 1;
    scene.deps.now = () => at;
    expect((await chooseClaudeToken(scene.deps, ownerOf(DEV, DEV_LINEAR))).use).toBe("none");
    // No place for them at all: the same.
    scene.deps.ui.team = teamPortWith(scene.people, null, null);
    expect((await chooseClaudeToken(scene.deps, ownerOf(DEV, DEV_LINEAR))).use).toBe("shared");
  });

  it("keeps the people's secrets beside the worker's, or where the install says", () => {
    expect(peopleSecretPrefix({ workerSecretId: "autopilot/worker" })).toBe("autopilot/people/");
    expect(peopleSecretPrefix({ workerSecretId: "team/autopilot/worker" })).toBe("team/autopilot/people/");
    expect(peopleSecretPrefix({ workerSecretId: "autopilot-worker" })).toBe("autopilot-worker-people/");
    expect(peopleSecretPrefix({ workerSecretId: "arn:aws:secretsmanager:us-east-1:111111111111:secret:autopilot/worker-AbCdEf" })).toBeNull();
    expect(peopleSecretPrefix({ workerSecretId: "autopilot/worker", peopleSecretPrefix: "elsewhere/tokens" })).toBe("elsewhere/tokens/");
    expect(peopleSecretPrefix({})).toBeNull();
  });

  it("reads whose plan from a task's setting and back, and nothing else", () => {
    for (const plan of [{ whose: "shared" }, { whose: "person", person: 12, login: "backend-dev" }, { whose: "person", person: 12, login: null }] as const) {
      expect(claudePlanOfSetting(claudePlanSetting(plan))).toEqual(plan);
    }
    expect(claudePlanOfSetting("person:abc:x")).toBeNull();
    expect(claudePlanOfSetting(undefined)).toBeNull();
  });

  it("is kept on the run's record, and a record from before reads without it", () => {
    const plan = { whose: "person", person: 12, login: "backend-dev" } as const;
    const record = runStarted("aaaaaaaaaaaa", NOW, "subscription", { ticket: "ENG-1", kind: "code", repos: [], model: null, effort: null, sentBy: null, sentAt: null, plan });
    expect(readRunRecord(JSON.parse(JSON.stringify(record)), "aaaaaaaaaaaa")?.plan).toEqual(plan);
    const { plan: _gone, ...before } = record;
    expect(readRunRecord(before, "aaaaaaaaaaaa")?.plan).toBeNull();
  });
});

describe("a run on the ticket of a person with no token", () => {
  it("waits as Needs a Claude token, says so once on the ticket, and starts nothing", async () => {
    const scene = await team();
    const outcome = await run(scene.deps);
    expect(outcome.outcome).toBe("rejected");
    expect(scene.launches).toEqual([]);
    expect(scene.held()).toHaveLength(1);
    expect(scene.held()[0]).toMatchObject({ key: "ENG-42", turn: "token", token: { person: DEV.id, login: DEV.login } });
    const word: HeldWord | undefined = heldWords(scene.held()).get("ENG-42");
    expect(word).toMatchObject({ turn: "token", token: { login: DEV.login }, blockers: [] });
    const said = scene.comments.filter((one) => one.includes("Claude token"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("assigned to backend-dev use their own Claude plan");
    // Labelled again meanwhile: still held, and said only once.
    await run(scene.deps);
    expect(scene.comments.filter((one) => one.includes("Claude token"))).toHaveLength(1);
    expect(scene.launches).toEqual([]);
  });

  it("cannot be started anyway: nothing could run it", async () => {
    const scene = await team();
    await run(scene.deps);
    const anyway = await call(scene.deps, "POST", "/api/features/ENG-42/start-anyway", OWNER, {});
    expect([anyway.statusCode, bodyOf(anyway)]).toEqual([409, { error: "it waits for a Claude token" }]);
    expect(scene.launches).toEqual([]);
  });

  it("starts by itself once they add their token, on their own plan, with the person in its run token and never the value in its settings", async () => {
    const scene = await team();
    await run(scene.deps);
    // Before the token: the tick keeps it.
    await letGoHeld(scene.deps);
    expect(scene.launches).toEqual([]);
    const saved = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    expect(bodyOf(saved)).toEqual({ said: "Saved. Your runs use it from now on, and any waiting for it start within a minute. Test it to prove it." });
    expect(scene.secrets.held.get(`${PREFIX}${DEV.id}`)).toBe(JSON.stringify({ CLAUDE_CODE_OAUTH_TOKEN: DEV_TOKEN }));
    const at = NOW + LOOK_EVERY_MS;
    scene.deps.now = () => at;
    expect(await letGoHeld(scene.deps)).toBe("held tickets: started ENG-42");
    expect(scene.held()[0]?.released?.why).toBe("backend-dev has a Claude token now");
    // The tick hands the start to a copy of the function, as any start.
    expect(scene.jobs).toHaveLength(1);
    expect((await handle(scene.jobs[0], scene.deps)) as StartOutcome).toMatchObject({ outcome: "started" });
    expect(scene.launches).toHaveLength(1);
    const environment = scene.launches[0]!.environment;
    expect(environment[CLAUDE_PLAN_ENV]).toBe(`person:${DEV.id}:${DEV.login}`);
    // The person is in the signed run token, with which the worker asks for their token; the task
    // is told nothing of where it is kept.
    expect(claimsOf(environment.AUTOPILOT_RUN_TOKEN!)?.person).toBe(DEV.id);
    expect(JSON.stringify(environment)).not.toContain(PREFIX);
    const runId = environment.AUTOPILOT_RUN_ID!;
    expect(readRunRecord(scene.records.saved.get(runRecordKey(runId)), runId)?.plan).toEqual({ whose: "person", person: DEV.id, login: DEV.login });
    expect(everythingKept(scene, [saved.body])).not.toContain(DEV_TOKEN);
    expect(everythingKept(scene)).not.toContain(DEV_TOKEN.slice(13, 40));
  });

  it("keeps who sent it and when, though it waited a day for their token", async () => {
    const scene = await team();
    // The ticket's pick, as a Send by another member kept it and marked it as the label went on.
    const picks = taggedObjects();
    const at = new Date(NOW).toISOString();
    picks.saved.set("config/claude/ENG-42.json", { v: 1, model: "claude-opus-5-6", effort: "max", by: QA.login, at, sent: { by: QA.login, at, run: null } });
    scene.deps.ui.objects = {
      ...picks,
      getJson: async (key) => structuredClone(picks.saved.get(key) ?? null),
      putJson: async (key, value) => void picks.saved.set(key, structuredClone(value)),
      uploadUrl: async () => "",
      downloadUrl: async () => "",
    };
    expect((await run(scene.deps)).outcome).toBe("rejected");
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    const later = NOW + 21 * 3_600_000;
    scene.deps.now = () => later;
    expect(await letGoHeld(scene.deps)).toBe("held tickets: started ENG-42");
    expect((await handle(scene.jobs[0], scene.deps)) as StartOutcome).toMatchObject({ outcome: "started" });
    const runId = scene.launches[0]!.environment.AUTOPILOT_RUN_ID!;
    expect(readRunRecord(scene.records.saved.get(runRecordKey(runId)), runId)).toMatchObject({ sentBy: QA.login, sentAt: NOW, startedAt: later });
  });

  it("starts at once for the shared token's owner, naming no person", async () => {
    const scene = await team(OWNER_LINEAR);
    expect((await run(scene.deps)).outcome).toBe("started");
    expect(scene.launches[0]!.environment[CLAUDE_PLAN_ENV]).toBe("shared");
    expect(claimsOf(scene.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!)?.person).toBeUndefined();
  });
});

describe("a worker's request for its person's own token", () => {
  /** DEV's run started on their own token, and QA's token kept too. */
  async function started() {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    await call(scene.deps, "POST", "/api/settings/account/claude-token", QA, { value: QA_TOKEN });
    expect((await run(scene.deps)).outcome).toBe("started");
    const runToken = scene.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
    const ask = async (token: string) => {
      const answer = await http(httpEvent("POST", CLAUDE_TOKEN_ROUTE, "{}", { authorization: `Bearer ${token}` }), scene.deps);
      return { status: answer.statusCode, body: bodyOf(answer), raw: answer.body };
    };
    return { ...scene, runToken, ask, claims: claimsOf(runToken)! };
  }

  it("answers the run's own person's token, and notes that without the value", async () => {
    const scene = await started();
    const answer = await scene.ask(scene.runToken);
    expect([answer.status, answer.body]).toEqual([200, { token: DEV_TOKEN }]);
    expect(scene.secrets.calls.filter((one) => one.startsWith("read"))).toEqual([`read ${PREFIX}${DEV.id}`]);
    expect(scene.deps.recent.list().some((note) => note.outcome.includes("was given its person's own Claude token"))).toBe(true);
    // The answer is the one place it leaves: no note, record or comment has it.
    expect(everythingKept(scene)).not.toContain(DEV_TOKEN);
  });

  it("gives a run nobody else's: the person is in its signed token, and a run that names none gets nothing", async () => {
    const scene = await started();
    const shared = signRunToken(withoutPerson(scene.claims), RUN_KEY);
    expect(await scene.ask(shared)).toMatchObject({ status: 409, body: { error: "this run uses the shared token" } });
    // Only a token the function signed for QA's run would get QA's.
    const qa = signRunToken({ ...scene.claims, person: QA.id }, RUN_KEY);
    expect((await scene.ask(qa)).body).toEqual({ token: QA_TOKEN });
    // A person that is not one makes no token either.
    for (const person of [-1, 1.5, "12"]) expect((await scene.ask(signRunToken({ ...scene.claims, person } as never, RUN_KEY))).status).toBe(401);
    // A token changed by hand to name another person is no token.
    const [payload] = scene.runToken.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ ...scene.claims, person: QA.id })).toString("base64url");
    for (const forged of [`${forgedPayload}.${scene.runToken.split(".")[1]}`, `${payload}.${"A".repeat(43)}`, "not-a-token"]) {
      const answer = await scene.ask(forged);
      expect(answer.status).toBe(401);
      expect(answer.raw).not.toContain(QA_TOKEN);
      expect(answer.raw).not.toContain(DEV_TOKEN);
    }
  });

  it("gives a run that has ended nothing", async () => {
    const scene = await started();
    scene.comments.push(say.resultComment(scene.claims as CodeClaims, { status: "no_changes", summary: "Nothing to change." }));
    const answer = await scene.ask(scene.runToken);
    expect([answer.status, answer.body]).toEqual([409, { error: "this run has ended" }]);
    expect(scene.secrets.calls.filter((one) => one.startsWith("read"))).toEqual([]);
  });

  it("says why when the token is gone or the install may not read it, and never falls back", async () => {
    const scene = await started();
    scene.secrets.held.delete(`${PREFIX}${DEV.id}`);
    expect(await scene.ask(scene.runToken)).toMatchObject({ status: 404, body: { error: "no Claude token is kept for this person" } });
    scene.secrets.held.set(`${PREFIX}${DEV.id}`, "not json");
    expect(await scene.ask(scene.runToken)).toMatchObject({ status: 409, body: { error: "the kept Claude token is not one" } });
    scene.secrets.denied = true;
    expect(await scene.ask(scene.runToken)).toMatchObject({ status: 409, body: { error: "the install cannot read personal tokens yet" } });
  });

  it("answers a test of a person's own token while it is theirs and running, and no other task", async () => {
    const scene = await started();
    await call(scene.deps, "POST", "/api/settings/account/claude-token/test", DEV, {});
    const testToken = scene.launches.at(-1)!.environment.AUTOPILOT_RUN_TOKEN!;
    expect((await scene.ask(testToken)).body).toEqual({ token: DEV_TOKEN });
    await http(httpEvent("POST", "/runs/result", JSON.stringify({ claude: { ok: true, detail: "" }, codex: null }), { authorization: `Bearer ${testToken}` }), scene.deps);
    expect(await scene.ask(testToken)).toMatchObject({ status: 409, body: { error: "another test took this one's place" } });
    const otherTask = signTaskToken({ v: 1, runId: "0123456789ab", exp: NOW / 1000 + 600, kind: "connector-test" }, RUN_KEY);
    expect(await scene.ask(otherTask)).toMatchObject({ status: 409, body: { error: "this run uses the shared token" } });
  });
});

describe("Settings, Your account: a person's own token", () => {
  const account = async (deps: Deps, as: OrgMember) => bodyOf<AccountData>(await call(deps, "GET", "/api/settings/account", as));

  it("says whether it is set, its last four, its kind and when, and never the value", async () => {
    const scene = await team();
    expect((await account(scene.deps, DEV)).claude).toMatchObject({ state: "not-set", last4: null, without: "waits", canSave: "yes" });
    expect((await account(scene.deps, OWNER)).claude).toMatchObject({ state: "not-set", without: "shared" });
    const saved = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: ` ${DEV_TOKEN} ` });
    expect(saved.statusCode).toBe(200);
    const answer = await call(scene.deps, "GET", "/api/settings/account", DEV);
    expect(bodyOf<AccountData>(answer).claude).toEqual({
      state: "set",
      last4: "Ab12",
      changedAt: new Date(NOW).toISOString(),
      kind: "subscription",
      proof: "unproven",
      test: null,
      without: "waits",
      canSave: "yes",
    });
    expect(everythingKept(scene, [saved.body, answer.body])).not.toContain(DEV_TOKEN);
  });

  it("keeps each person's in their own secret, set only by them", async () => {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    await call(scene.deps, "POST", "/api/settings/account/claude-token", QA, { value: QA_TOKEN });
    expect([...scene.secrets.held.keys()].sort()).toEqual([`${PREFIX}${DEV.id}`, `${PREFIX}${QA.id}`]);
    expect(scene.secrets.held.get(`${PREFIX}${QA.id}`)).toContain(QA_TOKEN);
    expect((await account(scene.deps, DEV)).claude?.last4).toBe("Ab12");
    expect((await account(scene.deps, QA)).claude?.last4).toBe("Cd34");
  });

  it("refuses what is not a Claude token, and keeps nothing", async () => {
    const scene = await team();
    const refused = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: "not-a-token" });
    expect([refused.statusCode, bodyOf(refused)]).toEqual([400, { error: "not the right shape" }]);
    expect(scene.secrets.calls.filter((one) => one.startsWith("put"))).toEqual([]);
  });

  it("says plainly the install cannot keep personal tokens, and changes nothing, while AWS does not allow it", async () => {
    const scene = await team();
    scene.secrets.denied = true;
    const refused = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    expect([refused.statusCode, bodyOf(refused)]).toEqual([409, { error: OWN_TOKEN_NOT_ALLOWED }]);
    expect((await account(scene.deps, DEV)).claude).toMatchObject({ state: "not-set", canSave: "no-permission", without: "shared" });
    expect(everythingKept(scene, [refused.body])).not.toContain(DEV_TOKEN);
    // An install with nowhere to keep them says the same.
    scene.deps.ui.team = teamPortWith(scene.people, null, null);
    const none = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    expect([none.statusCode, bodyOf(none)]).toEqual([409, { error: OWN_TOKEN_NOT_ALLOWED }]);
  });

  it("removes it at once, and says what their runs use then", async () => {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    const removed = await call(scene.deps, "POST", "/api/settings/account/claude-token/remove", DEV, {});
    expect(bodyOf(removed)).toEqual({ said: "Removed. Your next runs wait until you add a token again." });
    expect(scene.secrets.held.size).toBe(0);
    expect((await account(scene.deps, DEV)).claude?.state).toBe("not-set");
    await call(scene.deps, "POST", "/api/settings/account/claude-token", OWNER, { value: QA_TOKEN });
    const theirs = await call(scene.deps, "POST", "/api/settings/account/claude-token/remove", OWNER, {});
    expect(bodyOf(theirs)).toEqual({ said: "Removed. Your runs use the shared token in Settings, Connectors, which is yours." });
  });

  describe("a save and a removal at the same moment", () => {
    /** A gate that holds a secret's write until it is opened. */
    const gate = () => {
      let open!: () => void;
      const shut = new Promise<void>((resolve) => (open = resolve));
      return { shut, open };
    };
    /** Whether the record and the secret agree: both say a token is kept, or neither does. */
    const agree = async (scene: Awaited<ReturnType<typeof team>>) => {
      const set = (await account(scene.deps, DEV)).claude?.state === "set";
      return { set, kept: scene.secrets.held.has(`${PREFIX}${DEV.id}`) };
    };

    it("waits for the save to end, then removes, on two copies of the function", async () => {
      const scene = await team();
      // A second copy: its own memory, the same bucket and the same secrets.
      const other = await team();
      other.deps.ui.team = teamPortWith(scene.people, null, scene.secrets);
      // The save writes its secret, then stops before its record until the gate opens.
      const held = gate();
      const put = scene.secrets.put;
      scene.secrets.put = async (name, text, description) => {
        await put(name, text, description);
        await held.shut;
      };
      // The other copy, waiting for its turn, lets the save go on; and so does its end.
      other.deps.sleep = async () => {
        held.open();
        await new Promise((resolve) => setTimeout(resolve, 1));
      };
      const saving = call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
      await new Promise((resolve) => setTimeout(resolve, 1));
      const removing = call(other.deps, "POST", "/api/settings/account/claude-token/remove", DEV, {}).finally(held.open);
      const [saved, removed] = await Promise.all([saving, removing]);
      expect([saved.statusCode, removed.statusCode]).toEqual([200, 200]);
      expect(await agree(scene)).toEqual({ set: false, kept: false });
    });

    it("refuses the second, to be tried again, when the first holds the turn too long", async () => {
      const scene = await team();
      await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: QA_TOKEN });
      const held = gate();
      const remove = scene.secrets.remove;
      scene.secrets.remove = async (name) => {
        await held.shut;
        return await remove(name);
      };
      const removing = call(scene.deps, "POST", "/api/settings/account/claude-token/remove", DEV, {});
      await new Promise((resolve) => setTimeout(resolve, 1));
      const saved = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
      expect([saved.statusCode, bodyOf(saved)]).toEqual([409, { error: OWN_TOKEN_BUSY }]);
      expect(OWN_TOKEN_REFUSED[OWN_TOKEN_BUSY]).toBe("Another change is being saved. Try again in a moment.");
      held.open();
      expect((await removing).statusCode).toBe(200);
      expect(await agree(scene)).toEqual({ set: false, kept: false });
      // Its turn now: it goes.
      expect((await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN })).statusCode).toBe(200);
      expect(await agree(scene)).toEqual({ set: true, kept: true });
    });

    it("never says a token is kept when its save ran past its turn", async () => {
      const scene = await team();
      const put = scene.secrets.put;
      scene.secrets.put = async (name, text, description) => {
        await put(name, text, description);
        // AWS took longer than the lease leaves to write under it.
        scene.deps.now = () => NOW + LEASE_MS - LEASE_MARGIN_MS;
      };
      const saved = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
      expect([saved.statusCode, bodyOf(saved)]).toEqual([409, { error: OWN_TOKEN_BUSY }]);
      // The secret it wrote is used by no run: the record says none, and the next save keeps it.
      expect((await account(scene.deps, DEV)).claude?.state).toBe("not-set");
      expect(await chooseClaudeToken(scene.deps, ownerOf(DEV, DEV_LINEAR))).toMatchObject({ use: "none" });
      scene.secrets.put = put;
      expect((await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN })).statusCode).toBe(200);
      expect(await agree(scene)).toEqual({ set: true, kept: true });
    });

    it("answers that AWS could not be asked when the bucket cannot hold the turn, and changes nothing", async () => {
      const scene = await team();
      const put = scene.people.putJsonIf;
      scene.people.putJsonIf = async (key, value, condition) => (key.startsWith("config/github-grants/") ? Promise.reject(new Error("S3 is down")) : put(key, value, condition));
      const saved = await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
      expect([saved.statusCode, bodyOf(saved)]).toEqual([502, { error: "upstream", connector: "AWS" }]);
      expect(scene.secrets.calls.filter((one) => one.startsWith("put"))).toEqual([]);
    });
  });

  it("tests it in one small worker task whose token names the person, never the value", async () => {
    const scene = await team();
    const none = await call(scene.deps, "POST", "/api/settings/account/claude-token/test", DEV, {});
    expect([none.statusCode, bodyOf(none)]).toEqual([409, { error: "no token to test" }]);
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    const started = await call(scene.deps, "POST", "/api/settings/account/claude-token/test", DEV, {});
    expect(started.statusCode).toBe(200);
    expect(scene.launches).toHaveLength(1);
    const environment = scene.launches[0]!.environment;
    expect(environment[CLAUDE_PLAN_ENV]).toBe(`person:${DEV.id}:${DEV.login}`);
    expect(verifyTaskToken(environment.AUTOPILOT_RUN_TOKEN!, RUN_KEY, NOW / 1000)).toMatchObject({ kind: "connector-test", person: DEV.id });
    expect(JSON.stringify(environment)).not.toContain(PREFIX);
    expect((await account(scene.deps, DEV)).claude?.test).toMatchObject({ state: "running" });
    const again = await call(scene.deps, "POST", "/api/settings/account/claude-token/test", DEV, {});
    expect([again.statusCode, bodyOf(again)]).toEqual([409, { error: "a test is running already" }]);
    expect(everythingKept(scene, [started.body])).not.toContain(DEV_TOKEN);
  });

  it("keeps what the worker's test found with the person: proven, or failed with the reason", async () => {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    const report = async (body: unknown) => {
      const token = scene.launches.at(-1)!.environment.AUTOPILOT_RUN_TOKEN!;
      return (await http(httpEvent("POST", "/runs/result", JSON.stringify(body), { authorization: `Bearer ${token}` }), scene.deps)).statusCode;
    };
    await call(scene.deps, "POST", "/api/settings/account/claude-token/test", DEV, {});
    expect(await report({ claude: { ok: true, detail: "" }, codex: null })).toBe(200);
    expect((await account(scene.deps, DEV)).claude).toMatchObject({ proof: "proven", test: { state: "passed" } });
    // The same report again is not this test's any more.
    expect(await report({ claude: { ok: true, detail: "" }, codex: null })).toBe(409);
    await call(scene.deps, "POST", "/api/settings/account/claude-token/test", DEV, {});
    const why = "This install's worker may not read personal tokens yet. An admin applies the infrastructure change in the install guide.";
    expect(await report({ claude: { ok: false, detail: why }, codex: null })).toBe(200);
    expect((await account(scene.deps, DEV)).claude).toMatchObject({ proof: "failed", test: { state: "failed", detail: why } });
    // Nobody else's record changed.
    expect((await account(scene.deps, QA)).claude?.state).toBe("not-set");
  });
});

describe("Home's welcome for a person's own token", () => {
  const home = async (deps: Deps, as: OrgMember) => bodyOf<HomeScreen>(await call(deps, "GET", "/api/home", as));
  const welcome = (deps: Deps, as: OrgMember) => tokenWelcome(deps, { id: as.id, login: as.login });
  const dismiss = (deps: Deps, as: OrgMember) => call(deps, "POST", TOKEN_WELCOME_DISMISS_PATH, as, {});

  it("comes with Home for a person whose runs wait for their own token, and for nobody the shared one is theirs", async () => {
    const scene = await team();
    expect((await home(scene.deps, DEV)).token).toMatchObject({ show: "card", token: { state: "not-set", without: "waits", canSave: "yes" } });
    // The token stored at install is the owner's: their runs never wait, so they get no card.
    expect((await home(scene.deps, OWNER)).token).toBeUndefined();
    // Once another saved the shared one, it is theirs and not the owner's: an admin gets the card for themselves too.
    sharedSavedBy(scene.connectors, { login: DEV.login, id: DEV.id });
    expect(await welcome(scene.deps, DEV)).toBeNull();
    expect(await welcome(scene.deps, OWNER)).toMatchObject({ show: "card" });
    expect(await welcome(scene.deps, QA)).toMatchObject({ show: "card" });
  });

  it("shows nobody the card where the install cannot keep personal tokens, nor while the people cannot be read", async () => {
    const scene = await team();
    scene.secrets.denied = true;
    expect(await welcome(scene.deps, DEV)).toBeNull();
    const failing = await team();
    failing.deps.ui.team = { ...failing.deps.ui.team, objects: { ...failing.people, getJsonTagged: async () => Promise.reject(new Error("S3 did not answer")) } };
    expect(await welcome(failing.deps, DEV)).toBeNull();
    const without = await team();
    without.deps.ui.team = teamPortWith(null, null, null);
    expect(await welcome(without.deps, DEV)).toBeNull();
  });

  it("says the token is set once it is saved through the card, for a day, then nothing", async () => {
    const scene = await team();
    expect((await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN })).statusCode).toBe(200);
    const saved = await welcome(scene.deps, DEV);
    expect(saved).toMatchObject({ show: "saved", token: { state: "set", last4: "Ab12", proof: "unproven" } });
    expect(JSON.stringify(saved)).not.toContain(DEV_TOKEN);
    scene.deps.now = () => NOW + SAVED_LINE_MS - 1;
    expect((await welcome(scene.deps, DEV))?.show).toBe("saved");
    scene.deps.now = () => NOW + SAVED_LINE_MS;
    expect(await welcome(scene.deps, DEV)).toBeNull();
    // Removed, the card comes back: their runs wait again.
    scene.deps.now = () => NOW;
    expect((await call(scene.deps, "POST", "/api/settings/account/claude-token/remove", DEV, {})).statusCode).toBe(200);
    expect((await welcome(scene.deps, DEV))?.show).toBe("card");
  });

  it("keeps Dismiss with the person: one quiet line while they have none, nothing once they add it", async () => {
    const scene = await team();
    // A store that takes the change stamp, and nothing else.
    const stamps: string[] = [];
    (scene.deps.ui as { objects: unknown }).objects = { getJson: async () => null, putJson: async (key: string) => void stamps.push(key) };
    await call(scene.deps, "GET", "/api/settings/account", DEV);
    const read = stamps.length;
    const dismissed = await dismiss(scene.deps, DEV);
    expect([dismissed.statusCode, bodyOf(dismissed)]).toEqual([200, { ok: true }]);
    // Every page open reads again: Home shows the line in the card's place.
    expect(stamps.slice(read)).toEqual([STAMP_KEY]);
    expect((scene.people.saved.get(PEOPLE_KEY) as PeopleDoc).people[DEV.id]?.tokenCard).toEqual({ dismissedAt: new Date(NOW).toISOString() });
    expect((await home(scene.deps, DEV)).token).toMatchObject({ show: "line" });
    // Each person's own: another still has the card.
    expect((await welcome(scene.deps, QA))?.show).toBe("card");
    // Pressed again, nothing more is written.
    const before = scene.people.saved.get(PEOPLE_KEY);
    scene.deps.now = () => NOW + 60_000;
    expect((await dismiss(scene.deps, DEV)).statusCode).toBe(200);
    expect(scene.people.saved.get(PEOPLE_KEY)).toEqual(before);
    await call(scene.deps, "POST", "/api/settings/account/claude-token", DEV, { value: DEV_TOKEN });
    expect(await welcome(scene.deps, DEV)).toBeNull();
    await call(scene.deps, "POST", "/api/settings/account/claude-token/remove", DEV, {});
    expect((await welcome(scene.deps, DEV))?.show).toBe("line");
  });

  it("takes the line that it is set away at once on Dismiss", async () => {
    const scene = await team();
    await call(scene.deps, "POST", "/api/settings/account/claude-token", QA, { value: QA_TOKEN });
    expect((await welcome(scene.deps, QA))?.show).toBe("saved");
    await dismiss(scene.deps, QA);
    expect(await welcome(scene.deps, QA)).toBeNull();
  });

  it("refuses Dismiss without a bucket to keep it in", async () => {
    const scene = await team();
    // Without one, only the accounts set at install come in.
    scene.deps.ui.team = { ...scene.deps.ui.team, objects: null };
    const refused = await dismiss(scene.deps, OWNER);
    expect([refused.statusCode, bodyOf(refused)]).toEqual([409, { error: "Autopilot has no bucket to keep the setting in yet" }]);
  });
});
