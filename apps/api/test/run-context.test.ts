import { describe, expect, it } from "vitest";
import {
  CONTEXT_LIMITS,
  INSIGHTS_TICKETS_KEY,
  ledgerKey,
  readLedger,
  readRunRecord,
  runRecordKey,
  signRunToken,
  signTaskToken,
  withEntry,
  type Ask,
  type FeatureDetail,
  type InsightsRow,
  type RunClaims,
  type RunInput,
  type TicketFile,
  type TicketHistory,
} from "@autopilot/core";
import type { OpenPull, PullDetail, PullsReader } from "@autopilot/connectors/github-pulls";
import type { BlockingIssue, LinearAssignee, LinearTeamPerson } from "@autopilot/connectors/linear";
import type { OrgMember } from "@autopilot/connectors/github";
import * as say from "../src/messages";
import type { Deps } from "../src/ports";
import { NOT_NOW, standsOf, ticketCard } from "../src/run-context";
import { WAITS_KEY } from "../src/waits";
import { explainKey, type ExplainRecord } from "../src/web/development/explanations";
import type { FeatureIssue } from "../src/web/development/linear";
import { keepOwnPull } from "../src/web/development/own-pulls";
import type { DevelopmentPort } from "../src/web/development/port";
import { refreshMembers } from "../src/web/team/members";
import { PEOPLE_KEY, type KeptPerson, type PeopleDoc } from "../src/web/team/people";
import { BRANCH, ISSUE, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, madeUpOrg, setup, taggedObjects, teamPortWith, type World } from "./world";

/**
 * What a coding run may find out beyond its own repository (run-context.ts): another ticket's card,
 * a read-only token for another repository in Settings, and the tickets linked to its own in its
 * input. Linear, GitHub and the bucket are made up.
 */

const RUN = "aaaa11112222";
const claims = (change: Partial<RunClaims> = {}): RunClaims => ({
  v: 1,
  runId: RUN,
  issueId: ISSUE.id,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 600,
  ...change,
} as RunClaims);
const asWorker = (path: string, body: unknown, token = signRunToken(claims(), RUN_KEY)) =>
  httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` });
const bodyOf = <T = Record<string, unknown>>(response: { body: string }) => JSON.parse(response.body) as T;
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const BACKEND = "acme/api";
const OTHER_RUN = "bbbb11112222";

/** A ticket as the page's reader gets it from Linear. */
function featureIssue(key: string, change: Partial<FeatureIssue> = {}): FeatureIssue {
  return {
    id: `issue-${key}`,
    identifier: key,
    title: `Members endpoint for ${key}`,
    description: "Add GET /groups/:id/members. It returns each member's name and role.",
    url: `https://linear.app/example/issue/${key}/members`,
    updatedAt: at(10),
    teamKey: "ENG",
    stateName: "In Review",
    stateType: "started",
    labels: [{ id: "label-autopilot", name: "Autopilot" }],
    comments: [],
    moreComments: false,
    ...change,
  };
}

/** ENG-12: worked by Autopilot on the backend, its pull request #31 open. */
function worked12(): FeatureIssue {
  const runClaims = claims({ runId: OTHER_RUN, issueId: "issue-ENG-12", issueKey: "ENG-12", repo: BACKEND, branch: "autopilot/eng-12-members" });
  const notes = [
    say.startedComment({ repo: BACKEND, branch: "autopilot/eng-12-members", runId: OTHER_RUN, taskId: "task-1" }),
    say.resultComment(runClaims, { status: "pr_opened", summary: "Added the members endpoint.", prUrl: `https://github.com/${BACKEND}/pull/31`, prNumber: 31 }),
  ];
  return featureIssue("ENG-12", {
    comments: notes.map((body, index) => ({ id: `note-${index}`, body, createdAt: at(60 - index * 30), user: { name: "Autopilot", avatarUrl: null, me: true } })),
  });
}

const sha = (n: number) => n.toString(16).padStart(40, "0");
const PULL_31: OpenPull = {
  number: 31,
  title: "ENG-12 members endpoint",
  url: `https://github.com/${BACKEND}/pull/31`,
  draft: false,
  author: { login: "autopilot[bot]", bot: true },
  branch: "autopilot/eng-12-members",
  headSha: sha(31),
  createdAt: at(40),
  updatedAt: at(20),
  body: "",
  checks: "passed",
  reviews: [],
  reviewsAsked: 0,
  comments: [],
};
const DETAIL_31: PullDetail = {
  ...PULL_31,
  state: "open",
  mergedAt: null,
  closedAt: null,
  mergedBy: null,
  mergeable: true,
  files: 3,
  additions: 80,
  deletions: 2,
  checkList: [],
  checksComplete: true,
};

/** A reader of one repository's pull requests: #31 on the backend, nothing elsewhere. */
function reader(name: string): PullsReader {
  const mine = name === "api";
  const { checks: _c, checkList: _l, checksComplete: _x, ...bare } = DETAIL_31;
  const { checks: _o, ...listed } = PULL_31;
  return {
    openPulls: async () => ({ pulls: mine ? [structuredClone(listed)] : [], more: false }),
    pull: async (number) => (mine && number === 31 ? structuredClone(bare) : null),
    checks: async () => ({ word: "passed", list: [], complete: true }),
    commits: async () => [],
    suites: async () => ({ running: 0, failed: 0, complete: true }),
    commit: async () => null,
  } as PullsReader;
}

/**
 * The function with the page's reader made up: Linear has `issues`, GitHub #31, the bucket the
 * records. `linearDown`: Linear does not answer the page's read.
 */
function world(issues: FeatureIssue[] = [worked12()], change: Partial<World> = {}) {
  const made = setup(change);
  const bucket = taggedObjects();
  const state = { linearDown: false, started: 0 };
  const port: DevelopmentPort = {
    github: (_owner, name) => reader(name),
    githubToMerge: () => {
      throw new Error("no merge here");
    },
    linear: async () =>
      ({
        feature: async (key: string) => {
          if (state.linearDown) throw new Error("Linear does not answer");
          return structuredClone(issues.find((each) => each.identifier === key) ?? null);
        },
        comment: async () => null,
        stateOf: async (id: string) => issues.find((each) => each.id === id)?.stateType ?? null,
        descriptionOf: async () => null,
        setDescription: async () => undefined,
        removeLabel: async () => undefined,
        postComment: async () => undefined,
        reopen: async () => null,
      }) as never,
    writes: bucket,
  };
  made.deps.ui.development = port;
  const ledger = new Map<string, unknown>();
  made.deps.ui.runs = { sessions: { getJson: async (key: string) => structuredClone(ledger.get(key) ?? null) } } as never;
  // Nothing is started by a lookup: any launch would be counted here.
  const launch = made.deps.launcher.launch;
  made.deps.launcher.launch = async (input) => {
    state.started += 1;
    return await launch(input);
  };
  return { ...made, bucket, ledger, state };
}

const ASKED: Ask = {
  askId: "a0123456789ab",
  kind: "questions",
  questions: [
    {
      question: "Does the list include members who left the group?",
      header: "Left members",
      options: [{ label: "Yes, marked as left" }, { label: "No" }],
    },
  ],
};
const PLANNED: Ask = { askId: "a0123456789ac", kind: "plan", plan: { summary: "Add the members endpoint.", steps: ["Read the group's members", "Answer name and role"] } };

/** ENG-12's ledger: its plan approved, and one question answered. */
function ledgerOf12(): unknown {
  let ledger = readLedger(null, "ENG-12");
  ledger = withEntry(ledger, { kind: "answer", runId: OTHER_RUN, at: at(90), ask: PLANNED, answer: { kind: "plan", approved: true }, by: "sample-lead" })!;
  ledger = withEntry(ledger, { kind: "answer", runId: OTHER_RUN, at: at(80), ask: ASKED, answer: { kind: "questions", answers: [{ picked: ["No"] }] }, by: "sample-lead" })!;
  return ledger;
}

const EXPLAINED_31: ExplainRecord = {
  v: 1,
  repo: BACKEND,
  pull: 31,
  state: "ready",
  runId: OTHER_RUN,
  by: "run bbbb11112222",
  headSha: sha(31),
  startedAt: NOW - 1_000_000,
  endedAt: NOW - 900_000,
  ticket: { key: "ENG-12", title: "Members endpoint", description: "" },
  explanation: {
    problem: "Groups had no way to list their members.",
    fix: "A new route reads the members and answers each one's name and role.",
    files: [{ path: "src/groups/members.ts", note: "the new route" }],
    check: [],
    headSha: sha(31),
    at: at(15),
  },
};

const lookUp = (deps: Deps, key: unknown, token?: string) => http(asWorker("/runs/ticket", { key }, token), deps);
const readRepo = (deps: Deps, body: unknown, token?: string) => http(asWorker("/runs/repository", body, token), deps);

describe("a run's lookup of another ticket", () => {
  it("answers the card of a ticket Autopilot worked: its text, where it stands, its pull request with the kept explanation, its plan and its answers", async () => {
    const { deps, bucket, ledger, state } = world();
    ledger.set(ledgerKey("ENG-12"), ledgerOf12());
    bucket.saved.set(explainKey({ owner: "acme", name: "api" }, 31), EXPLAINED_31);
    const response = await lookUp(deps, "eng-12");
    expect(response.statusCode).toBe(200);
    const { card } = bodyOf<{ card: string }>(response);
    expect(card).toContain("ENG-12: Members endpoint for ENG-12");
    expect(card).toContain("Link: https://linear.app/example/issue/ENG-12/members");
    expect(card).toContain("In Linear: In Review");
    expect(card).toMatch(/In Autopilot: [A-Z]/);
    expect(card).toContain("Add GET /groups/:id/members.");
    expect(card).toContain(`- backend: pull request #31 (open), branch autopilot/eng-12-members, https://github.com/${BACKEND}/pull/31`);
    expect(card).toContain("A new route reads the members");
    expect(card).toContain("- src/groups/members.ts: the new route");
    expect(card).toContain("The plan sample-lead approved on");
    expect(card).toContain("1. Read the group's members");
    expect(card).toContain("Q: Does the list include members who left the group?");
    expect(card).toContain("A (sample-lead,");
    expect(card.length).toBeLessThanOrEqual(CONTEXT_LIMITS.card);
    // Nothing was started: no explanation, no task.
    expect(state.started).toBe(0);
    expect((bucket.saved.get(explainKey({ owner: "acme", name: "api" }, 31)) as ExplainRecord).state).toBe("ready");
  });

  it("answers Linear's title, state and text for a ticket Autopilot never worked, and says it holds no record", async () => {
    const { deps } = world([featureIssue("ENG-7", { labels: [], title: "Group roles", description: "Members have a role: owner or member." })]);
    const { card } = bodyOf<{ card: string }>(await lookUp(deps, "ENG-7"));
    expect(card).toContain("ENG-7: Group roles");
    expect(card).toContain("In Linear: In Review");
    expect(card).toContain("Members have a role: owner or member.");
    expect(card).toContain("Autopilot holds no record of this ticket: it never worked it.");
    expect(card).not.toContain("pull request");
  });

  it("refuses in words a key that is not the team's, the run's own ticket, a ticket Linear does not have, and a key that is none", async () => {
    const { deps } = world();
    expect(bodyOf(await lookUp(deps, "OPS-3"))).toEqual({ refused: "Only tickets of the team ENG can be looked up: OPS-3 is not one." });
    expect(bodyOf(await lookUp(deps, "ENG-42"))).toEqual({ refused: "ENG-42 is the ticket you are working on: it is given to you already." });
    expect(bodyOf(await lookUp(deps, "ENG-999"))).toEqual({ refused: "Linear has no ticket ENG-999 in the team ENG." });
    expect(bodyOf(await lookUp(deps, "../etc"))).toEqual({ refused: "Give a ticket's key, such as ENG-12." });
  });

  it("answers in words, never an error, when Linear or the bucket does not answer", async () => {
    const down = world();
    down.state.linearDown = true;
    const response = await lookUp(down.deps, "ENG-12");
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ refused: `ENG-12 ${NOT_NOW}` });

    const unread = world();
    unread.deps.ui.runs = { sessions: { getJson: async () => Promise.reject(new Error("S3 is down")) } } as never;
    const { card } = bodyOf<{ card: string }>(await lookUp(unread.deps, "ENG-12"));
    expect(card).toContain("Its plan and its questions and answers could not be read just now.");
  });

  it("is a coding run's only: a planning run and a task are refused as other coding-only routes refuse them", async () => {
    const { deps } = world();
    const plan = signRunToken({ v: 1, kind: "plan", runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 }, RUN_KEY);
    const task = signTaskToken({ v: 1, kind: "draft", runId: RUN, repos: [REPO], exp: NOW / 1000 + 600 }, RUN_KEY);
    for (const token of [plan, task]) {
      const looked = await lookUp(deps, "ENG-12", token);
      expect(looked.statusCode).toBe(403);
      expect(bodyOf(looked)).toEqual({ error: "only a coding run looks up other tickets" });
      const read = await readRepo(deps, { name: "backend", why: "x" }, token);
      expect(read.statusCode).toBe(403);
      expect(bodyOf(read)).toEqual({ error: "only a coding run reads other repositories" });
    }
    expect((await lookUp(deps, "ENG-12", "not-a-token")).statusCode).toBe(401);
  });

  it("is refused once the run has ended, as every call of the run is", async () => {
    const { deps, tokens } = world();
    expect((await http(asWorker("/runs/result", { status: "no_changes", summary: "Nothing to change." }), deps)).statusCode).toBe(200);
    expect((await lookUp(deps, "ENG-12")).statusCode).toBe(409);
    expect((await readRepo(deps, { name: "backend", why: "the members list" })).statusCode).toBe(409);
    expect(tokens).toHaveLength(0);
  });
});

describe("a card", () => {
  const detail = (change: Partial<FeatureDetail> = {}): FeatureDetail =>
    ({
      key: "ENG-12",
      title: "Members endpoint",
      url: "https://linear.app/example/issue/ENG-12/members",
      status: "merged",
      state: "Done",
      runs: [{}],
      repos: [
        {
          repo: "backend",
          stage: "merged",
          pull: { repo: BACKEND, number: 31, url: `https://github.com/${BACKEND}/pull/31`, state: "merged", title: "Members", draft: false, branch: "autopilot/eng-12-members", headSha: sha(31) },
        },
      ],
      questions: [],
      explanations: { pulls: [] },
      ...change,
    }) as unknown as FeatureDetail;
  const issue = { title: "Members endpoint", url: "https://linear.app/example/issue/ENG-12/members", state: "Done", description: "Add the members list." };

  it("says where the ticket stands in the page's words", () => {
    expect(ticketCard({ key: "ENG-12", issue, detail: detail(), history: null })).toContain("In Autopilot: Merged");
    expect(ticketCard({ key: "ENG-12", issue, detail: detail({ status: "needs_you" }), history: null })).toContain("In Autopilot: Needs you");
  });

  it("takes credentials out of every piece", () => {
    const token = "ghs_" + "A".repeat(36);
    const history: TicketHistory = {
      answered: [{ runId: OTHER_RUN, at: at(5), by: "sample-lead", ask: ASKED, answer: { kind: "questions", answers: [{ picked: [], own: `use ${token}` }] } }],
      notes: [],
      ends: [],
      left: [],
    } as unknown as TicketHistory;
    const card = ticketCard({ key: "ENG-12", issue: { ...issue, description: `The key is ${token} and sk-ant-api03-${"b".repeat(40)}` }, detail: detail(), history }, ["run-key-secret-value"]);
    expect(card).not.toContain(token);
    expect(card).not.toContain("b".repeat(40));
  });

  it("cuts each piece to its limit and the whole to the card's, saying where", () => {
    const long = "word ".repeat(5_000);
    const card = ticketCard({ key: "ENG-12", issue: { ...issue, description: long }, detail: detail(), history: null });
    expect(card).toContain("(cut here: the rest is");
    const many = Array.from({ length: 40 }, (_, i) => ({
      repo: "backend",
      stage: "merged",
      pull: { repo: BACKEND, number: 100 + i, url: `https://github.com/${BACKEND}/pull/${100 + i}`, state: "merged", title: "x", draft: false, branch: "b", headSha: sha(i) },
    }));
    const explanations = many.map((row) => ({ repo: BACKEND, pull: row.pull, headSha: row.pull.headSha, state: "ready", explanation: { problem: long, files: [], check: [] } }));
    const whole = ticketCard({ key: "ENG-12", issue, detail: detail({ repos: many as never, explanations: { pulls: explanations } as never }), history: null });
    expect(whole.length).toBeLessThanOrEqual(CONTEXT_LIMITS.card);
    expect(whole).toContain("(cut here: the card is longer than 24,000 characters)");
  });
});

describe("a run's read of another repository", () => {
  it("gives a token that reads that one repository, after the read is kept with the run", async () => {
    const { deps, tokens, bucket } = world();
    const response = await readRepo(deps, { name: "backend", why: "  to find what the members\nendpoint returns  " });
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      name: "backend",
      owner: "acme",
      repo: "api",
      cloneUrl: "https://github.com/acme/api.git",
      ref: { branch: "main" },
      token: "token-read",
      expiresAt: "2030-01-01T00:00:00Z",
    });
    expect(tokens).toEqual([{ repo: ["api"], access: "read" }]);
    const record = readRunRecord(bucket.saved.get(runRecordKey(RUN)) ?? null, RUN);
    expect(record?.reads).toEqual([{ repo: BACKEND, ref: "main", why: "to find what the members endpoint returns", at: NOW }]);
  });

  it("gives a pull request's head only for one Autopilot holds for a ticket", async () => {
    const { deps, tokens } = world();
    await keepOwnPull(deps, { v: 1, repo: BACKEND, number: 31, ticket: "ENG-12", run: OTHER_RUN, as: { app: true, why: "no person" }, at: NOW });
    const held = await readRepo(deps, { name: "backend", why: "the members list at the open change", pull: 31 });
    expect(bodyOf(held)).toMatchObject({ name: "backend", ref: { pull: 31 }, token: "token-read" });
    const made = await readRepo(deps, { name: "backend", why: "a made-up one", pull: 77 });
    expect(bodyOf(made)).toEqual({
      refused: "Pull request 77 of backend is not one Autopilot holds for a ticket, so it cannot be read. Look the ticket up to find its pull request, or read the default branch.",
    });
    expect(tokens).toHaveLength(1);
  });

  it("refuses in words a repository not in Settings, the run's own, one the App is not on, and a read with no reason", async () => {
    const { deps, tokens } = world([], { notInstalledOn: ["app"] });
    expect(bodyOf(await readRepo(deps, { name: "infra", why: "x" }))).toEqual({
      refused: 'There is no repository named "infra" in Autopilot\'s settings. You may read: backend (backend), mobile (mobile app).',
    });
    expect(bodyOf(await readRepo(deps, { name: "web", why: "x" }))).toEqual({ refused: "That is your own repository: it is your working folder already." });
    expect(bodyOf(await readRepo(deps, { name: "mobile", why: "x" }))).toEqual({ refused: "The GitHub App is not installed on mobile, so Autopilot cannot read it." });
    expect(bodyOf(await readRepo(deps, { name: "backend", why: "   " }))).toMatchObject({ refused: expect.stringContaining("Say in one line") });
    expect(bodyOf(await readRepo(deps, { name: "backend", why: "x", pull: "31" }))).toMatchObject({ refused: expect.stringContaining("pull must be") });
    expect(tokens).toHaveLength(0);
  });

  it("gives no token when the read cannot be kept", async () => {
    const { deps, tokens } = world();
    const port = deps.ui.development;
    deps.ui.development = { ...port, writes: { ...port.writes!, putJsonIf: async () => Promise.reject(new Error("S3 is down")) } };
    const response = await readRepo(deps, { name: "backend", why: "the members list" });
    expect(bodyOf(response)).toEqual({ refused: "Autopilot could not keep a record of this read just now, so backend is not given: go on without it, or ask the person." });
    // The token was made, never handed out.
    expect(response.body).not.toContain("token-read");
    expect(tokens).toHaveLength(1);

    const bare = world();
    bare.deps.ui.development = { ...bare.deps.ui.development, writes: null };
    expect(bodyOf(await readRepo(bare.deps, { name: "backend", why: "the members list" }))).toMatchObject({ refused: expect.stringContaining("could not keep a record") });
  });

  it("answers in words when GitHub does not answer", async () => {
    const { deps } = world();
    deps.githubApp = async () => {
      throw new Error("GitHub is down");
    };
    expect(bodyOf(await readRepo(deps, { name: "backend", why: "the members list" }))).toEqual({ refused: `backend ${NOT_NOW}` });
  });
});

// --- whose tickets a run may read ----------------------------------------------------------------

const ORIGIN = "https://autopilot.example.test";
const ADMIN: OrgMember = { id: 11, login: "org-owner", avatarUrl: null, owner: true };
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
const QA: OrgMember = { id: 13, login: "qa-tester", avatarUrl: null, owner: false };
const DEV_LINEAR: LinearAssignee = { id: "lin-dev", name: "Backend Dev" };
const QA_LINEAR: LinearAssignee = { id: "lin-qa", name: "Sam Lee" };
const ADMIN_LINEAR: LinearAssignee = { id: "lin-owner", name: "Org Owner" };
const LINEAR: LinearTeamPerson[] = [DEV_LINEAR, QA_LINEAR, ADMIN_LINEAR].map((one) => ({ ...one, email: null, avatarUrl: null }));
const kept = (login: string, linear: LinearAssignee | null): KeptPerson => ({
  login,
  name: null,
  avatarUrl: null,
  linear: linear ? { account: { ...linear, email: null, avatarUrl: null }, how: "self", by: null, at: at(60) } : null,
  lastSignedInAt: null,
});

/** The web app on, with a team of three, and Linear saying whose each ticket is. */
async function team(owners: Record<string, LinearAssignee | null>) {
  const made = world(
    Object.keys(owners).map((key) => featureIssue(key, { labels: [] })),
    { web: { state: "on", config: { origin: ORIGIN, adminIds: [4242] } }, person: null },
  );
  const people = taggedObjects();
  const doc: PeopleDoc = { v: 1, people: { [ADMIN.id]: kept(ADMIN.login, ADMIN_LINEAR), [DEV.id]: kept(DEV.login, DEV_LINEAR), [QA.id]: kept(QA.login, QA_LINEAR) } };
  people.saved.set(PEOPLE_KEY, doc);
  made.deps.ui.team = teamPortWith(people, madeUpOrg({ members: [ADMIN, DEV, QA], linear: LINEAR }));
  const base = made.deps.linear;
  made.deps.linear = async () => ({
    ...(await base()),
    assignees: async (_team: string, keys: readonly string[]) => new Map(keys.flatMap((key) => (key in owners ? [[key, owners[key]!] as const] : []))),
  });
  await refreshMembers(made.deps);
  return made;
}

describe("whose tickets a run may look up", () => {
  const OWNERS = { "ENG-1": DEV_LINEAR, "ENG-2": QA_LINEAR, "ENG-3": null };

  it("reads as the person whose own Claude token the run uses: their own tickets and nobody's, never another member's", async () => {
    const { deps } = await team(OWNERS);
    const token = signRunToken(claims({ person: DEV.id }), RUN_KEY);
    expect(bodyOf(await lookUp(deps, "ENG-1", token))).toHaveProperty("card");
    expect(bodyOf(await lookUp(deps, "ENG-3", token))).toHaveProperty("card");
    expect(bodyOf(await lookUp(deps, "ENG-2", token))).toEqual({
      refused: "ENG-2 is Sam Lee's ticket, which the person this run works for cannot open in Autopilot, so it cannot be looked up here. Ask the person if you need it.",
    });
  });

  it("reads as the person its record names, and everything for an admin", async () => {
    const dev = await team(OWNERS);
    dev.bucket.saved.set(runRecordKey(RUN), { v: 1, runId: RUN, owner: { linear: DEV_LINEAR.id, person: DEV.id, login: DEV.login } });
    expect(bodyOf(await lookUp(dev.deps, "ENG-2"))).toHaveProperty("refused");
    expect(bodyOf(await lookUp(dev.deps, "ENG-1"))).toHaveProperty("card");

    const admin = await team(OWNERS);
    admin.bucket.saved.set(runRecordKey(RUN), { v: 1, runId: RUN, owner: { linear: ADMIN_LINEAR.id, person: ADMIN.id, login: ADMIN.login } });
    expect(bodyOf(await lookUp(admin.deps, "ENG-2"))).toHaveProperty("card");
    expect(bodyOf(await lookUp(admin.deps, "ENG-1"))).toHaveProperty("card");
  });

  it("gives a pull request's head only for a ticket its person could open, and for another part of its own ticket", async () => {
    const { deps, tokens } = await team({ ...OWNERS, "ENG-42": QA_LINEAR });
    const token = signRunToken(claims({ person: DEV.id }), RUN_KEY);
    const pullOf = (number: number, ticket: string) => keepOwnPull(deps, { v: 1, repo: BACKEND, number, ticket, run: OTHER_RUN, as: { app: true, why: "no person" }, at: NOW });
    await pullOf(31, "ENG-2");
    await pullOf(32, "ENG-1");
    await pullOf(33, "ENG-42");
    expect(bodyOf(await readRepo(deps, { name: "backend", why: "another member's open change", pull: 31 }, token))).toEqual({
      refused: "Pull request 31 of backend is for a ticket the person this run works for cannot open in Autopilot, so it cannot be read here. Read the default branch, or ask the person.",
    });
    expect(tokens).toHaveLength(0);
    expect(bodyOf(await readRepo(deps, { name: "backend", why: "their own ticket's open change", pull: 32 }, token))).toMatchObject({ ref: { pull: 32 }, token: "token-read" });
    // The run's own ticket, whoever it is assigned to now: its other part is its own.
    expect(bodyOf(await readRepo(deps, { name: "backend", why: "the other part of this ticket", pull: 33 }, token))).toMatchObject({ ref: { pull: 33 }, token: "token-read" });
    // The default branch is read whoever the run is for.
    expect(bodyOf(await readRepo(deps, { name: "backend", why: "what is merged" }, token))).toMatchObject({ ref: { branch: "main" } });
    expect(tokens).toHaveLength(3);
  });

  it("reads only nobody's tickets for a run whose ticket has no person", async () => {
    const { deps } = await team(OWNERS);
    expect(bodyOf(await lookUp(deps, "ENG-3"))).toHaveProperty("card");
    expect(bodyOf(await lookUp(deps, "ENG-1"))).toHaveProperty("refused");
  });

  it("reads every ticket of the team without the web app: only admins use Autopilot then", async () => {
    const { deps } = world([featureIssue("ENG-1", { labels: [] })]);
    expect(bodyOf(await lookUp(deps, "ENG-1"))).toHaveProperty("card");
  });
});

describe("the tickets linked to a run's own, in its input", () => {
  const blocking = (key: string, title: string): BlockingIssue => ({ id: `issue-${key}`, identifier: key, title, url: `https://linear.app/example/issue/${key}/x`, teamKey: "ENG", stateType: "started" });

  const linking = (deps: Deps, links: { parent?: BlockingIssue; blockedBy: BlockingIssue[]; related: BlockingIssue[] } | Error) => {
    const base = deps.linear;
    deps.linear = async () => ({
      ...(await base()),
      linkedTickets: async () => {
        if (links instanceof Error) throw links;
        return links;
      },
    });
  };

  it("lists what it is a part of, what blocks it, what it starts after, and what is related, each once, the team's only, with where each stands", async () => {
    const { deps, bucket } = world([]);
    linking(deps, {
      parent: blocking("ENG-10", "Groups"),
      blockedBy: [blocking("ENG-12", "Members endpoint"), { ...blocking("OPS-4", "Elsewhere"), teamKey: "OPS" }],
      related: [blocking("ENG-12", "Members endpoint"), blocking("ENG-9", "Group roles")],
    });
    await deps.ui.ops.writes!.putJsonIf(WAITS_KEY, {
      v: 1,
      tickets: [{ issueId: ISSUE_ID, key: "ENG-42", waits: [{ id: "issue-ENG-30", key: "ENG-30", title: "Group page", url: "https://linear.app/example/issue/ENG-30/x", by: "sample-lead", at: at(1) }], asides: [] }],
    }, { ifNoneMatch: "*" });
    bucket.saved.set(INSIGHTS_TICKETS_KEY, {
      v: 1,
      rows: [
        { key: "ENG-12", title: "Members endpoint", runs: [{ runId: OTHER_RUN, startedAt: NOW - 9000, pr: { url: `https://github.com/${BACKEND}/pull/31` } }], merges: [{ url: `https://github.com/${BACKEND}/pull/31`, at: NOW - 100, how: "autopilot" }], at: NOW },
        { key: "ENG-30", title: "Group page", runs: [{ runId: "cccc11112222", startedAt: NOW - 5000, pr: { url: "https://github.com/acme/site/pull/50" } }], merges: [], at: NOW },
      ],
    });
    const input = bodyOf<RunInput>(await http(asWorker("/runs/input", undefined), deps));
    expect(input.linked).toEqual([
      { key: "ENG-10", title: "Groups", how: "parent", stands: "not_worked" },
      { key: "ENG-12", title: "Members endpoint", how: "blocked_by", stands: "merged" },
      { key: "ENG-30", title: "Group page", how: "started_after", stands: "pull_open" },
      { key: "ENG-9", title: "Group roles", how: "related", stands: "not_worked" },
    ]);
  });

  it("holds at most twelve", async () => {
    const { deps } = world([]);
    linking(deps, { blockedBy: [], related: Array.from({ length: 20 }, (_, i) => blocking(`ENG-${100 + i}`, `Ticket ${i}`)) });
    expect(bodyOf<RunInput>(await http(asWorker("/runs/input", undefined), deps)).linked).toHaveLength(CONTEXT_LIMITS.linked);
  });

  it("is left out when Linear cannot say, and the run still starts", async () => {
    const { deps } = world([]);
    linking(deps, new Error("Linear does not answer"));
    const response = await http(asWorker("/runs/input", undefined), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<RunInput>(response).linked).toBeUndefined();
    expect(bodyOf<RunInput>(response).others).toHaveLength(2);
  });

  it("says where a ticket stands from its row", () => {
    const row = (change: Partial<InsightsRow>): InsightsRow => ({ key: "ENG-1", title: null, runs: [], merges: [], dropped: null, at: NOW, ...change });
    const run = (pr: boolean, startedAt = NOW - 1000) => ({ runId: "r", startedAt, pr: pr ? { url: "u", openedAt: null, added: false } : null }) as never;
    expect(standsOf(undefined)).toBe("not_worked");
    expect(standsOf(row({}))).toBe("not_worked");
    expect(standsOf(row({ runs: [run(false)] }))).toBe("in_flight");
    expect(standsOf(row({ runs: [run(true)] }))).toBe("pull_open");
    expect(standsOf(row({ runs: [run(true)], merges: [{ url: "u", at: NOW, by: null, how: "github" }] }))).toBe("merged");
    expect(standsOf(row({ runs: [run(true)], dropped: { at: NOW } }))).toBe("not_worked");
    expect(standsOf(row({ runs: [run(false, NOW + 10)], dropped: { at: NOW } }))).toBe("in_flight");
  });
});


// --- a ticket's pictures and files ---------------------------------------------------------------

describe("a ticket's pictures and files, for the run's runner to fetch", () => {
  const signed = (id: string) => `https://uploads.linear.app/org-1/${id}/${id}?signature=sig-${id}`;
  const file = (name: string, kind: "picture" | "file" = "picture", from: "text" | "attachment" = "text", id = name.replace(/\W/g, "")): TicketFile => ({ name, kind, from, url: signed(id) });
  const FILES: Record<string, TicketFile[]> = {
    [ISSUE.id]: [file("home.png"), file("home-dark.png"), file("design.zip", "file", "attachment")],
    "ENG-12": [file("design-concept.zip", "file", "attachment"), file("members.png")],
  };

  /** Linear, made up, with each ticket's files; `asked` records each read and whether it was signed. */
  const filing = (deps: Deps, files: Record<string, TicketFile[]> | Error = FILES) => {
    const asked: { id: string; expiresIn: number | undefined }[] = [];
    const base = deps.linear;
    deps.linear = async () => ({
      ...(await base()),
      ticketFiles: async (id: string, expiresIn?: number) => {
        asked.push({ id, expiresIn });
        if (files instanceof Error) throw files;
        const found = files[id];
        return found ? { identifier: id === ISSUE.id ? "ENG-42" : id, files: structuredClone(found) } : null;
      },
    });
    return asked;
  };
  const files = (deps: Deps, body: unknown, token?: string) => http(asWorker("/runs/files", body, token), deps);

  it("gives the run's own ticket's files with addresses signed for ten minutes, read from Linear and kept nowhere", async () => {
    const { deps, bucket } = world();
    const asked = filing(deps);
    const before = new Map(bucket.saved);
    const response = await files(deps, {});
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ key: "ENG-42", files: FILES[ISSUE.id], left: [] });
    expect(asked).toEqual([{ id: ISSUE.id, expiresIn: 600 }]);
    // The same with the run's own key, and with no body at all.
    expect(bodyOf(await files(deps, { ticket: "eng-42" }))).toMatchObject({ key: "ENG-42" });
    expect(bodyOf(await files(deps, undefined))).toMatchObject({ key: "ENG-42" });
    // Nothing of it is kept in the bucket, and no address is noted anywhere.
    expect(bucket.saved).toEqual(before);
    expect(JSON.stringify(deps.recent.list())).not.toContain("signature");
    expect(JSON.stringify(deps.recent.list())).toContain("was given 3 of ENG-42's files to fetch");
  });

  it("gives another ticket's files by the lookup's rule: the team's, and one the run's person could open", async () => {
    const { deps } = world();
    filing(deps);
    expect(bodyOf(await files(deps, { ticket: "ENG-12" }))).toEqual({ key: "ENG-12", files: FILES["ENG-12"], left: [] });
    expect(bodyOf(await files(deps, { ticket: "OPS-3" }))).toEqual({ refused: "Only tickets of the team ENG can be looked up: OPS-3 is not one." });
    expect(bodyOf(await files(deps, { ticket: "../x" }))).toEqual({ refused: "Give a ticket's key, such as ENG-12." });
    expect(bodyOf(await files(deps, { ticket: 12 }))).toEqual({ refused: "Give a ticket's key, such as ENG-12." });
    expect(bodyOf(await files(deps, { ticket: "ENG-999" }))).toEqual({ refused: "Linear has no ticket ENG-999 in the team ENG." });
  });

  it("refuses another member's ticket for a run whose person could not open it", async () => {
    const OWNERS = { "ENG-1": DEV_LINEAR, "ENG-2": QA_LINEAR };
    const { deps } = await team(OWNERS);
    filing(deps, { "ENG-1": [file("a.png")], "ENG-2": [file("b.png")] });
    const token = signRunToken(claims({ person: DEV.id }), RUN_KEY);
    expect(bodyOf(await files(deps, { ticket: "ENG-1" }, token))).toMatchObject({ key: "ENG-1" });
    expect(bodyOf(await files(deps, { ticket: "ENG-2" }, token))).toEqual({
      refused: "ENG-2 is Sam Lee's ticket, which the person this run works for cannot open in Autopilot, so it cannot be looked up here. Ask the person if you need it.",
    });
  });

  it("gives at most forty, and names the rest as left out", async () => {
    const { deps } = world();
    filing(deps, { [ISSUE.id]: Array.from({ length: 45 }, (_, i) => file(`shot-${i + 1}.png`)) });
    const said = bodyOf<{ files: TicketFile[]; left: string[] }>(await files(deps, {}));
    expect(said.files).toHaveLength(40);
    expect(said.files[39]?.name).toBe("shot-40.png");
    expect(said.left).toEqual(["shot-41.png", "shot-42.png", "shot-43.png", "shot-44.png", "shot-45.png"]);
  });

  it("answers in words when Linear does not answer, and is a coding run's only", async () => {
    const { deps } = world();
    filing(deps, new Error("Linear does not answer"));
    expect(bodyOf(await files(deps, {}))).toEqual({ refused: `The ticket's pictures and files ${NOT_NOW}` });
    expect(bodyOf(await files(deps, { ticket: "ENG-12" }))).toEqual({ refused: `ENG-12's pictures and files ${NOT_NOW}` });
    const plan = signRunToken({ v: 1, kind: "plan", runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 }, RUN_KEY);
    const task = signTaskToken({ v: 1, kind: "draft", runId: RUN, repos: [REPO], exp: NOW / 1000 + 600 }, RUN_KEY);
    for (const token of [plan, task]) {
      const refused = await files(deps, {}, token);
      expect(refused.statusCode).toBe(403);
      expect(bodyOf(refused)).toEqual({ error: "only a coding run is given a ticket's files" });
    }
  });

  it("names a ticket's files on its card, without their addresses, and says how to fetch them", async () => {
    const { deps } = world();
    const asked = filing(deps);
    const { card } = bodyOf<{ card: string }>(await lookUp(deps, "ENG-12"));
    expect(card).toContain("Its pictures and files, 2 (from its text and its attachments):\n- design-concept.zip (file, attached)\n- members.png (picture)");
    expect(card).toContain("call the ticket tool again with this key and files: true");
    expect(card).not.toContain("uploads.linear.app");
    // Read without signed addresses: none is needed for a name.
    expect(asked).toEqual([{ id: "ENG-12", expiresIn: undefined }]);
    const down = world();
    filing(down.deps, new Error("Linear does not answer"));
    expect(bodyOf<{ card: string }>(await lookUp(down.deps, "ENG-12")).card).toContain("Its pictures and files could not be read just now.");
  });
});
