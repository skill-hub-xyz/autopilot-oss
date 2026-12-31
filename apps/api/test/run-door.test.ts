import { describe, expect, it } from "vitest";
import { NOT_YOURS, NOT_YOUR_RUN, runRecordKey, runStarted, signSession, type RunnerRow, type RunnersData } from "@autopilot/core";
import type { TaskSummary } from "@autopilot/connectors/aws";
import type { OrgMember } from "@autopilot/connectors/github";
import type { LinearAssignee, LinearTeamPerson } from "@autopilot/connectors/linear";
import type { Deps } from "../src/ports";
import { FIXES_KEY } from "../src/web/development/conflict-fixes";
import { draftRunsOf, type AgentScan, type AgentTask } from "../src/web/ops/agents";
import { emptyOpsMemory } from "../src/web/ops/memory";
import { refreshMembers } from "../src/web/team/members";
import { viewOf } from "../src/web/team/mine";
import { PEOPLE_KEY, type KeptPerson, type PeopleDoc } from "../src/web/team/people";
import { UNSETTLED_KEEP_MS } from "../src/web/team/run-door";
import { runnersFor } from "../src/web/team/shown";
import { draftKey } from "../src/web/tickets/record";
import { NOW, RUN_KEY, http, httpEvent, madeUpOrg, setup, taggedObjects, teamPortWith, type World } from "./world";

/**
 * Whose a run is at the door (apps/api/src/web/team/run-door.ts): a ticket's run is its ticket's,
 * as before; a run of no ticket is placed on purpose. A draft is its person's; a fix of merge
 * conflicts is its ticket's; any other task is every member's to read and steer, as before; a run
 * nothing knows is the admins'. A read that failed lets nobody in, and is not kept. The same
 * holds for Runners' log of a worker that names no ticket. A draft itself, and its worker's row on
 * Runners, are its person's and the admins' too. Linear, GitHub, ECS, the log group and
 * the bucket are made up.
 */

const ORIGIN = "https://autopilot.example.com";
const ADMIN = { id: 4242, login: "set-at-install" };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [ADMIN.id] } };
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
const QA: OrgMember = { id: 13, login: "qa-tester", avatarUrl: null, owner: false };

const DEV_LINEAR: LinearAssignee = { id: "lin-dev", name: "Backend Dev" };
const QA_LINEAR: LinearAssignee = { id: "lin-qa", name: "Sam Lee" };
const LINEAR: LinearTeamPerson[] = [DEV_LINEAR, QA_LINEAR].map((one) => ({ ...one, email: null, avatarUrl: null }));
/** Whose each ticket is in the made-up Linear. */
const OWNERS: Record<string, LinearAssignee | null> = { "ENG-1": DEV_LINEAR, "ENG-2": QA_LINEAR, "ENG-3": null };

const kept = (login: string, linear: LinearAssignee): KeptPerson => ({
  login,
  name: null,
  avatarUrl: null,
  linear: { account: { ...linear, email: null, avatarUrl: null }, how: "self", by: null, at: new Date(NOW - 3_600_000).toISOString() },
  lastSignedInAt: null,
});
const PEOPLE: PeopleDoc = { v: 1, people: { [DEV.id]: kept(DEV.login, DEV_LINEAR), [QA.id]: kept(QA.login, QA_LINEAR) } };

const RUN = "aaaaaaaaaaaa";
const TASK = "0123456789abcdef0123456789abcdef";
const listed = (startedBy: string, runId = RUN, taskId = TASK): TaskSummary => ({ taskId, runId, lastStatus: "RUNNING", startedBy });
const draft = (by: string, id = RUN) => ({ v: 1, id, state: "drafting", by, startedAt: NOW - 60_000, request: { text: "Tickets for the billing page", figmaUrl: null, repos: [], picked: false, ticket: null } });
const record = (ticket: string, id = RUN) => runStarted(id, NOW - 60_000, "subscription", { ticket, kind: "code", repos: ["acme/api"], model: null, effort: null, sentBy: null, sentAt: null });
const fix = (ticket: string, runId = RUN) => ({ v: 1, fixes: [{ repo: "acme/api", pull: 7, ticket, runId, state: "fixing", startedAt: NOW - 60_000 }] });

type Failing = "record" | "fixes" | "draft" | "ecs" | "stream";

/** A copy of the function with the web app on, a made-up team, and the run's sources made up and able to fail. */
async function door(change: Partial<World> = {}) {
  const org = madeUpOrg({ members: [DEV, QA], linear: LINEAR });
  const teamBucket = taggedObjects();
  teamBucket.saved.set(PEOPLE_KEY, structuredClone(PEOPLE));
  const made = setup({ web: WEB_ON, person: null, ...change });
  const { deps } = made;
  deps.ui.team = teamPortWith(teamBucket, org);
  const base = deps.linear;
  deps.linear = async () => ({
    ...(await base()),
    assignees: async (_team: string, keys: readonly string[]) => new Map(keys.flatMap((key) => (key in OWNERS ? [[key, OWNERS[key]!] as const] : []))),
  });
  const failing = new Set<Failing>();
  const fails = (what: Failing) => {
    if (failing.has(what)) throw new Error(`the ${what} cannot be read just now`);
  };
  // The run's records and the list of fixes: the bucket's conditional writes.
  const bucket = taggedObjects();
  const writes = {
    ...bucket,
    getJsonTagged: async (key: string) => {
      fails(key === FIXES_KEY ? "fixes" : "record");
      return await bucket.getJsonTagged(key);
    },
  };
  deps.ui.development = new Proxy(deps.ui.development, { get: (target, name) => (name === "writes" ? writes : Reflect.get(target, name)) });
  // The drafts New task keeps.
  const drafts = taggedObjects();
  deps.ui.tickets = {
    linear: async () => {
      throw new Error("Linear's ticket writes are not faked in this test");
    },
    drafts: { ...drafts, getJsonTagged: async (key) => (fails("draft"), await drafts.getJsonTagged(key)) },
  };
  const tasks = deps.launcher.recentTasks;
  deps.launcher.recentTasks = async () => (fails("ecs"), await tasks());
  // The workers' streams, by task id. No sessions: an answer or a message let in is told there is no bucket for them.
  const streams = new Map<string, { message: string; at: number }[]>();
  const stopped: string[] = [];
  deps.ui.runs = {
    logs: {
      read: async (taskId, after) => {
        fails("stream");
        const lines = streams.get(taskId);
        // One page, then the stream's own token back: its end.
        return lines ? (after === "end" ? { lines: [], next: "end" } : { lines, next: "end" }) : null;
      },
      findTask: async () => null,
    },
    tasks: {
      describe: async () => null,
      stopRun: async (taskId, runId) => {
        stopped.push(taskId);
        return { kind: "stopped", task: { taskId, runId, lastStatus: "RUNNING", desiredStatus: "STOPPED", tagged: true } };
      },
    },
    sessions: null,
  };
  const memory = emptyOpsMemory();
  deps.ui.ops = new Proxy(deps.ui.ops, {
    get: (target, name) => (name === "memory" ? memory : name === "transcripts" ? null : Reflect.get(target, name)),
  });
  await refreshMembers(deps);
  return { ...made, records: bucket.saved, drafts: drafts.saved, streams, failing, stopped };
}

type Caller = OrgMember | typeof ADMIN;
const tokenFor = (as: Caller) => signSession({ v: 1, id: as.id, login: as.login, name: null, avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
async function call(deps: Deps, method: "GET" | "POST", path: string, as: Caller, body?: unknown) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const answer = await http(
    httpEvent(method, path, text, { origin: ORIGIN, authorization: `Bearer ${tokenFor(as)}`, ...(text ? { "content-type": "application/json" } : {}) }),
    deps,
  );
  return { status: answer.statusCode, body: JSON.parse(answer.body) as Record<string, unknown> };
}

/** A read of the run, and each of the three ways to steer it. */
const READ = (run = RUN) => ["GET", `/api/runs/${run}/events`, undefined] as const;
const STEER = (run = RUN) =>
  [
    ["POST", `/api/runs/${run}/stop`, {}],
    ["POST", `/api/runs/${run}/answer`, { askId: "a3f9c2e1b7d40", answer: { kind: "plan", approved: true } }],
    ["POST", `/api/runs/${run}/messages`, { text: "Carry on." }],
  ] as const;

const REFUSED_RUN = { status: 403, body: { error: NOT_YOUR_RUN } };
const ADMINS_ONLY = { status: 403, body: { error: "admins only" } };
const CANNOT_ASK = { status: 502, body: { error: "upstream", connector: "AWS" } };
const notYours = (ticket: string, assignee: string) => ({ status: 403, body: { error: NOT_YOURS, ticket, assignee } });

/** What the door did with a call: refused it (its answer), or let the route answer ("in"). */
async function at(deps: Deps, as: Caller, [method, path, body]: readonly ["GET" | "POST", string, unknown]) {
  const answer = await call(deps, method, path, as, body);
  const door = answer.status === 403 || (answer.status === 502 && answer.body.connector === "AWS");
  return door ? answer : "in";
}
const everyCall = (run = RUN) => [READ(run), ...STEER(run)];

describe("a draft: its person's own", () => {
  it("is read and steered by its person and the admins, and refused to any other member, naming nobody", async () => {
    const { deps, drafts } = await door({ recentTasks: [listed("autopilot/task-draft")] });
    drafts.set(draftKey(RUN), draft(DEV.login));
    for (const one of everyCall()) {
      expect([one[1], await at(deps, QA, one)]).toEqual([one[1], REFUSED_RUN]);
      expect([one[1], await at(deps, DEV, one)]).toEqual([one[1], "in"]);
      expect([one[1], await at(deps, ADMIN, one)]).toEqual([one[1], "in"]);
    }
  });

  it("is its person's before ECS lists its task, and long after ECS forgot it", async () => {
    const { deps, drafts } = await door();
    drafts.set(draftKey(RUN), draft(DEV.login));
    expect(await at(deps, QA, READ())).toEqual(REFUSED_RUN);
    expect(await at(deps, DEV, READ())).toBe("in");
  });

  it("matches its person by login whatever the case, never by a name the caller sends", async () => {
    const { deps, drafts } = await door();
    drafts.set(draftKey(RUN), draft("Backend-Dev"));
    expect(await at(deps, DEV, READ())).toBe("in");
    expect(await at(deps, QA, ["GET", `/api/runs/${RUN}/events?login=backend-dev`, undefined])).toEqual(REFUSED_RUN);
  });
});

describe("a task Runners shows to every member", () => {
  it("is read and steered by any member, as before", async () => {
    for (const kind of ["scan", "review", "explain", "connector-test", "plan-read"]) {
      const { deps } = await door({ recentTasks: [listed(`autopilot/task-${kind}`)] });
      for (const one of everyCall()) {
        expect([kind, one[1], await at(deps, QA, one)]).toEqual([kind, one[1], "in"]);
        expect([kind, one[1], await at(deps, ADMIN, one)]).toEqual([kind, one[1], "in"]);
      }
    }
  });

  it("is stopped by any member", async () => {
    const { deps, stopped } = await door({ recentTasks: [listed("autopilot/task-scan")] });
    expect((await call(deps, "POST", `/api/runs/${RUN}/stop`, DEV, {})).body).toEqual({ ok: true });
    expect(stopped).toEqual([TASK]);
  });
});

describe("a fix of a pull request's merge conflicts", () => {
  it("is its ticket's, by the list of fixes: refused with whose ticket it is, as a ticket's run is", async () => {
    const { deps, records } = await door({ recentTasks: [listed("autopilot/task-conflicts")] });
    records.set(FIXES_KEY, fix("ENG-2"));
    for (const one of everyCall()) {
      expect([one[1], await at(deps, DEV, one)]).toEqual([one[1], notYours("ENG-2", "Sam Lee")]);
      expect([one[1], await at(deps, QA, one)]).toEqual([one[1], "in"]);
      expect([one[1], await at(deps, ADMIN, one)]).toEqual([one[1], "in"]);
    }
  });

  it("stays its ticket's once ECS forgot its task, while the list names it", async () => {
    const { deps, records } = await door();
    records.set(FIXES_KEY, fix("ENG-2"));
    expect(await at(deps, DEV, READ())).toEqual(notYours("ENG-2", "Sam Lee"));
  });

  it("is every member's to read and steer when the list no longer names it", async () => {
    const { deps, records } = await door({ recentTasks: [listed("autopilot/task-conflicts")] });
    records.set(FIXES_KEY, fix("ENG-2", "bbbbbbbbbbbb"));
    expect(await at(deps, DEV, READ())).toBe("in");
    expect(await at(deps, DEV, STEER()[0])).toBe("in");
  });
});

describe("a run nothing knows", () => {
  it("is the admins' alone", async () => {
    const { deps } = await door();
    for (const one of everyCall()) {
      expect([one[1], await at(deps, DEV, one)]).toEqual([one[1], ADMINS_ONLY]);
      expect([one[1], await at(deps, ADMIN, one)]).toEqual([one[1], "in"]);
    }
  });

  it("refuses a member an id that is no run's, and tells an admin there is no such run", async () => {
    const { deps } = await door();
    expect(await call(deps, "GET", "/api/runs/not-a-run/events", DEV)).toEqual(ADMINS_ONLY);
    expect(await call(deps, "GET", "/api/runs/not-a-run/events", ADMIN)).toEqual({ status: 404, body: { error: "no such run" } });
  });

  it("is looked for again a moment later: a run's task is listed only once it started", async () => {
    const { deps, world } = await door();
    expect(await at(deps, QA, READ())).toEqual(ADMINS_ONLY);
    world.recentTasks = [listed("autopilot/eng-2")];
    expect(await at(deps, QA, READ())).toEqual(ADMINS_ONLY);
    deps.now = () => NOW + UNSETTLED_KEEP_MS;
    expect(await at(deps, QA, READ())).toBe("in");
  });
});

describe("a read that failed", () => {
  it("lets nobody in and tells nobody it is not theirs, keeps nothing, and asks again on the next call", async () => {
    const { deps, records, failing } = await door();
    records.set(runRecordKey(RUN), record("ENG-1"));
    failing.add("record");
    for (const as of [DEV, QA]) for (const one of everyCall()) expect([as.login, one[1], await at(deps, as, one)]).toEqual([as.login, one[1], CANNOT_ASK]);
    failing.delete("record");
    expect(await at(deps, DEV, READ())).toBe("in");
    expect(await at(deps, QA, READ())).toEqual(notYours("ENG-1", "Backend Dev"));
  });

  it("keeps a member's own ticket's run open when either the record or ECS can be read", async () => {
    const byRecord = await door();
    byRecord.records.set(runRecordKey(RUN), record("ENG-1"));
    byRecord.failing.add("ecs");
    expect(await at(byRecord.deps, DEV, READ())).toBe("in");
    expect(await at(byRecord.deps, QA, READ())).toEqual(notYours("ENG-1", "Backend Dev"));

    const byTask = await door({ recentTasks: [listed("autopilot/eng-1")] });
    byTask.failing.add("record");
    expect(await at(byTask.deps, DEV, READ())).toBe("in");
    expect(await at(byTask.deps, QA, STEER()[0])).toEqual(notYours("ENG-1", "Backend Dev"));
  });

  it("of ECS, with no record, lets nobody in until ECS answers", async () => {
    const { deps, failing } = await door({ recentTasks: [listed("autopilot/eng-1")] });
    failing.add("ecs");
    expect(await at(deps, DEV, READ())).toEqual(CANNOT_ASK);
    failing.delete("ecs");
    expect(await at(deps, DEV, READ())).toBe("in");
  });

  it("of a draft lets nobody in, and its person in once it reads", async () => {
    const { deps, drafts, failing } = await door();
    drafts.set(draftKey(RUN), draft(DEV.login));
    failing.add("draft");
    expect(await at(deps, DEV, READ())).toEqual(CANNOT_ASK);
    expect(await at(deps, QA, READ())).toEqual(CANNOT_ASK);
    failing.delete("draft");
    expect(await at(deps, DEV, READ())).toBe("in");
    expect(await at(deps, QA, READ())).toEqual(REFUSED_RUN);
  });

  it("of the list of fixes lets nobody in", async () => {
    const { deps, records, failing } = await door({ recentTasks: [listed("autopilot/task-conflicts")] });
    records.set(FIXES_KEY, fix("ENG-2"));
    failing.add("fixes");
    expect(await at(deps, QA, READ())).toEqual(CANNOT_ASK);
    failing.delete("fixes");
    expect(await at(deps, QA, READ())).toBe("in");
  });

  it("of a record means nothing for a task ECS names: it is no ticket's run", async () => {
    const { deps, failing } = await door({ recentTasks: [listed("autopilot/task-scan")] });
    failing.add("record");
    expect(await at(deps, QA, READ())).toBe("in");
    expect(await at(deps, QA, STEER()[0])).toBe("in");
  });
});

describe("a ticket's run, as before", () => {
  it("is its ticket's person's and the admins'; another member is told whose it is; an unassigned ticket's is anyone's", async () => {
    const { deps, records } = await door();
    records.set(runRecordKey(RUN), record("ENG-2"));
    records.set(runRecordKey("cccccccccccc"), record("ENG-3", "cccccccccccc"));
    for (const one of everyCall()) {
      expect([one[1], await at(deps, DEV, one)]).toEqual([one[1], notYours("ENG-2", "Sam Lee")]);
      expect([one[1], await at(deps, QA, one)]).toEqual([one[1], "in"]);
      expect([one[1], await at(deps, ADMIN, one)]).toEqual([one[1], "in"]);
    }
    for (const one of everyCall("cccccccccccc")) expect([one[1], await at(deps, DEV, one)]).toEqual([one[1], "in"]);
  });
});

describe("Runners' log of an agent worker that names no ticket", () => {
  const event = (runId: string, seq: number, change: Record<string, unknown>) => ({
    at: NOW - 30 * 60_000 + seq * 1_000,
    message: JSON.stringify({ v: 1, seq, ts: new Date(NOW - 30 * 60_000 + seq * 1_000).toISOString(), runId, phase: 0, doing: "", kind: "run", ...change }),
  });
  const LOG = `/api/runners/runs/agent-${TASK}/log`;
  const log = (deps: Deps, as: Caller) => call(deps, "GET", LOG, as);

  it("is a draft's person's: another member is told it is someone else's run, from ECS's list or the stream alone", async () => {
    for (const listing of [[listed("autopilot/task-draft")], []]) {
      const { deps, drafts, streams } = await door({ recentTasks: listing });
      drafts.set(draftKey(RUN), draft(DEV.login));
      streams.set(TASK, [event(RUN, 1, { title: "Drafting the ticket" }), event(RUN, 2, { kind: "end", title: "The draft is ready", status: "done", draft: true })]);
      expect(await log(deps, QA)).toEqual(REFUSED_RUN);
      expect((await log(deps, DEV)).status).toBe(200);
      expect((await log(deps, ADMIN)).status).toBe(200);
    }
  });

  it("stays every member's for any other worker, as Runners lists it to every member", async () => {
    const { deps, streams } = await door();
    streams.set(TASK, [event(RUN, 1, { title: "Scanning the repository" }), event(RUN, 2, { kind: "end", title: "Scanned", status: "done" })]);
    expect((await log(deps, QA)).status).toBe(200);
  });

  it("is a ticket's when its record names one, and refused to another member with whose it is", async () => {
    const { deps, records, streams } = await door();
    records.set(runRecordKey(RUN), record("ENG-2"));
    streams.set(TASK, [event(RUN, 1, { title: "Reading the ticket" })]);
    expect(await log(deps, DEV)).toEqual(notYours("ENG-2", "Sam Lee"));
    expect((await log(deps, QA)).status).toBe(200);
  });

  it("lets nobody in on a read that failed, and its person in once it reads", async () => {
    const { deps, drafts, streams, failing } = await door();
    drafts.set(draftKey(RUN), draft(DEV.login));
    streams.set(TASK, [event(RUN, 1, { title: "Drafting the ticket" })]);
    failing.add("draft");
    expect(await log(deps, DEV)).toEqual(CANNOT_ASK);
    expect(await log(deps, QA)).toEqual(CANNOT_ASK);
    failing.delete("draft");
    expect((await log(deps, DEV)).status).toBe(200);
    expect(await log(deps, QA)).toEqual(REFUSED_RUN);
  });
});

describe("a draft itself, and its worker's row", () => {
  const ready = (by: string, byId?: number, id = RUN) => ({ ...draft(by, id), state: "ready", salt: "a".repeat(32), ...(byId === undefined ? {} : { byId }) });
  const SHOW = (id = RUN) => ["GET", `/api/drafts/${id}`, undefined] as const;
  const SAVE = (path = "/api/tickets", id = RUN) => ["POST", path, { draftId: id, start: false }] as const;

  it("is shown and saved by its person and the admins, and refused to any other member, naming nobody", async () => {
    const { deps, drafts } = await door();
    drafts.set(draftKey(RUN), ready(DEV.login));
    // New tickets from it, and the unassigned ticket it would change: the ticket lets anyone in, the draft does not.
    for (const one of [SHOW(), SAVE(), SAVE("/api/tickets/ENG-3")]) {
      expect([one[1], await at(deps, QA, one)]).toEqual([one[1], REFUSED_RUN]);
      expect([one[1], await at(deps, DEV, one)]).toEqual([one[1], "in"]);
      expect([one[1], await at(deps, ADMIN, one)]).toEqual([one[1], "in"]);
    }
    expect((await call(deps, "GET", `/api/drafts/${RUN}`, DEV)).body).toMatchObject({ draftId: RUN, state: "ready" });
  });

  it("matches its person by the account's id when the draft keeps one, and by login when it is older", async () => {
    const { deps, drafts } = await door();
    const [RENAMED, CLAIMED] = ["bbbbbbbbbbbb", "cccccccccccc"];
    // The person's login changed since: the id still finds them.
    drafts.set(draftKey(RENAMED), ready("dev-before-rename", DEV.id, RENAMED));
    // A login that is another person's now does not make the draft theirs.
    drafts.set(draftKey(CLAIMED), ready(QA.login, DEV.id, CLAIMED));
    for (const id of [RENAMED, CLAIMED]) {
      for (const one of [SHOW(id), READ(id)]) {
        expect([id, one[1], await at(deps, DEV, one)]).toEqual([id, one[1], "in"]);
        expect([id, one[1], await at(deps, QA, one)]).toEqual([id, one[1], REFUSED_RUN]);
      }
    }
  });

  it("is not shown on a read that failed", async () => {
    const { deps, drafts, failing } = await door();
    drafts.set(draftKey(RUN), ready(DEV.login));
    failing.add("draft");
    expect(await at(deps, QA, SHOW())).toEqual(CANNOT_ASK);
    expect(await at(deps, DEV, SHOW())).toEqual(CANNOT_ASK);
  });

  const SOURCE = { at: null, failed: false, off: false };
  const row = (id: string, kind: RunnerRow["kind"] = "agent", ticketKey: string | null = null): RunnerRow => ({
    id,
    kind,
    title: kind === "agent" ? "Drafting tickets" : "Test",
    repo: null,
    trigger: "Fargate",
    branch: null,
    status: "passed",
    durationSeconds: 60,
    startedAt: new Date(NOW - 60_000).toISOString(),
    url: null,
    flaky: false,
    ticketKey,
  });
  const runners = (runs: RunnerRow[]): RunnersData => ({
    agentsActive: null,
    ciRunning: null,
    failed24h: null,
    passRate30d: null,
    passRateRuns: 0,
    passRateRepos: [],
    withoutChecks: [],
    checkTickets: [],
    runs,
    more: false,
    failedId: null,
    sources: { actions: SOURCE, agents: SOURCE },
    names: {},
    generatedAt: new Date(NOW).toISOString(),
  });
  const viewFor = (deps: Deps, as: Caller, asked: string | null = null) =>
    viewOf({
      who: { v: 1, id: as.id, login: as.login, name: null, avatarUrl: null, exp: 0, role: as.id === ADMIN.id ? "admin" : "member" },
      query: new URLSearchParams(asked === null ? "" : `view=${asked}`),
      deps,
    });

  it("leaves another person's draft out of Runners: a member's list, and an admin's Me and one person, by who asked for it", async () => {
    const { deps, drafts } = await door();
    const [QAS, NONE] = ["bbbbbbbbbbbb", "dddddddddddd"];
    drafts.set(draftKey(RUN), ready(DEV.login, DEV.id));
    // Kept before the account's id was: matched by login.
    drafts.set(draftKey(QAS), ready(QA.login, undefined, QAS));
    const data = runners([row("agent-dev"), row("agent-qa"), row("agent-none"), row("agent-review"), row("gh-api-7", "actions")]);
    // No draft is kept under the third's run: it is no draft. The review is no draft's row.
    const maybe = new Map([
      ["agent-dev", RUN],
      ["agent-qa", QAS],
      ["agent-none", NONE],
    ]);
    const listedFor = async (as: Caller, asked: string | null = null) => (await runnersFor(deps, data, await viewFor(deps, as, asked), maybe)).runs.map((one) => one.id);
    const shared = ["agent-none", "agent-review", "gh-api-7"];
    expect(await listedFor(DEV)).toEqual(["agent-dev", ...shared]);
    expect(await listedFor(QA)).toEqual(["agent-qa", ...shared]);
    expect(await listedFor(DEV, "everyone")).toEqual(["agent-dev", ...shared]);
    expect(await listedFor(ADMIN)).toEqual(shared);
    expect(await listedFor(ADMIN, "everyone")).toEqual(data.runs.map((one) => one.id));
    expect(await listedFor(ADMIN, String(QA.id))).toEqual(["agent-qa", ...shared]);
    expect(await listedFor(ADMIN, String(DEV.id))).toEqual(["agent-dev", ...shared]);
  });

  it("leaves a draft whose person cannot be read out of a member's Runners, and in an admin's own", async () => {
    const { deps, drafts, failing } = await door();
    drafts.set(draftKey(RUN), ready(DEV.login, DEV.id));
    failing.add("draft");
    const data = runners([row("agent-dev"), row("gh-api-7", "actions")]);
    const listedFor = async (as: Caller, asked: string | null = null) =>
      (await runnersFor(deps, data, await viewFor(deps, as, asked), new Map([["agent-dev", RUN]]))).runs.map((one) => one.id);
    expect(await listedFor(DEV)).toEqual(["gh-api-7"]);
    expect(await listedFor(ADMIN, String(DEV.id))).toEqual(["gh-api-7"]);
    expect(await listedFor(ADMIN)).toEqual(["agent-dev", "gh-api-7"]);
  });

  it("finds the rows that may be a draft: a draft's, and one of no ticket whose kind nothing tells", () => {
    const ids = ["1", "2", "3", "4", "5", "6", "7"].map((digit) => digit.repeat(32)) as [string, string, string, string, string, string, string];
    const [DRAFTING, REVIEW, UNTOLD, TICKET, STARTED_DRAFT, STARTED_SCAN, SCAN_BY_ECS] = ids;
    const task = (taskId: string, runId: string, change: Partial<AgentTask> = {}): AgentTask => ({
      stream: `run/worker/${taskId}`,
      taskId,
      runId,
      kind: "task",
      ticketKey: null,
      repo: null,
      branch: null,
      startedAt: NOW - 60_000,
      namedAt: null,
      firstTitle: null,
      secondTitle: null,
      endedAt: null,
      status: null,
      endTitle: null,
      pr: null,
      ...change,
    });
    const tasks = [
      task(DRAFTING, "aaaaaaaaaaa1", { firstTitle: "Drafting the ticket" }),
      task(REVIEW, "aaaaaaaaaaa2", { firstTitle: "Reading the pull request" }),
      task(UNTOLD, "aaaaaaaaaaa3", { firstTitle: "Something new" }),
      task(TICKET, "aaaaaaaaaaa4", { kind: "run", ticketKey: "ENG-1" }),
      // Its events say nothing of its kind; ECS does.
      task(SCAN_BY_ECS, "aaaaaaaaaaa7", { firstTitle: "Something new" }),
    ];
    const scan: AgentScan = { tasks: new Map(tasks.map((one) => [one.stream, one])), covered: [], pending: [], freshAt: NOW, partial: false };
    const ecs: TaskSummary[] = [
      listed("autopilot/task-draft", "aaaaaaaaaaa5", STARTED_DRAFT),
      listed("autopilot/task-scan", "aaaaaaaaaaa6", STARTED_SCAN),
      listed("autopilot/task-scan", "aaaaaaaaaaa7", SCAN_BY_ECS),
      listed("autopilot/eng-2", "aaaaaaaaaaa8", "8".repeat(32)),
    ];
    expect(draftRunsOf(scan, ecs)).toEqual(
      new Map([
        [`agent-${DRAFTING}`, "aaaaaaaaaaa1"],
        [`agent-${UNTOLD}`, "aaaaaaaaaaa3"],
        [`agent-${STARTED_DRAFT}`, "aaaaaaaaaaa5"],
      ]),
    );
  });

  it("leaves another person's draft out of the runs going now", async () => {
    const { deps, drafts } = await door({ recentTasks: [listed("autopilot/task-draft")] });
    drafts.set(draftKey(RUN), ready(DEV.login, DEV.id));
    const going = async (as: Caller, query = "") => ((await call(deps, "GET", `/api/runs/active${query}`, as)).body.runs as { runId: string }[]).map((one) => one.runId);
    expect(await going(DEV)).toEqual([RUN]);
    expect(await going(QA)).toEqual([]);
    expect(await going(ADMIN)).toEqual([]);
    expect(await going(ADMIN, "?view=everyone")).toEqual([RUN]);
  });
});
