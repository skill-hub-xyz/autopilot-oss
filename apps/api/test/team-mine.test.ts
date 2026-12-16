import { describe, expect, it } from "vitest";
import {
  INSIGHTS_TICKETS_KEY,
  NOT_YOURS,
  readRunRecord,
  runStarted,
  signSession,
  type ActiveRuns,
  type HomeScreen,
  type PullsPage,
  type RunnersData,
  type SearchHit,
  type SearchResults,
  type RowRun,
  type ShellData,
  type TicketsPage,
} from "@autopilot/core";
import type { OrgMember } from "@autopilot/connectors/github";
import type { BoardIssue, LinearAssignee, LinearTeamPerson, OpenIssue } from "@autopilot/connectors/linear";
import type { Deps } from "../src/ports";
import { refreshMembers } from "../src/web/team/members";
import { assigneesOf, runOwnerOf, viewOf, type View } from "../src/web/team/mine";
import { PEOPLE_KEY, type KeptPerson, type PeopleDoc } from "../src/web/team/people";
import { activeFor, pullsFor, runnersFor, searchFor } from "../src/web/team/shown";
import { PUSH_LIST_KEY, questionsAlert, sendAlert } from "../src/web/alerts/push";
import { PUSH_ENDPOINT, browserKeys, pushing } from "./push-support";
import { ISSUE, NOW, RUN_KEY, http, httpEvent, madeUpOrg, setup, taggedObjects, teamPortWith, type World } from "./world";

/**
 * Team, step 2: each person sees their own tickets and the unassigned ones, cut on the server;
 * an admin may ask for everyone's; a member is refused another person's ticket, by its address
 * or by an action, with whose it is; taking an unassigned ticket assigns it; each run keeps whose
 * it is. Linear, GitHub and the bucket are made up.
 */

const ORIGIN = "https://autopilot.example.com";
const FIXED = { id: 4242, login: "set-at-install" };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [FIXED.id] } };
const OWNER: OrgMember = { id: 11, login: "org-owner", avatarUrl: null, owner: true };
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
const QA: OrgMember = { id: 13, login: "qa-tester", avatarUrl: null, owner: false };
/** A member with no Linear account linked. */
const NEW: OrgMember = { id: 14, login: "new-hire", avatarUrl: null, owner: false };

const DEV_LINEAR: LinearAssignee = { id: "lin-dev", name: "Backend Dev" };
const QA_LINEAR: LinearAssignee = { id: "lin-qa", name: "Sam Lee" };
const OWNER_LINEAR: LinearAssignee = { id: "lin-owner", name: "Org Owner" };
const LINEAR: LinearTeamPerson[] = [DEV_LINEAR, QA_LINEAR, OWNER_LINEAR].map((one) => ({ ...one, email: null, avatarUrl: null }));

const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

/** A labelled ticket on Home's board, with no run yet. */
const labelled = (key: string, assignee: LinearAssignee | null): BoardIssue => ({
  id: `issue-${key}`,
  identifier: key,
  title: `[BE] Ticket ${key}`,
  url: `https://linear.app/example/issue/${key}/x`,
  updatedAt: at(Number(key.split("-")[1])),
  stateType: "unstarted",
  assignee,
  notes: [],
});

/** An open ticket without the label: Home's backlog. */
const open = (key: string, assignee: LinearAssignee | null): OpenIssue => ({
  id: `issue-${key}`,
  identifier: key,
  title: `[BE] Open ticket ${key}`,
  description: "Add the endpoint.\n\nDone when:\n- it answers 200\n- it is tested",
  url: `https://linear.app/example/issue/${key}/y`,
  updatedAt: at(Number(key.split("-")[1])),
  priority: 2,
  assignee: assignee?.name ?? null,
  assignedTo: assignee,
  stateName: "Backlog",
  stateType: "backlog",
  labels: [],
  children: 0,
});

/** Whose each ticket is in the made-up Linear. */
const OWNERS: Record<string, LinearAssignee | null> = {
  "ENG-1": DEV_LINEAR,
  "ENG-2": QA_LINEAR,
  "ENG-3": null,
  "ENG-4": OWNER_LINEAR,
  "ENG-11": DEV_LINEAR,
  "ENG-12": QA_LINEAR,
  "ENG-13": null,
};

const BOARD = ["ENG-1", "ENG-2", "ENG-3", "ENG-4"].map((key) => labelled(key, OWNERS[key]!));
const OPEN = ["ENG-11", "ENG-12", "ENG-13"].map((key) => open(key, OWNERS[key]!));

const kept = (login: string, linear: LinearAssignee | null): KeptPerson => ({
  login,
  name: null,
  avatarUrl: null,
  linear: linear ? { account: { ...linear, email: null, avatarUrl: null }, how: "self", by: null, at: at(60) } : null,
  lastSignedInAt: null,
});

const PEOPLE: PeopleDoc = {
  v: 1,
  people: {
    [OWNER.id]: kept(OWNER.login, OWNER_LINEAR),
    [DEV.id]: kept(DEV.login, DEV_LINEAR),
    [QA.id]: kept(QA.login, QA_LINEAR),
    [NEW.id]: kept(NEW.login, null),
  },
};

/** A copy of the function with the web app on, the team made up, and Linear able to say whose a ticket is. */
async function team(change: Partial<World> = {}) {
  const org = madeUpOrg({ members: [OWNER, DEV, QA, NEW], linear: LINEAR });
  const bucket = taggedObjects();
  bucket.saved.set(PEOPLE_KEY, structuredClone(PEOPLE));
  const made = setup({ web: WEB_ON, person: null, board: structuredClone(BOARD), open: structuredClone(OPEN), ...change });
  made.deps.ui.team = teamPortWith(bucket, org);
  const assigned: [string, string][] = [];
  const looked: string[][] = [];
  const base = made.deps.linear;
  made.deps.linear = async () => ({
    ...(await base()),
    assignees: async (_team: string, keys: readonly string[]) => {
      looked.push([...keys]);
      return new Map(keys.flatMap((key) => (key in OWNERS ? [[key, OWNERS[key]!] as const] : [])));
    },
    assign: async (issueId: string, to: string) => {
      assigned.push([issueId, to]);
    },
  });
  await refreshMembers(made.deps);
  return { ...made, bucket, org, assigned, looked };
}

type Caller = OrgMember | typeof FIXED;
const tokenFor = (as: Caller) => signSession({ v: 1, id: as.id, login: as.login, name: null, avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
const call = (deps: Deps, method: string, path: string, as: Caller, body?: unknown) =>
  http(
    httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
      origin: ORIGIN,
      authorization: `Bearer ${tokenFor(as)}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    }),
    deps,
  );
const bodyOf = <T = Record<string, unknown>>(response: { body: string }) => JSON.parse(response.body) as T;
const homeOf = async (deps: Deps, as: Caller, query = "") => bodyOf<HomeScreen>(await call(deps, "GET", `/api/home${query}`, as));
const keys = (rows: readonly { key: string }[] | undefined) => (rows ?? []).map((row) => row.key).sort();

describe("a member's lists: their own tickets and the unassigned ones", () => {
  it("cuts Home's tickets and backlog, and says whose they are", async () => {
    const { deps } = await team();
    const home = await homeOf(deps, DEV);
    expect(keys(home.tickets)).toEqual(["ENG-1", "ENG-3"]);
    expect(keys(home.backlog)).toEqual(["ENG-11", "ENG-13"]);
    // The pipeline counts the tickets kept, and the numbers at the top stay the team's.
    expect(home.pipeline.reduce((sum, step) => sum + step.count, 0)).toBe(2);
    expect(home.summary?.openTickets).toBe(3);
    expect(home.view).toEqual({ view: "mine", canSwitch: false, linked: true });
    // Another member, the other way round.
    expect(keys((await homeOf(deps, QA)).tickets)).toEqual(["ENG-2", "ENG-3"]);
  });

  it("keeps a member's lists their own, whatever the address asks for", async () => {
    const { deps } = await team();
    const home = await homeOf(deps, DEV, "?view=everyone");
    expect(keys(home.tickets)).toEqual(["ENG-1", "ENG-3"]);
    expect(home.view?.view).toBe("mine");
  });

  it("gives a person with no Linear account linked the unassigned tickets alone, and says so", async () => {
    const { deps } = await team();
    const home = await homeOf(deps, NEW);
    expect(keys(home.tickets)).toEqual(["ENG-3"]);
    expect(keys(home.backlog)).toEqual(["ENG-13"]);
    expect(home.view).toEqual({ view: "mine", canSwitch: false, linked: false });
  });

  it("counts what needs the person in the frame from their own tickets", async () => {
    const { deps } = await team();
    const shell = bodyOf<ShellData>(await call(deps, "GET", "/api/shell", DEV));
    const home = await homeOf(deps, DEV);
    expect(shell.needsYou).toBe(home.gates.length);
    expect(home.gates.every((gate) => ["ENG-1", "ENG-3"].includes(gate.ticketKey))).toBe(true);
  });

  it("cuts Development's tickets by whose Linear says each is", async () => {
    const { deps } = await team();
    const page = bodyOf<TicketsPage>(await call(deps, "GET", "/api/development/tickets", QA));
    expect(keys(page.tickets)).toEqual(["ENG-12", "ENG-13"]);
    expect(page.view).toEqual({ view: "mine", canSwitch: false, linked: true });
  });

  it("gives an unassigned ticket someone sent to them alone, and one nobody sent to everyone", async () => {
    const { deps } = await team();
    // Insights' rows: who sent each ticket, as its runs say.
    const ran = (sentBy: string | null): RowRun => ({
      runId: `run-${sentBy ?? "none"}`,
      rev: 1,
      kind: "code",
      startedAt: NOW - 3_600_000,
      endedAt: null,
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
    const row = (key: string, sentBy: string | null) => ({ key, title: null, runs: [ran(sentBy)], merges: [], dropped: null, at: NOW });
    (deps.ui as { development: unknown }).development = { ...deps.ui.development, writes: taggedObjects() };
    await deps.ui.development.writes!.putJsonIf(INSIGHTS_TICKETS_KEY, { v: 1, rows: [row("ENG-3", QA.login), row("ENG-13", null)] }, { ifNoneMatch: "*" });
    expect(keys((await homeOf(deps, QA)).tickets)).toEqual(["ENG-2", "ENG-3"]);
    expect(keys((await homeOf(deps, DEV)).tickets)).toEqual(["ENG-1"]);
    expect(keys((await homeOf(deps, NEW)).tickets)).toEqual([]);
    // The backlog's unassigned ticket nobody sent is still everyone's.
    expect(keys((await homeOf(deps, NEW)).backlog)).toEqual(["ENG-13"]);
    // An admin's Everyone has it all.
    expect(keys((await homeOf(deps, OWNER, "?view=everyone")).tickets)).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4"]);
  });

  it("gives an unassigned ticket Autopilot worked that nobody sent to the person who created it in Linear, and leaves the backlog's everyone's", async () => {
    const { deps } = await team();
    const ran: RowRun = {
      runId: "run-label",
      rev: 1,
      kind: "code",
      startedAt: NOW - 3_600_000,
      endedAt: null,
      lostAt: null,
      repo: "example-org/backend",
      model: null,
      effort: null,
      sentBy: null,
      sentAt: null,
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
    };
    (deps.ui as { development: unknown }).development = { ...deps.ui.development, writes: taggedObjects() };
    const rows = { v: 1, rows: [{ key: "ENG-3", title: null, runs: [ran], merges: [], dropped: null, at: NOW, assignee: null, creator: QA_LINEAR.id }] };
    await deps.ui.development.writes!.putJsonIf(INSIGHTS_TICKETS_KEY, rows, { ifNoneMatch: "*" });
    expect(keys((await homeOf(deps, QA)).tickets)).toEqual(["ENG-2", "ENG-3"]);
    expect(keys((await homeOf(deps, DEV)).tickets)).toEqual(["ENG-1"]);
    // Never worked, so never in the rows: still everyone's to take.
    expect(keys((await homeOf(deps, DEV)).backlog)).toEqual(["ENG-11", "ENG-13"]);
  });

  it("asks Linear nothing more for tickets the board brought along", async () => {
    const { deps, looked } = await team();
    await homeOf(deps, DEV);
    expect(looked).toEqual([]);
  });
});

describe("an admin's switch: Me, and Everyone", () => {
  it("opens on Me, and gives everyone's tickets when asked", async () => {
    const { deps } = await team();
    const mine = await homeOf(deps, OWNER);
    expect(keys(mine.tickets)).toEqual(["ENG-3", "ENG-4"]);
    expect(mine.view).toEqual({ view: "mine", canSwitch: true, linked: true });
    const everyone = await homeOf(deps, OWNER, "?view=everyone");
    expect(keys(everyone.tickets)).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4"]);
    expect(keys(everyone.backlog)).toEqual(["ENG-11", "ENG-12", "ENG-13"]);
    expect(everyone.view).toEqual({ view: "everyone", canSwitch: true, linked: true });
  });

  it("lets an admin open and act on anyone's ticket", async () => {
    const { deps } = await team();
    const ticket = await call(deps, "GET", "/api/tickets/ENG-2/runs", OWNER);
    expect(ticket.statusCode).not.toBe(403);
  });
});

describe("another person's ticket, opened or acted on by a member", () => {
  it("says whose it is, and nothing of it, on every page of the ticket", async () => {
    const { deps } = await team();
    for (const path of ["/api/features/ENG-2", "/api/features/ENG-2/files", "/api/tickets/ENG-2", "/api/tickets/ENG-2/runs", "/api/features/eng-2"]) {
      const answer = await call(deps, "GET", path, DEV);
      expect([path, answer.statusCode, bodyOf(answer)]).toEqual([path, 403, { error: NOT_YOURS, ticket: "ENG-2", assignee: "Sam Lee" }]);
    }
  });

  it("refuses every action on it, before anything is done", async () => {
    const { deps, assigned } = await team({ issue: { ...structuredClone(ISSUE), identifier: "ENG-2", labels: [], assignee: QA_LINEAR } });
    for (const [path, body] of [
      ["/api/features/ENG-2/retry", { text: "Again", key: "post-1" }],
      ["/api/features/ENG-2/merge", { pulls: [] }],
      ["/api/features/ENG-2/drop", {}],
      ["/api/features/ENG-2/start-anyway", {}],
      ["/api/tickets/ENG-2", {}],
    ] as const) {
      const answer = await call(deps, "POST", path, DEV, body);
      expect([path, answer.statusCode, bodyOf(answer).error]).toEqual([path, 403, NOT_YOURS]);
    }
    const sent = await call(deps, "POST", "/api/send", DEV, { ticket: "ENG-2" });
    expect([sent.statusCode, bodyOf(sent)]).toEqual([403, { error: NOT_YOURS, ticket: "ENG-2", assignee: "Sam Lee" }]);
    expect(assigned).toEqual([]);
  });

  it("finds a run's ticket from the worker ECS has, and refuses its pages too", async () => {
    const { deps } = await team({
      recentTasks: [{ taskId: "0123456789abcdef0123456789abcdef", runId: "aaaaaaaaaaaa", lastStatus: "RUNNING", startedBy: "autopilot/eng-2" }],
    });
    for (const path of ["/api/runs/aaaaaaaaaaaa/events", "/api/runs/aaaaaaaaaaaa/said"]) {
      const answer = await call(deps, "GET", path, DEV);
      expect([path, answer.statusCode, bodyOf(answer).assignee]).toEqual([path, 403, "Sam Lee"]);
    }
    const stop = await call(deps, "POST", "/api/runs/aaaaaaaaaaaa/stop", DEV, {});
    expect(stop.statusCode).toBe(403);
    // The runs going now leave it out for them, and keep it for its own person.
    const active = (as: Caller) => call(deps, "GET", "/api/runs/active", as).then((answer) => bodyOf<ActiveRuns>(answer).runs.map((run) => run.ticketKey));
    expect(await active(DEV)).toEqual([]);
    expect(await active(QA)).toEqual(["ENG-2"]);
  });

  it("lets a member open their own ticket and an unassigned one", async () => {
    const { deps } = await team();
    for (const path of ["/api/tickets/ENG-1/runs", "/api/tickets/ENG-3/runs"]) {
      expect((await call(deps, "GET", path, DEV)).statusCode).not.toBe(403);
    }
  });

  it("keeps another person's tickets, and their pull requests, out of a member's search", async () => {
    const { deps } = await team();
    const hit = (kind: SearchHit["kind"], label: string, path: string | null): SearchHit => ({ kind, title: label, label, repo: null, path, url: "https://linear.app/x" });
    const results: SearchResults = {
      hits: [hit("ticket", "ENG-1", "/features/ENG-1"), hit("ticket", "ENG-2", "/run/ENG-2"), hit("pull", "#7", "/features/ENG-2"), hit("pull", "#8", null), hit("commit", "abc1234", null)],
    };
    const cut = await searchFor(deps, results, { everyone: false, linear: DEV_LINEAR.id, role: "member", person: null });
    expect(cut.hits.map((one) => one.label)).toEqual(["ENG-1", "#8", "abc1234"]);
  });
});

describe("taking an unassigned ticket", () => {
  const unassigned = () => ({ ...structuredClone(ISSUE), identifier: "ENG-3", labels: [], stateType: "backlog", assignee: null });

  it("assigns it to the person who sends it, before the label goes on", async () => {
    const { deps, assigned, asked } = await team({ issue: unassigned() });
    const sent = await call(deps, "POST", "/api/send", DEV, { ticket: "ENG-3" });
    expect(bodyOf(sent)).toEqual({ ok: true });
    expect(assigned).toEqual([[ISSUE.id, DEV_LINEAR.id]]);
    expect(asked.filter((what) => what.startsWith("linear label"))).toHaveLength(1);
  });

  it("leaves a ticket with an assignee as it is, and one sent by a person with no Linear account", async () => {
    const own = await team({ issue: { ...unassigned(), assignee: DEV_LINEAR } });
    expect(bodyOf(await call(own.deps, "POST", "/api/send", DEV, { ticket: "ENG-3" }))).toEqual({ ok: true });
    expect(own.assigned).toEqual([]);
    const nobody = await team({ issue: unassigned() });
    expect(bodyOf(await call(nobody.deps, "POST", "/api/send", NEW, { ticket: "ENG-3" }))).toEqual({ ok: true });
    expect(nobody.assigned).toEqual([]);
  });

  it("lets an admin send another person's ticket, and leaves it theirs", async () => {
    const { deps, assigned } = await team({ issue: { ...unassigned(), assignee: QA_LINEAR } });
    expect(bodyOf(await call(deps, "POST", "/api/send", OWNER, { ticket: "ENG-3" }))).toEqual({ ok: true });
    expect(assigned).toEqual([]);
  });

  it("names Linear, and puts no label on, when it cannot assign it", async () => {
    const { deps, asked } = await team({ issue: unassigned() });
    const base = deps.linear;
    deps.linear = async () => ({ ...(await base()), assign: async () => Promise.reject(new Error("forbidden")) });
    const sent = await call(deps, "POST", "/api/send", DEV, { ticket: "ENG-3" });
    expect([sent.statusCode, bodyOf(sent)]).toEqual([502, { error: "upstream", connector: "Linear" }]);
    expect(asked.filter((what) => what.startsWith("linear label"))).toEqual([]);
  });
});

describe("whose a run is", () => {
  it("is the ticket's assignee as it starts, with the person linked to them", async () => {
    const { deps } = await team();
    expect(await runOwnerOf(deps, DEV_LINEAR)).toEqual({ linear: "lin-dev", person: DEV.id, login: DEV.login });
    // An assignee nobody in Autopilot is linked to keeps their Linear account alone.
    expect(await runOwnerOf(deps, { id: "lin-else", name: "Someone" })).toEqual({ linear: "lin-else", person: null, login: null });
    expect(await runOwnerOf(deps, null)).toBeNull();
  });

  it("is kept on the run's record, and a record from before reads without it", () => {
    const owner = { linear: "lin-dev", person: DEV.id, login: DEV.login };
    const record = runStarted("aaaaaaaaaaaa", NOW, "subscription", { ticket: "ENG-1", kind: "code", repos: [], model: null, effort: null, sentBy: null, sentAt: null, owner });
    expect(readRunRecord(JSON.parse(JSON.stringify(record)), "aaaaaaaaaaaa")?.owner).toEqual(owner);
    const { owner: _gone, ...before } = record;
    expect(readRunRecord(before, "aaaaaaaaaaaa")?.owner).toBeNull();
    expect(readRunRecord({ ...record, owner: { linear: "bad id!" } }, "aaaaaaaaaaaa")?.owner).toBeNull();
  });
});

describe("lists of runs and pull requests", () => {
  const view = (over: Partial<View> = {}): View => ({ everyone: false, linear: DEV_LINEAR.id, role: "member", person: null, ...over });

  it("keeps a pull request of no ticket, and drops one of another person's", async () => {
    const { deps } = await team();
    const row = (number: number, ticketKey: string | null) => ({ number, ticketKey }) as PullsPage["pulls"][number];
    const page = { pulls: [row(1, "ENG-1"), row(2, "ENG-2"), row(3, null), row(4, "ENG-13")], unread: [], stale: [], more: false, canReview: true, generatedAt: at(0) } as PullsPage;
    const cut = await pullsFor(deps, page, view());
    expect(cut.pulls.map((pull) => pull.number)).toEqual([1, 3, 4]);
    expect((await pullsFor(deps, page, view({ everyone: true, role: "admin" }))).pulls).toHaveLength(4);
  });

  it("drops Runners' rows of another person's ticket, and the failed run beside them with it", async () => {
    const { deps } = await team();
    const row = (id: string, ticketKey: string | null, status = "passed") => ({ id, kind: "actions", ticketKey, status }) as unknown as RunnersData["runs"][number];
    const data = { runs: [row("a", "ENG-2", "failed"), row("b", null, "failed"), row("c", "ENG-1")], failedId: "a" } as RunnersData;
    const cut = await runnersFor(deps, data, view());
    expect(cut.runs.map((run) => run.id)).toEqual(["b", "c"]);
    expect(cut.failedId).toBe("b");
  });

  it("leaves a member only what belongs to no ticket when Linear cannot say whose they are", async () => {
    const { deps } = await team();
    const base = deps.linear;
    deps.linear = async () => ({ ...(await base()), assignees: async () => Promise.reject(new Error("down")) });
    const active = { runs: [{ ticketKey: "ENG-404" }, { ticketKey: null }], generatedAt: at(0) } as unknown as ActiveRuns;
    expect((await activeFor(deps, active, view())).runs).toEqual([{ ticketKey: null }]);
    expect((await activeFor(deps, active, view({ role: "admin" }))).runs).toHaveLength(2);
  });

  it("asks Linear about tickets it was not given, and keeps the answer a minute", async () => {
    const { deps, looked } = await team();
    await assigneesOf(deps, ["ENG-2", "ENG-12", "OPS-1"]);
    await assigneesOf(deps, ["ENG-2"]);
    expect(looked).toEqual([["ENG-2", "ENG-12"]]);
    deps.now = () => NOW + 61_000;
    await assigneesOf(deps, ["ENG-2"]);
    expect(looked).toHaveLength(2);
  });

  it("reads an admin's Everyone from the address, and a member's never", async () => {
    const { deps } = await team();
    const query = new URLSearchParams("view=everyone");
    const as = (role: "admin" | "member") => viewOf({ who: { v: 1, id: OWNER.id, login: OWNER.login, name: null, avatarUrl: null, exp: 0, role }, query, deps });
    expect((await as("admin")).everyone).toBe(true);
    expect((await as("member")).everyone).toBe(false);
  });
});

describe("alerts", () => {
  it("go to the people whose ticket it is: its assignee's browsers, or everyone's while nobody has it", async () => {
    const { deps } = await team();
    const push = pushing(deps, 201, { login: DEV.login, accountId: DEV.id });
    const OTHER = "https://fcm.googleapis.com/fcm/send/qa-browser";
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: unknown[] };
    list.browsers.push({ endpoint: OTHER, ...browserKeys(OTHER).subscription.keys, login: QA.login, accountId: QA.id, at: at(60) });
    await sendAlert(deps, questionsAlert("aaaaaaaaaaaa", "ENG-2", ["Which?"]), ORIGIN);
    expect(push.sent.map((request) => request.endpoint)).toEqual([OTHER]);
    push.sent.length = 0;
    await sendAlert(deps, questionsAlert("bbbbbbbbbbbb", "ENG-3", ["Which?"]), ORIGIN);
    expect(push.sent.map((request) => request.endpoint).sort()).toEqual([OTHER, PUSH_ENDPOINT].sort());
  });
});
