import { describe, expect, it } from "vitest";
import {
  INSIGHTS_TICKETS_KEY,
  NOT_YOURS,
  readRunRecord,
  runStarted,
  signRunToken,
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
import { UpstreamError } from "../src/home";
import { assigneesOf, runOwnerOf, viewOf, type View } from "../src/web/team/mine";
import { ticketOwner } from "../src/web/team/reviewers";
import { PEOPLE_KEY, type KeptPerson, type PeopleDoc } from "../src/web/team/people";
import { activeFor, pullsFor, runnersFor, searchFor } from "../src/web/team/shown";
import { PUSH_LIST_KEY, deliverAlert, questionsAlert, sendAlert } from "../src/web/alerts/push";
import { ALERTED_KEY, ALERT_RETRY_MS, claimAlert, retryAlerts, sendClaimed } from "../src/web/alerts/moments";
import { sessionCall } from "../src/web/runs/sessions";
import { STAMP_KEY } from "../src/stamp";
import { FLAKY_KEY } from "../src/web/ops/actions";
import { emptyOpsMemory } from "../src/web/ops/memory";
import { PUSH_ENDPOINT, browserKeys, pushing } from "./push-support";
import { BRANCH, ISSUE, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, madeUpOrg, noted, setup, taggedObjects, teamPortWith, type World } from "./world";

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

/** One run in Insights' rows, sent by `sentBy` (null: by the Linear label, nobody sent it). */
const rowRun = (sentBy: string | null): RowRun => ({
  runId: `run-${sentBy ?? "label"}`,
  rev: 1,
  kind: "code",
  startedAt: NOW - 3_600_000,
  endedAt: null,
  lostAt: null,
  repo: "example-org/backend",
  model: null,
  effort: null,
  sentBy,
  sentAt: sentBy === null ? null : NOW - 3_600_000,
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

/** Insights' rows, in a bucket of their own: each ticket sent by someone, or created by a Linear account. */
async function keepRows(deps: Deps, rows: readonly { key: string; sentBy?: string | null; creator?: string }[]) {
  (deps.ui as { development: unknown }).development = { ...deps.ui.development, writes: taggedObjects() };
  const value = {
    v: 1,
    rows: rows.map((one) => ({ key: one.key, title: null, runs: [rowRun(one.sentBy ?? null)], merges: [], dropped: null, at: NOW, ...(one.creator ? { assignee: null, creator: one.creator } : {}) })),
  };
  await deps.ui.development.writes!.putJsonIf(INSIGHTS_TICKETS_KEY, value, { ifNoneMatch: "*" });
}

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
      ["/api/features/ENG-2/start-over", { key: "post-1" }],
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

describe("an unassigned ticket another person sent or created, opened or acted on by a member", () => {
  /** ENG-3 has nobody in Linear; Insights' rows say qa-tester sent it. */
  const sentByQa = async (change: Partial<World> = {}) => {
    const made = await team(change);
    await keepRows(made.deps, [{ key: "ENG-3", sentBy: QA.login }, { key: "ENG-13" }]);
    return made;
  };
  const refusal = (by: "sent" | "created") => ({ error: NOT_YOURS, ticket: "ENG-3", assignee: QA.login, by });

  it("is refused at its door as the lists leave it out, saying who sent it", async () => {
    const { deps } = await sentByQa();
    expect(keys((await homeOf(deps, DEV)).tickets)).not.toContain("ENG-3");
    for (const path of ["/api/features/ENG-3", "/api/features/ENG-3/files", "/api/tickets/ENG-3", "/api/tickets/ENG-3/runs"]) {
      const answer = await call(deps, "GET", path, DEV);
      expect([path, answer.statusCode, bodyOf(answer)]).toEqual([path, 403, refusal("sent")]);
    }
    // A person with no Linear account linked is refused it too.
    expect((await call(deps, "GET", "/api/tickets/ENG-3/runs", NEW)).statusCode).toBe(403);
    // Its person and an admin open it, as their lists hold it.
    expect(keys((await homeOf(deps, QA)).tickets)).toContain("ENG-3");
    expect((await call(deps, "GET", "/api/tickets/ENG-3/runs", QA)).statusCode).not.toBe(403);
    expect((await call(deps, "GET", "/api/tickets/ENG-3/runs", OWNER)).statusCode).not.toBe(403);
    // An unassigned ticket nobody sent stays everyone's.
    expect((await call(deps, "GET", "/api/tickets/ENG-13/runs", DEV)).statusCode).not.toBe(403);
  });

  it("refuses every action on it, and its send, before anything is done", async () => {
    const { deps, assigned, asked } = await sentByQa({ issue: { ...structuredClone(ISSUE), identifier: "ENG-3", labels: [], stateType: "backlog", assignee: null } });
    for (const [path, body] of [
      ["/api/features/ENG-3/retry", { text: "Again", key: "post-1" }],
      ["/api/features/ENG-3/drop", {}],
      ["/api/features/ENG-3/start-anyway", {}],
      ["/api/tickets/ENG-3", {}],
    ] as const) {
      const answer = await call(deps, "POST", path, DEV, body);
      expect([path, answer.statusCode, bodyOf(answer)]).toEqual([path, 403, refusal("sent")]);
    }
    const sent = await call(deps, "POST", "/api/send", DEV, { ticket: "ENG-3" });
    expect([sent.statusCode, bodyOf(sent)]).toEqual([403, refusal("sent")]);
    expect(assigned).toEqual([]);
    expect(asked.filter((what) => what.startsWith("linear label"))).toEqual([]);
    // Its person sends it.
    expect(bodyOf(await call(deps, "POST", "/api/send", QA, { ticket: "ENG-3" }))).toEqual({ ok: true });
  });

  it("is refused by its run's address, and its run is not among a member's runs going now", async () => {
    const { deps } = await sentByQa({
      recentTasks: [{ taskId: "0123456789abcdef0123456789abcdef", runId: "aaaaaaaaaaaa", lastStatus: "RUNNING", startedBy: "autopilot/eng-3" }],
    });
    for (const path of ["/api/runs/aaaaaaaaaaaa/events", "/api/runs/aaaaaaaaaaaa/said"]) {
      const answer = await call(deps, "GET", path, DEV);
      expect([path, answer.statusCode, bodyOf(answer)]).toEqual([path, 403, refusal("sent")]);
    }
    expect((await call(deps, "POST", "/api/runs/aaaaaaaaaaaa/stop", DEV, {})).statusCode).toBe(403);
    expect((await call(deps, "GET", "/api/runs/aaaaaaaaaaaa/events", QA)).statusCode).not.toBe(403);
  });

  it("is its creator's when nobody sent it, at the door as in the lists", async () => {
    const { deps } = await team();
    await keepRows(deps, [{ key: "ENG-3", creator: QA_LINEAR.id }]);
    expect(keys((await homeOf(deps, DEV)).tickets)).not.toContain("ENG-3");
    const answer = await call(deps, "GET", "/api/tickets/ENG-3/runs", DEV);
    expect([answer.statusCode, bodyOf(answer)]).toEqual([403, refusal("created")]);
    expect((await call(deps, "GET", "/api/tickets/ENG-3/runs", QA)).statusCode).not.toBe(403);
  });

  it("names the person by the name they signed in with, when there is one", async () => {
    const { deps, bucket } = await sentByQa();
    const people = structuredClone(PEOPLE);
    people.people[QA.id]!.name = "Quinn Tester";
    bucket.saved.set(PEOPLE_KEY, people);
    deps.webMemory.people = undefined;
    expect(bodyOf(await call(deps, "GET", "/api/tickets/ENG-3/runs", DEV))).toEqual({ ...refusal("sent"), assignee: "Quinn Tester" });
  });

  it("refuses a draft from another person's ticket, which would read all of it", async () => {
    const { deps } = await sentByQa();
    for (const ticketKey of ["ENG-2", "ENG-3"]) {
      const answer = await call(deps, "POST", "/api/drafts", DEV, { draftId: "aaaaaaaaaaaa", text: "", ticketKey, repos: [] });
      expect([ticketKey, answer.statusCode, bodyOf(answer).error]).toEqual([ticketKey, 403, NOT_YOURS]);
    }
  });

  it("sends its alerts to its person's browsers alone", async () => {
    const { deps } = await sentByQa();
    const push = pushing(deps, 201, { login: DEV.login, accountId: DEV.id });
    const OTHER = "https://fcm.googleapis.com/fcm/send/qa-browser";
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: unknown[] };
    list.browsers.push({ endpoint: OTHER, ...browserKeys(OTHER).subscription.keys, login: QA.login, accountId: QA.id, at: at(60) });
    await sendAlert(deps, questionsAlert("aaaaaaaaaaaa", "ENG-3", ["Which?"]), ORIGIN);
    expect(push.sent.map((request) => request.endpoint)).toEqual([OTHER]);
    push.sent.length = 0;
    await sendAlert(deps, questionsAlert("bbbbbbbbbbbb", "ENG-13", ["Which?"]), ORIGIN);
    expect(push.sent.map((request) => request.endpoint).sort()).toEqual([OTHER, PUSH_ENDPOINT].sort());
  });
});

describe("who sent the unassigned tickets, when it cannot be read", () => {
  /** Insights' rows say qa-tester sent ENG-3; then the bucket stops answering for them, until `back()`. */
  async function rowsDown(change: Partial<World> = {}) {
    const made = await team(change);
    await keepRows(made.deps, [{ key: "ENG-3", sentBy: QA.login }]);
    const writes = made.deps.ui.development.writes!;
    let down = true;
    (made.deps.ui as { development: unknown }).development = {
      ...made.deps.ui.development,
      writes: {
        ...writes,
        getJsonTagged: async (key: string) => (down && key === INSIGHTS_TICKETS_KEY ? Promise.reject(new Error("S3 is down")) : writes.getJsonTagged(key)),
      },
    };
    return { ...made, back: () => (down = false) };
  }

  it("leaves the unassigned tickets out of a member's lists, and keeps their own by assignee", async () => {
    const { deps, back } = await rowsDown();
    const home = await homeOf(deps, DEV);
    expect(keys(home.tickets)).toEqual(["ENG-1"]);
    expect(keys(home.backlog)).toEqual(["ENG-11"]);
    expect(keys(bodyOf<TicketsPage>(await call(deps, "GET", "/api/development/tickets", DEV)).tickets)).toEqual(["ENG-11"]);
    // The one person an admin picked: as that person sees it.
    expect(keys((await homeOf(deps, OWNER, `?view=${QA.id}`)).tickets)).toEqual(["ENG-2"]);
    // What belongs to no ticket stays.
    const active = { runs: [{ ticketKey: "ENG-3" }, { ticketKey: null }], generatedAt: at(0) } as unknown as ActiveRuns;
    expect((await activeFor(deps, active, { everyone: false, linear: DEV_LINEAR.id, role: "member", person: null, login: DEV.login })).runs).toEqual([{ ticketKey: null }]);
    // Read again at the next call, never kept as "nobody sent them".
    back();
    expect(keys((await homeOf(deps, DEV)).tickets)).toEqual(["ENG-1"]);
    expect(keys((await homeOf(deps, NEW)).tickets)).toEqual([]);
    expect(keys((await homeOf(deps, QA)).tickets)).toEqual(["ENG-2", "ENG-3"]);
    expect(keys((await homeOf(deps, DEV)).backlog)).toEqual(["ENG-11", "ENG-13"]);
  });

  it("leaves an admin's own views as they were", async () => {
    const { deps } = await rowsDown();
    expect(keys((await homeOf(deps, OWNER)).tickets)).toEqual(["ENG-3", "ENG-4"]);
    expect(keys((await homeOf(deps, OWNER, "?view=everyone")).tickets)).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4"]);
    expect((await call(deps, "GET", "/api/tickets/ENG-3/runs", OWNER)).statusCode).not.toBe(502);
  });

  it("answers at the door and on Send that it could not ask, and changes nothing", async () => {
    const { deps, assigned, asked } = await rowsDown({ issue: { ...structuredClone(ISSUE), identifier: "ENG-3", labels: [], stateType: "backlog", assignee: null } });
    const opened = await call(deps, "GET", "/api/tickets/ENG-3/runs", DEV);
    expect([opened.statusCode, bodyOf(opened)]).toEqual([502, { error: "upstream", connector: "AWS" }]);
    const sent = await call(deps, "POST", "/api/send", DEV, { ticket: "ENG-3" });
    expect([sent.statusCode, bodyOf(sent)]).toEqual([502, { error: "upstream", connector: "AWS" }]);
    expect(assigned).toEqual([]);
    expect(asked.filter((what) => what.startsWith("linear label"))).toEqual([]);
    // A ticket of their own by assignee needs no rows: it opens.
    expect((await call(deps, "GET", "/api/tickets/ENG-1/runs", DEV)).statusCode).not.toBe(502);
  });

  it("does not let a ticket's own person count as nobody, to review their own ticket", async () => {
    const { deps } = await rowsDown();
    await expect(ticketOwner(deps, "ENG-3")).rejects.toBeInstanceOf(UpstreamError);
  });

  it("sends an alert of an unassigned ticket to nobody, and the tick tries it again until whose it is can be read", async () => {
    const { deps, back } = await rowsDown();
    let clock = NOW;
    deps.now = () => clock;
    const push = pushing(deps, 201, { login: DEV.login, accountId: DEV.id });
    const OTHER = "https://fcm.googleapis.com/fcm/send/qa-browser";
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: unknown[] };
    list.browsers.push({ endpoint: OTHER, ...browserKeys(OTHER).subscription.keys, login: QA.login, accountId: QA.id, at: at(60) });
    const alert = questionsAlert("aaaaaaaaaaaa", "ENG-3", ["Which?"]);
    expect(await claimAlert(push.objects, alert, ORIGIN, clock)).toBe(true);
    expect(await sendClaimed(deps, push.objects, alert, ORIGIN)).toBe(false);
    expect(push.sent).toEqual([]);
    expect(noted(deps)).toContain(`push | ${alert.id} not sent: whose its ticket is could not be read`);
    clock += 60_000;
    expect(await retryAlerts(deps)).toBe("");
    expect(push.sent).toEqual([]);
    // Readable again: it goes to its person's browsers alone, and is given.
    back();
    clock += 60_000;
    expect(await retryAlerts(deps)).toBe(`alerted ${alert.id} again`);
    expect(push.sent.map((request) => request.endpoint)).toEqual([OTHER]);
  });

  describe("Claude's asks on it", () => {
    const RUN = "cccccccccccc";
    const OTHER = "https://fcm.googleapis.com/fcm/send/qa-browser";
    const asked = { status: "blocked", summary: "Claude Code needs answers before it can write the export.", details: ["Which format should the export use?"] };
    const worker = (body: unknown) =>
      httpEvent("POST", "/runs/result", JSON.stringify(body), {
        authorization: `Bearer ${signRunToken({ v: 1, runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-3", repo: REPO, branch: BRANCH, exp: NOW / 1000 + 3600 }, RUN_KEY)}`,
        "content-type": "application/json",
      });
    const ask = {
      askId: "a0123456789ab",
      kind: "questions",
      questions: [{ question: "Which name should the manifest use?", header: "Name", options: [{ label: "Acme" }, { label: "Acme Co" }] }],
      waitUntil: new Date(NOW + 60 * 60_000).toISOString(),
    };

    /** ENG-3, sent by qa-tester while who sent it cannot be read; dev's browser and qa's take alerts; the clock moves. */
    async function asking() {
      const made = await rowsDown({ issue: { ...structuredClone(ISSUE), identifier: "ENG-3", assignee: null } });
      let clock = NOW;
      made.deps.now = () => clock;
      const push = pushing(made.deps, 201, { login: DEV.login, accountId: DEV.id });
      const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: unknown[] };
      list.browsers.push({ endpoint: OTHER, ...browserKeys(OTHER).subscription.keys, login: QA.login, accountId: QA.id, at: at(60) });
      const sessions = taggedObjects();
      made.deps.ui.runs = { ...made.deps.ui.runs, sessions: { ...sessions, getJson: async (key: string) => sessions.saved.get(key) ?? null } };
      const alerted = () => push.objects.saved.get(ALERTED_KEY) as { ids: string[]; pending?: Record<string, unknown> };
      const endpoints = () => push.sent.map((request) => request.endpoint);
      return { ...made, push, alerted, endpoints, later: (ms: number) => (clock += ms) };
    }

    it("tries a run's questions again until whose the ticket is can be read, then alerts its person alone, once", async () => {
      const { deps, back, alerted, endpoints, later } = await asking();
      const id = `ENG-3:${RUN}`;
      expect((await http(worker(asked), deps)).statusCode).toBe(200);
      expect(endpoints()).toEqual([]);
      expect(noted(deps)).toContain(`push | ${id} not sent: whose its ticket is could not be read`);
      expect(Object.keys(alerted().pending ?? {})).toEqual([id]);
      later(60_000);
      expect(await retryAlerts(deps)).toBe("");
      back();
      later(60_000);
      expect(await retryAlerts(deps)).toBe(`alerted ${id} again`);
      expect(endpoints()).toEqual([OTHER]);
      // The worker sends its result again, its answer lost: no second alert.
      expect((await http(worker(asked), deps)).statusCode).toBe(200);
      later(60_000);
      expect(await retryAlerts(deps)).toBe("");
      expect(endpoints()).toEqual([OTHER]);
      expect(alerted().ids).toEqual([id]);
    });

    it("tries a session's ask again until whose the ticket is can be read, then alerts its person alone, once", async () => {
      const { deps, back, alerted, endpoints, later } = await asking();
      const id = `session:${RUN}:${ask.askId}`;
      const send = () => sessionCall("/runs/ask", "", ask, { runId: RUN, issueKey: "ENG-3", repo: REPO }, deps, ORIGIN);
      expect((await send()).statusCode).toBe(200);
      expect(endpoints()).toEqual([]);
      expect(noted(deps)).toContain(`push | ${id} not sent: whose its ticket is could not be read`);
      later(60_000);
      expect(await retryAlerts(deps)).toBe("");
      back();
      later(60_000);
      expect(await retryAlerts(deps)).toBe(`alerted ${id} again`);
      expect(endpoints()).toEqual([OTHER]);
      // The same ask sent again, its answer lost: taken as done, and not alerted a second time.
      expect((await send()).statusCode).toBe(200);
      expect(endpoints()).toEqual([OTHER]);
      expect(alerted().ids).toEqual([id]);
    });

    it("gives an ask up after the retry time, and says so, as a stop", async () => {
      const { deps, back, alerted, endpoints, later } = await asking();
      const id = `ENG-3:${RUN}`;
      await http(worker(asked), deps);
      later(ALERT_RETRY_MS);
      expect(await retryAlerts(deps)).toBe("");
      expect(noted(deps)).toContain(`push | ${id} given up: no push service took it in ${ALERT_RETRY_MS / 60_000} minutes`);
      expect(alerted()).toMatchObject({ ids: [id], pending: {} });
      back();
      later(60_000);
      expect(await retryAlerts(deps)).toBe("");
      expect(endpoints()).toEqual([]);
    });

    it("sends a session's ask in the same call while whose the ticket is can be read, and never throws into it", async () => {
      const { deps, back, endpoints, push } = await asking();
      back();
      const run = { runId: RUN, issueKey: "ENG-3", repo: REPO };
      expect((await sessionCall("/runs/ask", "", ask, run, deps, ORIGIN)).statusCode).toBe(200);
      expect(endpoints()).toEqual([OTHER]);
      // The next ask, while the list of alerts cannot be written: noted, and the ask is still taken.
      push.objects.putJsonIf = async () => Promise.reject(new Error("S3 is down"));
      const next = { ...ask, askId: "a0123456789ac" };
      expect((await sessionCall("/runs/ask/close", "", { askId: ask.askId }, run, deps, ORIGIN)).statusCode).toBe(200);
      expect((await sessionCall("/runs/ask", "", next, run, deps, ORIGIN)).statusCode).toBe(200);
      expect(noted(deps)).toContain(`push | session:${RUN}:${next.askId} was not alerted: Error: S3 is down`);
      expect(endpoints()).toEqual([OTHER]);
    });
  });

  it("reads rows that are not there yet as nobody sent anything, and rows not in Autopilot's form as unread", async () => {
    const { deps } = await team();
    (deps.ui as { development: unknown }).development = { ...deps.ui.development, writes: taggedObjects() };
    expect(keys((await homeOf(deps, DEV)).tickets)).toEqual(["ENG-1", "ENG-3"]);
    expect((await call(deps, "GET", "/api/tickets/ENG-3/runs", DEV)).statusCode).not.toBe(502);
    deps.webMemory.senders = undefined;
    await deps.ui.development.writes!.putJsonIf(INSIGHTS_TICKETS_KEY, { v: 9, rows: "later" }, { ifNoneMatch: "*" });
    expect(keys((await homeOf(deps, DEV)).tickets)).toEqual(["ENG-1"]);
    expect((await call(deps, "GET", "/api/tickets/ENG-3/runs", DEV)).statusCode).toBe(502);
  });

  it("counts the people's links it needs for a creator as part of the read", async () => {
    const { deps, bucket } = await team();
    await keepRows(deps, [{ key: "ENG-3", creator: QA_LINEAR.id }]);
    const people = bucket.getJsonTagged;
    bucket.getJsonTagged = async (key) => (key === PEOPLE_KEY ? Promise.reject(new Error("S3 is down")) : people(key));
    deps.webMemory.people = undefined;
    deps.webMemory.senders = undefined;
    expect((await call(deps, "GET", "/api/tickets/ENG-3/runs", DEV)).statusCode).toBe(502);
  });
});

/**
 * The bucket the change stamp and the picks are kept in, as every copy of the function sees it.
 * `move()` is another copy moving the stamp: a ticket Linear says changed, a save in Settings, Team.
 */
function stampBucket(deps: Deps) {
  const saved = new Map<string, unknown>();
  const tagged = taggedObjects(saved);
  let moves = 0;
  const objects = {
    ...tagged,
    getJson: async (key: string) => structuredClone(saved.get(key) ?? null),
    putJson: async (key: string, value: unknown) => void saved.set(key, structuredClone(value)),
    uploadUrl: async () => "https://example.com/upload",
    downloadUrl: async () => "https://example.com/download",
  };
  deps.ui.objects = objects;
  return { saved, objects, move: () => saved.set(STAMP_KEY, { stamp: `another copy ${++moves}` }) };
}

describe("the door after a change another copy of the function made", () => {
  /** A warm copy: DEV opened ENG-1, their own, so this copy keeps whose it is and DEV's links. Linear's answer then changes by `owners`. */
  async function warm() {
    const made = await team();
    const owners: Record<string, LinearAssignee | null> = { ...OWNERS };
    const base = made.deps.linear;
    made.deps.linear = async () => ({
      ...(await base()),
      assignees: async (_team: string, asked: readonly string[]) => new Map(asked.flatMap((key) => (key in owners ? [[key, owners[key]!] as const] : []))),
    });
    const stamp = stampBucket(made.deps);
    expect((await call(made.deps, "GET", "/api/tickets/ENG-1/runs", DEV)).statusCode).toBe(200);
    // A moment later, by this copy's clock.
    made.deps.now = () => NOW + 1_000;
    return { ...made, owners, ...stamp };
  }
  const drop = (deps: Deps, as: Caller) => call(deps, "POST", "/api/features/ENG-1/drop", as, {});
  const refusedAs = (name: string) => ({ error: NOT_YOURS, ticket: "ENG-1", assignee: name });

  it("refuses a write on a ticket reassigned since, as a read is refused", async () => {
    const { deps, owners, move } = await warm();
    owners["ENG-1"] = QA_LINEAR;
    move();
    const write = await drop(deps, DEV);
    expect([write.statusCode, bodyOf(write)]).toEqual([403, refusedAs("Sam Lee")]);
    const read = await call(deps, "GET", "/api/tickets/ENG-1/runs", DEV);
    expect([read.statusCode, bodyOf(read)]).toEqual([403, refusedAs("Sam Lee")]);
    // Its person now, and an admin, are let in.
    expect((await drop(deps, QA)).statusCode).not.toBe(403);
    expect((await drop(deps, OWNER)).statusCode).not.toBe(403);
  });

  it("refuses a write once the person's Linear account is linked to another person", async () => {
    const { deps, bucket, move } = await warm();
    const people = structuredClone(PEOPLE);
    people.people[NEW.id]!.linear = people.people[DEV.id]!.linear;
    people.people[DEV.id]!.linear = null;
    bucket.saved.set(PEOPLE_KEY, people);
    move();
    const write = await drop(deps, DEV);
    expect([write.statusCode, bodyOf(write)]).toEqual([403, refusedAs("Backend Dev")]);
    expect((await drop(deps, NEW)).statusCode).not.toBe(403);
  });

  it("goes on with what it kept while nothing has changed, and while it cannot look at the stamp", async () => {
    const { deps, owners, objects } = await warm();
    owners["ENG-1"] = QA_LINEAR;
    // Linear's word kept in the last minute stands until the stamp moves, for a write as for a read.
    expect((await drop(deps, DEV)).statusCode).not.toBe(403);
    objects.getJson = async () => Promise.reject(new Error("S3 is down"));
    expect((await drop(deps, DEV)).statusCode).not.toBe(403);
  });

  /** The people's links stop answering in the team's bucket. */
  const linksDown = (bucket: ReturnType<typeof taggedObjects>) => {
    const read = bucket.getJsonTagged;
    bucket.getJsonTagged = async (key) => (key === PEOPLE_KEY ? Promise.reject(new Error("S3 is down")) : read(key));
  };
  const COULD_NOT_ASK = [502, { error: "upstream", connector: "AWS" }];

  it("answers that it could not ask when the links are due and cannot be read, never by the copy kept before", async () => {
    for (const due of ["moved", "a minute old"] as const) {
      const { deps, bucket, move } = await warm();
      linksDown(bucket);
      if (due === "moved") move();
      else deps.now = () => NOW + 61_000;
      const write = await drop(deps, DEV);
      expect([due, write.statusCode, bodyOf(write)]).toEqual([due, ...COULD_NOT_ASK]);
      const read = await call(deps, "GET", "/api/tickets/ENG-1/runs", DEV);
      expect([due, read.statusCode, bodyOf(read)]).toEqual([due, ...COULD_NOT_ASK]);
      const sent = await call(deps, "POST", "/api/send", DEV, { ticket: "ENG-1" });
      expect([due, sent.statusCode, bodyOf(sent)]).toEqual([due, ...COULD_NOT_ASK]);
      // An admin is let in as before.
      expect((await drop(deps, OWNER)).statusCode).not.toBe(502);
      // Lists and the frame go on with the copy kept before.
      expect(keys((await homeOf(deps, DEV)).tickets)).toEqual(["ENG-1", "ENG-3"]);
      expect((await call(deps, "GET", "/api/shell", DEV)).statusCode).toBe(200);
    }
  });

  it("finds who created an unassigned ticket by links as fresh as its own, not by what a list kept on older ones", async () => {
    const { deps, bucket } = await team();
    await keepRows(deps, [{ key: "ENG-3", creator: DEV_LINEAR.id }]);
    expect((await call(deps, "GET", "/api/tickets/ENG-1/runs", DEV)).statusCode).toBe(200);
    // A list, 50 seconds on, keeps whose ENG-3 is, by the links read at the start.
    deps.now = () => NOW + 50_000;
    expect(keys((await homeOf(deps, DEV)).tickets)).toContain("ENG-3");
    // DEV's Linear account is linked to the new hire since; the links are over a minute old.
    const people = structuredClone(PEOPLE);
    people.people[NEW.id]!.linear = people.people[DEV.id]!.linear;
    people.people[DEV.id]!.linear = null;
    bucket.saved.set(PEOPLE_KEY, people);
    deps.now = () => NOW + 70_000;
    const answer = await call(deps, "GET", "/api/tickets/ENG-3/runs", DEV);
    expect([answer.statusCode, bodyOf(answer)]).toEqual([403, { error: NOT_YOURS, ticket: "ENG-3", assignee: NEW.login, by: "created" }]);
  });

  it("lets a call in on links kept within the minute and after the last change, while the bucket does not answer", async () => {
    const { deps, bucket } = await warm();
    linksDown(bucket);
    expect((await drop(deps, DEV)).statusCode).not.toBe(502);
    expect((await drop(deps, DEV)).statusCode).not.toBe(403);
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

describe("an unassigned ticket a person with no Linear account sent, before its first run", () => {
  const unassigned = () => ({ ...structuredClone(ISSUE), identifier: "ENG-3", labels: [], stateType: "backlog", assignee: null });
  /** A copy with a bucket for picks; nothing in Insights' rows yet: no run of ENG-3 has started. */
  async function sending(change: Partial<World> = {}) {
    const made = await team({ issue: unassigned(), ...change });
    return { ...made, ...stampBucket(made.deps) };
  }
  const opens = (deps: Deps, as: Caller) => call(deps, "GET", "/api/tickets/ENG-3/runs", as);
  const PICK = "config/claude/ENG-3.json";
  const theirs = (login: string, by: "sent" | "created" = "sent") => ({ error: NOT_YOURS, ticket: "ENG-3", assignee: login, by });
  /** A pick kept for ENG-3, as a Send leaves it: marked as sent by `sent` (left out: a pick kept before the mark was). */
  const pick = (by: string, sent?: string) => ({ v: 1, model: "claude-opus-5-6", effort: "max", by, at: at(5), ...(sent ? { sent: { by: sent, at: at(5) } } : {}) });

  it("is the sender's from the Send on: another member is refused at once, with the sender's name", async () => {
    const { deps, saved } = await sending();
    // Nobody's before the Send.
    expect((await opens(deps, QA)).statusCode).toBe(200);
    expect(bodyOf(await call(deps, "POST", "/api/send", NEW, { ticket: "ENG-3" }))).toEqual({ ok: true });
    expect(saved.get(PICK)).toMatchObject({ by: NEW.login, sent: { by: NEW.login, at: at(0) } });
    for (const as of [QA, DEV]) {
      const answer = await opens(deps, as);
      expect([as.login, answer.statusCode, bodyOf(answer)]).toEqual([as.login, 403, theirs(NEW.login)]);
    }
    const drop = await call(deps, "POST", "/api/features/ENG-3/drop", DEV, {});
    expect([drop.statusCode, bodyOf(drop)]).toEqual([403, theirs(NEW.login)]);
    // The sender, and an admin, are let in.
    expect((await opens(deps, NEW)).statusCode).toBe(200);
    expect((await opens(deps, OWNER)).statusCode).toBe(200);
    // However long the start waits: read again from the bucket, the mark holds.
    deps.now = () => NOW + 30 * 60_000;
    expect(bodyOf(await opens(deps, QA))).toEqual(theirs(NEW.login));
  });

  it("stays nobody's when the Send did not put the label on", async () => {
    for (const how of ["no label", "Linear failed"] as const) {
      const { deps, saved } = await sending(how === "no label" ? { noLabel: true } : {});
      if (how === "Linear failed") {
        const base = deps.linear;
        deps.linear = async () => ({ ...(await base()), addLabel: async () => Promise.reject(new Error("Linear answered 503")) });
      }
      expect((await call(deps, "POST", "/api/send", NEW, { ticket: "ENG-3" })).statusCode).toBe(how === "no label" ? 409 : 502);
      expect([how, saved.get(PICK)]).toEqual([how, expect.not.objectContaining({ sent: expect.anything() })]);
      expect([how, (await opens(deps, QA)).statusCode]).toEqual([how, 200]);
    }
  });

  it("keeps the mark of the last Send that put the label on, when a later one did not", async () => {
    const { deps, saved } = await sending({ noLabel: true });
    saved.set(PICK, pick(NEW.login, NEW.login));
    // An admin set at install, with no Linear account linked either, sends it again.
    expect((await call(deps, "POST", "/api/send", FIXED, { ticket: "ENG-3" })).statusCode).toBe(409);
    expect(saved.get(PICK)).toMatchObject({ by: FIXED.login, sent: { by: NEW.login } });
    expect(bodyOf(await opens(deps, QA))).toEqual(theirs(NEW.login));
  });

  it("goes by Insights' rows when they name who sent it, and by the pick before a creator", async () => {
    const named = await sending();
    await keepRows(named.deps, [{ key: "ENG-3", sentBy: QA.login }]);
    named.saved.set(PICK, pick(NEW.login, NEW.login));
    expect(bodyOf(await opens(named.deps, NEW))).toEqual(theirs(QA.login));
    expect((await opens(named.deps, QA)).statusCode).toBe(200);

    const created = await sending();
    await keepRows(created.deps, [{ key: "ENG-3", creator: QA_LINEAR.id }]);
    created.saved.set(PICK, pick(NEW.login, NEW.login));
    expect(bodyOf(await opens(created.deps, QA))).toEqual(theirs(NEW.login));
    expect((await opens(created.deps, NEW)).statusCode).toBe(200);

    // A run that started long after the Send names nobody: the pick still says who sent it.
    const late = await sending();
    await keepRows(late.deps, [{ key: "ENG-3" }]);
    late.saved.set(PICK, pick(NEW.login, NEW.login));
    expect(bodyOf(await opens(late.deps, QA))).toEqual(theirs(NEW.login));
  });

  it("reads a pick kept before the mark was as saying nothing of who sent it", async () => {
    const { deps, saved } = await sending();
    saved.set(PICK, pick(NEW.login));
    expect((await opens(deps, QA)).statusCode).toBe(200);
  });

  it("answers that it could not ask when the pick cannot be read, and never takes it for nobody's", async () => {
    const { deps, objects } = await sending();
    const read = objects.getJson;
    objects.getJson = async (key) => (key === PICK ? Promise.reject(new Error("S3 is down")) : read(key));
    const answer = await opens(deps, QA);
    expect([answer.statusCode, bodyOf(answer)]).toEqual([502, { error: "upstream", connector: "AWS" }]);
    // A ticket with an assignee needs no pick.
    expect((await call(deps, "GET", "/api/tickets/ENG-1/runs", DEV)).statusCode).toBe(200);
  });
});

describe("marking a run flaky, or taking the mark off", () => {
  /** GitHub's Actions runs of the backend: 41 on ENG-2's branch (Sam Lee's), 42 on ENG-1's (DEV's), 43 on main (no ticket). */
  const RUNS: Record<number, { branch: string; title: string }> = {
    41: { branch: "autopilot/eng-2-rate-limit", title: "Rate limit" },
    42: { branch: "autopilot/eng-1-endpoint", title: "Endpoint" },
    43: { branch: "main", title: "Deploy" },
  };
  async function actions() {
    const made = await team();
    const writes = taggedObjects();
    const github = { down: false };
    made.deps.ui.ops = {
      writes,
      memory: emptyOpsMemory(),
      actions: () => ({
        run: async (id: number) => {
          if (github.down) throw new Error("GitHub answered 502");
          return id in RUNS ? ({ id, runAttempt: 1, ...RUNS[id] } as never) : null;
        },
      }),
    } as never;
    const flaky = async (as: Caller, run: number, mark: boolean) => {
      const answer = await call(made.deps, "POST", "/api/runners/flaky", as, { runnerId: `gh-backend-${run}`, flaky: mark });
      return [answer.statusCode, bodyOf(answer)];
    };
    const marked = () => ((writes.saved.get(FLAKY_KEY) as { runs: { id: string }[] } | undefined)?.runs ?? []).map((one) => one.id);
    return { ...made, writes, github, flaky, marked };
  }
  const SAM_LEES = { error: NOT_YOURS, ticket: "ENG-2", assignee: "Sam Lee" };

  it("refuses a member another person's run, both ways, and lets them mark their own and a run of no ticket", async () => {
    const { flaky, marked, writes } = await actions();
    expect(await flaky(DEV, 41, true)).toEqual([403, SAM_LEES]);
    expect(marked()).toEqual([]);
    expect(await flaky(QA, 41, true)).toEqual([200, { runnerId: "gh-backend-41", flaky: true }]);
    expect(await flaky(DEV, 41, false)).toEqual([403, SAM_LEES]);
    expect(marked()).toEqual(["gh-backend-41"]);
    for (const run of [42, 43]) {
      expect(await flaky(DEV, run, true)).toEqual([200, { runnerId: `gh-backend-${run}`, flaky: true }]);
      expect(await flaky(DEV, run, false)).toEqual([200, { runnerId: `gh-backend-${run}`, flaky: false }]);
    }
    expect(marked()).toEqual(["gh-backend-41"]);
    // An admin marks and takes the mark off any.
    expect(await flaky(OWNER, 41, false)).toEqual([200, { runnerId: "gh-backend-41", flaky: false }]);
    expect(writes.saved.get(FLAKY_KEY)).toEqual({ v: 1, runs: [] });
  });

  it("lets only an admin take the mark off a run GitHub no longer has, or cannot be asked about", async () => {
    const { flaky, marked, writes, github } = await actions();
    writes.saved.set(FLAKY_KEY, { v: 1, runs: [{ id: "gh-backend-99", by: QA.login, at: at(60) }, { id: "gh-backend-41", by: QA.login, at: at(60) }] });
    expect(await flaky(DEV, 99, false)).toEqual([404, { error: "no such run" }]);
    expect(await flaky(DEV, 99, true)).toEqual([404, { error: "no such run" }]);
    expect(await flaky(OWNER, 99, true)).toEqual([404, { error: "no such run" }]);
    expect(marked()).toEqual(["gh-backend-99", "gh-backend-41"]);
    expect(await flaky(OWNER, 99, false)).toEqual([200, { runnerId: "gh-backend-99", flaky: false }]);
    github.down = true;
    expect(await flaky(DEV, 41, false)).toEqual([502, { error: "upstream", connector: "GitHub" }]);
    expect(await flaky(OWNER, 41, false)).toEqual([200, { runnerId: "gh-backend-41", flaky: false }]);
    expect(marked()).toEqual([]);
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

  it("go to nobody, and count as not given, while Linear or the people's links cannot say whose their ticket is", async () => {
    const { deps, bucket } = await team();
    const push = pushing(deps, 201, { login: DEV.login, accountId: DEV.id });
    const OTHER = "https://fcm.googleapis.com/fcm/send/qa-browser";
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: unknown[] };
    list.browsers.push({ endpoint: OTHER, ...browserKeys(OTHER).subscription.keys, login: QA.login, accountId: QA.id, at: at(60) });
    const ofEng2 = (id: string) => questionsAlert(id, "ENG-2", ["Which?"]);

    const base = deps.linear;
    deps.linear = async () => ({ ...(await base()), assignees: async () => Promise.reject(new Error("Linear answered 503")) });
    expect(await deliverAlert(deps, ofEng2("aaaaaaaaaaaa"), ORIGIN)).toBe(false);
    expect(push.sent).toEqual([]);
    // One addressed to named accounts, and one of no ticket, go as before.
    expect(await deliverAlert(deps, ofEng2("bbbbbbbbbbbb"), ORIGIN, [DEV.id])).toBe(true);
    expect(await deliverAlert(deps, { id: "test:1", title: "Test", body: "A test alert.", path: "/" }, ORIGIN)).toBe(true);
    expect(push.sent.map((request) => request.endpoint).sort()).toEqual([PUSH_ENDPOINT, PUSH_ENDPOINT, OTHER].sort());
    push.sent.length = 0;
    deps.linear = base;

    // The people's links cannot be read, and none is kept.
    const read = bucket.getJsonTagged;
    bucket.getJsonTagged = async (key) => (key === PEOPLE_KEY ? Promise.reject(new Error("S3 is down")) : read(key));
    deps.webMemory.people = undefined;
    expect(await deliverAlert(deps, ofEng2("cccccccccccc"), ORIGIN)).toBe(false);
    expect(push.sent).toEqual([]);
    // With a copy kept before, alerts go by it, as before.
    deps.webMemory.people = { at: NOW - 120_000, doc: structuredClone(PEOPLE) };
    expect(await deliverAlert(deps, ofEng2("dddddddddddd"), ORIGIN)).toBe(true);
    expect(push.sent.map((request) => request.endpoint)).toEqual([OTHER]);
  });
});
