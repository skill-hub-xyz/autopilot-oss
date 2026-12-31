import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACT_AS_WORDS,
  NOT_YOURS,
  REVIEW_WORDS,
  signSession,
  type FeatureDetail,
  type FeatureReviewing,
  type FeaturesPage,
  type HomeScreen,
  type PushAlert,
  type ShellData,
  type TicketRuns,
} from "@autopilot/core";
import type { OrgMember } from "@autopilot/connectors/github";
import {
  type ChecksWord,
  type OpenPull,
  type PullAsked,
  type PullDetail,
  type PullReview,
  type PullReviewEntry,
  type PullsReader,
} from "@autopilot/connectors/github-pulls";
import { GitHubUserError, type GitHubUserRepo } from "@autopilot/connectors/github-user";
import type { LinearAssignee, LinearTeamPerson } from "@autopilot/connectors/linear";
import * as say from "../src/messages";
import type { Deps } from "../src/ports";
import { forgetPull } from "../src/web/development/facts";
import type { FeatureComment, FeatureIssue } from "../src/web/development/linear";
import type { DevelopmentPort } from "../src/web/development/port";
import { PUSH_KEY_KEY, PUSH_LIST_KEY, makePushKey, type PushBrowser, type PushRequest } from "../src/web/alerts/push";
import { PERMISSION_KEEP_MS } from "../src/web/reviews/permission";
import { REVIEW_WATCH_KEY, watchReviews } from "../src/web/reviews/watch";
import { refreshMembers } from "../src/web/team/members";
import { PEOPLE_KEY, type KeptPerson, type PeopleDoc } from "../src/web/team/people";
import { REVIEWERS_KEEP_MS } from "../src/web/team/reviewers";
import { actAsPerson } from "../src/web/team/github-token";
import { PUSH_ENDPOINT, browserKeys, decrypt } from "./push-support";
import { NOW, RUN_KEY, http, httpEvent, madeUpOrg, madeUpTokenSecrets, noted, setup, taggedObjects, teamPortWith, type World } from "./world";
import { asViewer } from "../src/web/reviews/detail";
import { keepOwnPull } from "../src/web/development/own-pulls";

/**
 * Reviewers inside Autopilot (docs/how-it-works.md, "Reviewers"): whoever GitHub lists on one of
 * a ticket's pull requests reads the ticket as its person does, and reviews it from there in their
 * own name; steering stays with its person and admins, refused on the server; anyone else is
 * refused with nothing shown. Linear, GitHub and the person's GitHub permission are made up: the
 * acting as a person is github-person.test.ts's, and here only answers what a test says.
 */

vi.mock("../src/web/team/github-token", async (original) => ({
  ...(await original<typeof import("../src/web/team/github-token")>()),
  actAsPerson: vi.fn(),
}));

const ORIGIN = "https://autopilot.example.com";
const ADMIN = { id: 4242, login: "set-at-install" };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [ADMIN.id] } };
/** The ticket's person. */
const DEV: OrgMember = { id: 12, login: "backend-dev", avatarUrl: null, owner: false };
/** Asked to review by name. */
const QA: OrgMember = { id: 13, login: "qa-tester", avatarUrl: null, owner: false };
/** In the web team, which is asked. */
const WEBBY: OrgMember = { id: 14, login: "web-dev", avatarUrl: null, owner: false };
/** Neither asked nor reviewing. */
const NEW: OrgMember = { id: 15, login: "new-hire", avatarUrl: null, owner: false };
/** Reviewed it on GitHub before, and is no longer asked. */
const LEAD: OrgMember = { id: 16, login: "sample-lead", avatarUrl: null, owner: false };

const DEV_LINEAR: LinearAssignee = { id: "lin-dev", name: "Backend Dev" };
const LINEAR: LinearTeamPerson[] = [{ ...DEV_LINEAR, email: null, avatarUrl: null }];

const KEY = "ENG-310";
const REPO = "acme/api";
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const pullUrl = (number: number) => `https://github.com/${REPO}/pull/${number}`;

const keptPerson = (login: string, linear: LinearAssignee | null): KeptPerson => ({
  login,
  name: null,
  avatarUrl: null,
  linear: linear ? { account: { ...linear, email: null, avatarUrl: null }, how: "self", by: null, at: at(60) } : null,
  lastSignedInAt: null,
});

const PEOPLE: PeopleDoc = {
  v: 1,
  people: Object.fromEntries([DEV, QA, WEBBY, NEW, LEAD].map((one) => [one.id, keptPerson(one.login, one === DEV ? DEV_LINEAR : null)])),
};

/** ENG-310: one backend run that opened #31. */
function issue(): FeatureIssue {
  const notes: FeatureComment[] = [
    say.startedComment({ repo: REPO, branch: "autopilot/eng-310-x", runId: "aaaaaaaaaaaa", taskId: "d1a03248dd314679b794e2cea585524b" }),
    say.resultComment(
      { v: 1, runId: "aaaaaaaaaaaa", issueId: "issue-ENG-310", issueKey: KEY, repo: REPO, branch: "autopilot/eng-310-x", exp: NOW / 1000 + 600 },
      { status: "pr_opened", summary: "Added the endpoint.", prUrl: pullUrl(31), prNumber: 31 },
    ),
  ].map((body, index) => ({ id: `note-${index}`, body, createdAt: at(60 - index * 10), user: { name: "Autopilot", avatarUrl: null, me: true } }));
  return {
    id: "issue-ENG-310",
    identifier: KEY,
    title: "[BE] Paginate the audit log",
    description: "Page it.",
    url: `https://linear.app/acme/issue/${KEY}/x`,
    updatedAt: at(1),
    teamKey: "ENG",
    stateName: "In Review",
    stateType: "started",
    labels: [{ id: "label-autopilot", name: "Autopilot" }],
    comments: notes,
    moreComments: false,
  };
}

const review = (login: string, state: PullReview["state"], sha: string, minutesAgo = 10): PullReview => ({
  author: { login, bot: false },
  state,
  sha,
  at: at(minutesAgo),
});
const entry = (login: string, state: PullReviewEntry["state"], sha: string, body = "", minutesAgo = 10): PullReviewEntry => ({
  author: { login, bot: false },
  state,
  body,
  sha,
  at: at(minutesAgo),
  url: `${pullUrl(31)}#review-${minutesAgo}`,
});

interface Hub {
  state: PullDetail["state"];
  head: string;
  author: OpenPull["author"];
  asked: PullAsked[];
  reviews: PullReview[];
  history: PullReviewEntry[];
}

function pullOf(hub: Hub): PullDetail {
  const checks: ChecksWord = "passed";
  return {
    number: 31,
    title: `${KEY} Paginate the audit log`,
    url: pullUrl(31),
    draft: false,
    author: hub.author,
    branch: "autopilot/eng-310-x",
    headSha: hub.head,
    createdAt: at(40),
    updatedAt: at(20),
    body: "",
    checks,
    reviews: structuredClone(hub.reviews),
    reviewsAsked: hub.asked.length,
    comments: [],
    asked: structuredClone(hub.asked),
    state: hub.state,
    mergedAt: hub.state === "merged" ? at(1) : null,
    closedAt: hub.state === "open" ? null : at(1),
    mergedBy: hub.state === "merged" ? "backend-dev" : null,
    mergeable: true,
    files: 2,
    additions: 10,
    deletions: 2,
    history: structuredClone(hub.history),
    checkList: [{ id: "run:1", name: "test", state: "passed", url: null }],
    checksComplete: true,
  };
}

/** What a made-up GitHub did as a person: each review and each request for one, by whom. */
interface Acted {
  as: string;
  what: string;
}

async function world(change: Partial<Hub> = {}) {
  const hub: Hub = {
    state: "open",
    head: HEAD,
    author: { login: "autopilot", bot: true },
    asked: [
      { kind: "person", login: QA.login, name: QA.login },
      { kind: "team", login: "web", name: "Web" },
    ],
    reviews: [review(LEAD.login, "commented", OLD, 90)],
    history: [entry(LEAD.login, "commented", OLD, "Looks close.", 90)],
    ...change,
  };
  const org = madeUpOrg({ members: [DEV, QA, WEBBY, NEW, LEAD], linear: LINEAR });
  const bucket = taggedObjects();
  bucket.saved.set(PEOPLE_KEY, structuredClone(PEOPLE));
  const ticket = issue();
  // Home's board: the labelled ticket, with Autopilot's notes.
  const board = [{ id: ticket.id, identifier: KEY, title: ticket.title, url: ticket.url, updatedAt: ticket.updatedAt, stateType: "started", assignee: DEV_LINEAR, notes: ticket.comments.map(({ id, body, createdAt }) => ({ id, body, createdAt })) }];
  // ENG-310's run, under way: what the run page's controls name.
  const made = setup({ web: WEB_ON, person: null, board, recentTasks: [{ taskId: "d1a03248dd314679b794e2cea585524b", startedBy: "autopilot/eng-310", lastStatus: "RUNNING", runId: "aaaaaaaaaaaa" }] });
  const team = teamPortWith(bucket, org);
  made.deps.ui.team = { ...team, teamMembers: async (_installation, _org, slug) => (slug === "web" ? [WEBBY.login] : null) };
  const posts: string[] = [];
  const reader = (name: string): PullsReader => ({
    openPulls: async () => ({ pulls: name === "api" && hub.state === "open" ? [pullOf(hub)] : [], more: false }),
    pull: async (number) => (name === "api" && number === 31 ? pullOf(hub) : null),
    checks: async () => ({ word: "passed", list: [], complete: true }),
    commits: async () => [],
    suites: async () => ({ running: 0, failed: 0, complete: true }),
    commit: async () => null,
  });
  const port: DevelopmentPort = {
    github: (_owner, name) => reader(name),
    githubToMerge: () => ({
      merge: async () => {
        throw new Error("no merge here");
      },
    }),
    linear: async () => ({
      feature: async (key) => (key === KEY ? structuredClone(ticket) : null),
      stateOf: async () => ticket.stateType,
      comment: async () => null,
      descriptionOf: async () => ticket.description,
      setDescription: async () => {},
      removeLabel: async () => {},
      reopen: async () => null,
      postComment: async (_id, commentId, body) => {
        posts.push(body);
        ticket.comments.push({ id: commentId, body, createdAt: at(0), user: { name: "Autopilot", avatarUrl: null, me: true } });
      },
    }),
    writes: taggedObjects(),
  } as DevelopmentPort;
  made.deps.ui.development = port;
  const base = made.deps.linear;
  made.deps.linear = async () => ({
    ...(await base()),
    assignees: async (_team: string, keys: readonly string[]) => new Map(keys.filter((key) => key === KEY).map((key) => [key, DEV_LINEAR] as const)),
  });
  await refreshMembers(made.deps);

  // Acting as each person on GitHub: who did what, and what GitHub answers.
  const acted: Acted[] = [];
  const github = {
    refuse: null as GitHubUserError | null,
    why: null as null | "not_connected" | "sign_in_again" | "no_access",
    /** Each person's permission on the repository, as GitHub gives it: WRITE unless a test says. */
    permission: {} as Record<string, string>,
    /** GitHub does not answer the permission read, with this. */
    permissionFails: null as Error | null,
    /** How many times the permission was read from GitHub, by whom. */
    permissionReads: [] as string[],
  };
  vi.mocked(actAsPerson).mockImplementation(async (_deps, person) => {
    if (github.why) return { ok: false, why: github.why };
    const repo = {
      readPull: async (input: { pull: number; query: string }) => {
        // Only the read of the person's own permission is made as them, besides reviews.
        expect(input.query).toContain("viewerPermission");
        github.permissionReads.push(person.login);
        if (github.permissionFails) throw github.permissionFails;
        return { repository: { viewerPermission: github.permission[person.login] ?? "WRITE", pullRequest: { number: input.pull } } };
      },
      review: async (input: { pull: number; commit: string; event: string; body?: string }) => {
        if (github.refuse) throw github.refuse;
        acted.push({ as: person.login, what: `${input.event} #${input.pull} at ${input.commit.slice(0, 7)}${input.body ? `: ${input.body}` : ""}` });
        return { id: 1, state: input.event };
      },
      askForReview: async (input: { pull: number; people?: string[] }) => {
        if (github.refuse) throw github.refuse;
        acted.push({ as: person.login, what: `ask ${(input.people ?? []).join(",")} on #${input.pull}` });
      },
    } as unknown as GitHubUserRepo;
    return { ok: true, github: repo };
  });
  /** GitHub changed: the pull request is read again at once, as after a while. */
  const changed = () => forgetPull(made.deps, "acme", "api", 31);
  const later = (ms: number) => {
    const now = made.deps.now();
    made.deps.now = () => now + ms;
  };
  return { ...made, hub, bucket, org, posts, acted, github, changed, later };
}

type Caller = OrgMember | typeof ADMIN;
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

const READS = [`/api/features/${KEY}`, `/api/features/${KEY}/files`, `/api/features/${KEY}/explanations`, `/api/features/${KEY}/conflicts`, `/api/tickets/${KEY}`, `/api/tickets/${KEY}/runs`, `/api/features/${KEY}/reviewing`];
const STEERING: [string, unknown][] = [
  [`/api/features/${KEY}/answer`, { text: "Yes", key: "post-0001" }],
  [`/api/features/${KEY}/request-changes`, { text: "Change it", key: "post-0001" }],
  [`/api/features/${KEY}/retry`, { text: "Again", key: "post-0001" }],
  [`/api/features/${KEY}/start-over`, { key: "post-0001" }],
  [`/api/features/${KEY}/merge`, { pulls: [] }],
  // Update branch goes out in the presser's name: steering too (update-branch.ts).
  [`/api/features/${KEY}/update-branch`, { repo: REPO, number: 31, sha: HEAD }],
  [`/api/features/${KEY}/drop`, {}],
  [`/api/features/${KEY}/start-anyway`, {}],
  [`/api/features/${KEY}/conflicts`, { repo: REPO, number: 31 }],
  [`/api/features/${KEY}/explanations`, { repo: REPO, number: 31 }],
  [`/api/features/${KEY}/ask-review`, { repo: REPO, number: 31, people: [NEW.login] }],
  [`/api/tickets/${KEY}`, {}],
  // The run page's controls: Stop, the answer to a question or a plan, a message to the session.
  [`/api/runs/aaaaaaaaaaaa/stop`, {}],
  [`/api/runs/aaaaaaaaaaaa/answer`, { askId: "a3f9c2e1b7d40", answer: { kind: "plan", approved: true } }],
  [`/api/runs/aaaaaaaaaaaa/messages`, { text: "Carry on." }],
];

const reviewBody = (event: string, extra: Record<string, unknown> = {}) => ({ repo: REPO, number: 31, sha: HEAD, event, text: "", ...extra });

beforeEach(() => {
  vi.mocked(actAsPerson).mockReset();
});

describe("who may open a ticket: its person, its reviewers as GitHub lists them, and admins", () => {
  it("lets each kind of reviewer read the ticket's pages, and its runs", async () => {
    const { deps } = await world();
    // Asked by name, asked as a member of a team, and having reviewed before.
    // (The Send sheet's read of the ticket asks a Linear this world does not make up: let in, it is not refused.)
    for (const as of [QA, WEBBY, LEAD]) {
      for (const path of READS) {
        const answer = await call(deps, "GET", path, as);
        expect([as.login, path, answer.statusCode]).toEqual([as.login, path, path === `/api/tickets/${KEY}` ? answer.statusCode : 200]);
        expect(answer.statusCode).not.toBe(403);
      }
    }
  });

  it("gives a reviewer the page its person reads, with nothing to steer", async () => {
    const { deps } = await world();
    const owner = bodyOf<FeatureDetail>(await call(deps, "GET", `/api/features/${KEY}`, DEV));
    const read = bodyOf<FeatureDetail>(await call(deps, "GET", `/api/features/${KEY}`, QA));
    expect(read.viewer).toBe("reviewer");
    expect(owner.viewer).toBeUndefined();
    expect(read.can).toMatchObject({ merge: [], answer: false, requestChanges: false, retry: false, drop: false });
    // The rest is the same page: the evidence, the thread, the runs.
    expect(read.repos).toEqual(owner.repos);
    expect(read.thread).toEqual(owner.thread);
    expect(read.runs).toEqual(owner.runs);
    // Reviews made on GitHub are in the thread, for both.
    expect(read.thread.filter((one) => one.kind === "review").map((one) => [one.who.kind === "person" ? one.who.name : "", one.review?.state, one.text])).toEqual([
      [LEAD.login, "commented", "Looks close."],
    ]);
  });

  it("tells the run page the caller is a reviewer, and says nothing of it to the ticket's person or an admin", async () => {
    const { deps } = await world();
    const runsOf = async (as: Caller) => bodyOf<TicketRuns>(await call(deps, "GET", `/api/tickets/${KEY}/runs`, as)).viewer;
    expect(await runsOf(QA)).toBe("reviewer");
    expect(await runsOf(DEV)).toBeUndefined();
    expect(await runsOf(ADMIN)).toBeUndefined();
  });

  it("refuses a reviewer every steering action, on the server, as anyone else", async () => {
    const { deps, posts, acted } = await world();
    for (const [path, body] of STEERING) {
      const answer = await call(deps, "POST", path, QA, body);
      expect([path, answer.statusCode, bodyOf(answer).error]).toEqual([path, 403, NOT_YOURS]);
    }
    expect(posts).toEqual([]);
    expect(acted).toEqual([]);
  });

  it("refuses a member who is no reviewer everything, its content included", async () => {
    const { deps } = await world();
    for (const path of READS) {
      const answer = await call(deps, "GET", path, NEW);
      expect([path, answer.statusCode, bodyOf(answer)]).toEqual([path, 403, { error: NOT_YOURS, ticket: KEY, assignee: DEV_LINEAR.name }]);
    }
    const reviewed = await call(deps, "POST", `/api/features/${KEY}/review`, NEW, reviewBody("approve"));
    expect(reviewed.statusCode).toBe(403);
  });

  it("leaves an admin's reading and steering as they were", async () => {
    const { deps } = await world();
    for (const path of READS) expect([path, (await call(deps, "GET", path, ADMIN)).statusCode === 403]).toEqual([path, false]);
    const read = bodyOf<FeatureDetail>(await call(deps, "GET", `/api/features/${KEY}`, ADMIN));
    expect(read.viewer).toBeUndefined();
    expect(bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, ADMIN)).viewer).toBe("admin");
  });

  it("ends a reviewer's reading within a minute of GitHub taking them off", async () => {
    const { deps, hub, changed, later } = await world();
    expect((await call(deps, "GET", `/api/features/${KEY}`, QA)).statusCode).toBe(200);
    hub.asked = hub.asked.filter((one) => one.login !== QA.login);
    changed();
    later(REVIEWERS_KEEP_MS + 1);
    expect((await call(deps, "GET", `/api/features/${KEY}`, QA)).statusCode).toBe(403);
  });

  it("keeps a reviewer's reading once the pull request is merged or closed", async () => {
    for (const state of ["merged", "closed"] as const) {
      const { deps } = await world({ state });
      expect([state, (await call(deps, "GET", `/api/features/${KEY}`, QA)).statusCode]).toEqual([state, 200]);
      expect([state, (await call(deps, "GET", `/api/features/${KEY}`, NEW)).statusCode]).toEqual([state, 403]);
    }
  });
});

describe("reviewing from inside Autopilot", () => {
  it("approves, asks for changes and comments as the person, on the commit the page showed", async () => {
    const { deps, acted } = await world();
    const approved = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("approve"));
    expect([approved.statusCode, bodyOf(approved)]).toEqual([200, { reviewed: true }]);
    const commented = await call(deps, "POST", `/api/features/${KEY}/review`, WEBBY, reviewBody("comment", { text: "Nice." }));
    expect(commented.statusCode).toBe(200);
    expect(acted).toEqual([
      { as: QA.login, what: "APPROVE #31 at aaaaaaa" },
      { as: WEBBY.login, what: "COMMENT #31 at aaaaaaa: Nice." },
    ]);
  });

  it("sends a reviewer's changes to the agent too, with their words and name, on the ticket's own run", async () => {
    const { deps, acted, posts } = await world();
    const sent = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("changes", { text: "Count from one.", key: "post-0001" }));
    expect([sent.statusCode, bodyOf(sent)]).toEqual([200, { reviewed: true, started: true }]);
    expect(acted).toEqual([{ as: QA.login, what: "REQUEST_CHANGES #31 at aaaaaaa: Count from one." }]);
    // The ticket's post that starts its next run: the reviewer's words, and their name.
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("Count from one.");
    expect(posts[0]).toContain(QA.login);
  });

  it("lands the review of someone who can only read or triage, and starts nothing, with plain words", async () => {
    for (const permission of ["READ", "TRIAGE"]) {
      const { deps, acted, posts, github } = await world();
      github.permission[QA.login] = permission;
      const sent = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("changes", { text: "Count from one.", key: "post-0001" }));
      expect([permission, sent.statusCode, bodyOf(sent)]).toEqual([permission, 200, { reviewed: true, started: false, agent: REVIEW_WORDS.writersOnly }]);
      expect(acted).toEqual([{ as: QA.login, what: "REQUEST_CHANGES #31 at aaaaaaa: Count from one." }]);
      expect(posts).toEqual([]);
    }
  });

  it("reads the permission afresh at the press, whatever the card said, and gives an admin no exception", async () => {
    const { deps, posts, github } = await world();
    // The card read it as WRITE a moment ago; GitHub has since made them a reader.
    expect(bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, QA)).pulls[0]?.changesStart).toBe(true);
    github.permission[QA.login] = "READ";
    const sent = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("changes", { text: "Count from one.", key: "post-0001" }));
    expect(bodyOf(sent)).toMatchObject({ started: false, agent: REVIEW_WORDS.writersOnly });
    // An admin of Autopilot who may only read on GitHub starts nothing either.
    github.permission[ADMIN.login] = "READ";
    const admin = await call(deps, "POST", `/api/features/${KEY}/review`, ADMIN, reviewBody("changes", { text: "Rename it.", key: "post-0002" }));
    expect(bodyOf(admin)).toMatchObject({ reviewed: true, started: false });
    expect(posts).toEqual([]);
  });

  it("starts nothing when GitHub does not say what the person may do, and shows nothing token-shaped", async () => {
    const { deps, acted, posts, github } = await world();
    const token = `ghu_${"A1b2C3".repeat(6)}`;
    github.permissionFails = new Error(`Bad credentials for ${token}`);
    const sent = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("changes", { text: "Count from one.", key: "post-0001" }));
    expect([sent.statusCode, bodyOf(sent)]).toEqual([200, { reviewed: true, started: false, agent: REVIEW_WORDS.writeUnknown }]);
    expect(acted).toHaveLength(1);
    expect(posts).toEqual([]);
    const card = await call(deps, "GET", `/api/features/${KEY}/reviewing`, QA);
    expect(bodyOf<FeatureReviewing>(card).pulls[0]?.changesStart).toBe(false);
    for (const said of [sent.body, card.body, ...noted(deps)]) {
      expect(said).not.toContain(token);
      expect(said).not.toMatch(/gh[pousr]_[A-Za-z0-9]{10,}|github_pat_/);
    }
  });

  it("says on the card whether Request changes starts the agent, kept a few minutes per person and repository", async () => {
    const { deps, github, later } = await world();
    github.permission[WEBBY.login] = "TRIAGE";
    const reading = async (as: Caller) => bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, as)).pulls.map((pull) => pull.changesStart);
    expect(await reading(QA)).toEqual([true]);
    expect(await reading(WEBBY)).toEqual([false]);
    // The ticket's person reviews nothing: nothing is read for them.
    expect(await reading(DEV)).toEqual([false]);
    expect(github.permissionReads).toEqual([QA.login, WEBBY.login]);
    // Read again soon: kept, GitHub is not asked.
    github.permission[WEBBY.login] = "MAINTAIN";
    expect(await reading(WEBBY)).toEqual([false]);
    expect(github.permissionReads).toHaveLength(2);
    // After a few minutes it is read again.
    later(PERMISSION_KEEP_MS + 1);
    expect(await reading(WEBBY)).toEqual([true]);
    expect(github.permissionReads).toEqual([QA.login, WEBBY.login, WEBBY.login]);
  });

  it("leaves the ticket's person's own Request changes as it was", async () => {
    const { deps, acted, posts } = await world();
    const sent = await call(deps, "POST", `/api/features/${KEY}/request-changes`, DEV, { text: "Rename it.", key: "post-0002" });
    expect(sent.statusCode).toBe(200);
    expect(acted).toEqual([]);
    expect(posts[0]).toContain("Rename it.");
  });

  it("refuses a commit that moved since the page read it", async () => {
    const { deps, acted } = await world();
    const moved = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("approve", { sha: OLD }));
    expect([moved.statusCode, bodyOf(moved).error]).toEqual([409, REVIEW_WORDS.moved]);
    expect(acted).toEqual([]);
  });

  it("offers the ticket's person and the pull request's author no review, and refuses them on the server", async () => {
    const { deps, acted } = await world({ author: { login: QA.login, bot: false } });
    const own = bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, DEV));
    expect(own.viewer).toBe("owner");
    expect(own.pulls.map((pull) => [pull.canReview, pull.canAsk])).toEqual([[false, true]]);
    const authors = bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, QA));
    expect(authors.pulls.map((pull) => [pull.canReview, pull.cannot])).toEqual([[false, REVIEW_WORDS.author]]);
    const byOwner = await call(deps, "POST", `/api/features/${KEY}/review`, DEV, reviewBody("approve"));
    expect([byOwner.statusCode, bodyOf(byOwner).error]).toEqual([409, REVIEW_WORDS.owner]);
    const byAuthor = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("approve"));
    expect([byAuthor.statusCode, bodyOf(byAuthor).error]).toEqual([409, REVIEW_WORDS.author]);
    expect(acted).toEqual([]);
  });

  it("says Sign in again when Autopilot cannot act as the person", async () => {
    const { deps, github } = await world();
    for (const why of ["not_connected", "sign_in_again"] as const) {
      github.why = why;
      const read = bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, QA));
      expect(read.actAs).toBe(why);
      const refused = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("approve"));
      expect([refused.statusCode, bodyOf(refused)]).toEqual([409, { error: ACT_AS_WORDS[why], refused: true, why }]);
    }
  });

  it("shows GitHub's own refusal in plain words, and says Sign in again for a permission GitHub no longer takes", async () => {
    const { deps, github } = await world();
    github.refuse = new GitHubUserError(422, "it did not take the request", "Can not approve your own pull request.");
    const refused = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("approve"));
    expect([refused.statusCode, bodyOf(refused).error]).toEqual([409, "Can not approve your own pull request."]);
    github.refuse = new GitHubUserError(401, "it no longer takes the permission");
    const again = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("approve"));
    expect([again.statusCode, bodyOf(again).why]).toEqual([409, "sign_in_again"]);
  });

  it("asks for review as the asker, never of themselves or the author, and shows GitHub's refusal", async () => {
    const { deps, acted, github } = await world({ author: { login: LEAD.login, bot: false } });
    const asked = await call(deps, "POST", `/api/features/${KEY}/ask-review`, DEV, { repo: REPO, number: 31, people: [NEW.login] });
    expect([asked.statusCode, bodyOf(asked)]).toEqual([200, { asked: [NEW.login] }]);
    expect(acted).toEqual([{ as: DEV.login, what: `ask ${NEW.login} on #31` }]);
    const self = await call(deps, "POST", `/api/features/${KEY}/ask-review`, DEV, { repo: REPO, number: 31, people: [DEV.login] });
    expect(self.statusCode).toBe(409);
    const author = await call(deps, "POST", `/api/features/${KEY}/ask-review`, DEV, { repo: REPO, number: 31, people: [LEAD.login] });
    expect(author.statusCode).toBe(409);
    const stranger = await call(deps, "POST", `/api/features/${KEY}/ask-review`, DEV, { repo: REPO, number: 31, people: ["passer-by"] });
    expect(stranger.statusCode).toBe(409);
    github.refuse = new GitHubUserError(422, "it did not take the request", "Reviews may only be requested from collaborators.");
    const refused = await call(deps, "POST", `/api/features/${KEY}/ask-review`, DEV, { repo: REPO, number: 31, people: [NEW.login] });
    expect([refused.statusCode, bodyOf(refused).error]).toEqual([409, "Reviews may only be requested from collaborators."]);
    expect(acted).toHaveLength(1);
  });
});

describe("Home's Needs your review, and Development's lists", () => {
  it("lists a review asked of the person until they review the commit there now, and counts it in Needs you", async () => {
    const { deps, hub, changed, later } = await world();
    const home = bodyOf<HomeScreen>(await call(deps, "GET", "/api/home", QA));
    expect(home.reviews?.map((one) => [one.ticketKey, one.repo, one.number, one.team, one.again])).toEqual([[KEY, REPO, 31, null, false]]);
    const team = bodyOf<HomeScreen>(await call(deps, "GET", "/api/home", WEBBY));
    expect(team.reviews?.map((one) => one.team)).toEqual(["Web"]);
    const shell = bodyOf<ShellData>(await call(deps, "GET", "/api/shell", QA));
    expect(shell.needsYou).toBe(home.gates.length + 1);
    // Reviewed at the commit there now: off the list. A new commit after it: on again.
    hub.reviews.push(review(QA.login, "approved", HEAD, 1));
    changed();
    later(31_000);
    expect(bodyOf<HomeScreen>(await call(deps, "GET", "/api/home", QA)).reviews).toBeUndefined();
    hub.head = "c".repeat(40);
    changed();
    later(31_000);
    expect(bodyOf<HomeScreen>(await call(deps, "GET", "/api/home", QA)).reviews?.map((one) => one.again)).toEqual([true]);
  });

  it("holds the tickets a person reviews in Development's lists, marked as reviews", async () => {
    const { deps } = await world();
    const page = bodyOf<FeaturesPage>(await call(deps, "GET", "/api/development/features", QA));
    expect(page.features.map((row) => [row.key, row.reviewing])).toEqual([[KEY, true]]);
    expect(page.features[0]?.next.kind).not.toBe("merge");
    const none = bodyOf<FeaturesPage>(await call(deps, "GET", "/api/development/features", NEW));
    expect(none.features).toEqual([]);
  });
});

describe("the alerts of reviews", () => {
  /** A browser for each of these people, taking alerts: what each was sent, read as the browser reads it. */
  function browsers(deps: Deps, ...people: OrgMember[]) {
    const each = people.map((one) => ({ one, keys: browserKeys(`${PUSH_ENDPOINT}-${one.login}`) }));
    const list: PushBrowser[] = each.map(({ one, keys }) => ({ ...keys.subscription.keys, endpoint: keys.subscription.endpoint, login: one.login, accountId: one.id, at: at(5) }));
    const objects = taggedObjects(new Map<string, unknown>([[PUSH_KEY_KEY, makePushKey()], [PUSH_LIST_KEY, { v: 1, browsers: list }]]));
    const requests: PushRequest[] = [];
    deps.ui.alerts = {
      objects,
      send: async (request) => {
        requests.push(request);
        return 201;
      },
    };
    const sent = () =>
      requests.map((request) => {
        const { one, keys } = each.find((browser) => browser.keys.subscription.endpoint === request.endpoint)!;
        return { to: one.login, ...(JSON.parse(decrypt(request.body, keys.ua, keys.auth)) as PushAlert) };
      });
    return { objects, sent };
  }

  it("alerts nothing for what already stood, then each review asked and given once", async () => {
    const { deps, hub, changed, later } = await world();
    const { sent } = browsers(deps, DEV, QA, NEW);
    // The first look takes note of what stands.
    await watchReviews(deps);
    expect(sent()).toEqual([]);
    // Asked on GitHub: the person asked. A review given: the ticket's person.
    hub.asked.push({ kind: "person", login: NEW.login, name: NEW.login });
    hub.reviews.push(review(QA.login, "approved", HEAD, 1));
    changed();
    later(61_000);
    await watchReviews(deps);
    expect(sent().map((one) => [one.to, one.title])).toEqual([
      [NEW.login, `Review asked: ${KEY}`],
      [DEV.login, `${QA.login} approved ${KEY}`],
    ]);
    // Looked at again: nothing more.
    later(61_000);
    await watchReviews(deps);
    expect(sent()).toHaveLength(2);
    // A new commit, and GitHub dismissed the approval: the ticket's person is told it no longer counts.
    hub.head = "c".repeat(40);
    hub.reviews = hub.reviews.map((one) => (one.author?.login === QA.login ? { ...one, state: "dismissed" } : one));
    changed();
    later(61_000);
    await watchReviews(deps);
    expect(sent().slice(2).map((one) => [one.to, one.title])).toEqual([[DEV.login, `${QA.login}'s approval no longer counts on ${KEY}`]]);
    expect(deps.ui.alerts.objects && (await deps.ui.alerts.objects.getJsonTagged(REVIEW_WATCH_KEY))?.value).toBeTruthy();
  });

  it("alerts the ticket's person once for a review made here, and the look after says nothing of it again", async () => {
    const { deps, changed, later } = await world();
    const { sent } = browsers(deps, DEV, QA);
    await watchReviews(deps);
    const made = await call(deps, "POST", `/api/features/${KEY}/review`, QA, reviewBody("changes", { text: "Count from one.", key: "post-0003" }));
    expect(made.statusCode).toBe(200);
    expect(sent().map((one) => [one.to, one.title, one.body])).toEqual([
      [DEV.login, `${QA.login} asked for changes on ${KEY}`, "The agent is making the changes now. Open the ticket to stop it."],
    ]);
  });

  it("alerts the ticket's person once of changes from someone who cannot write, without saying the agent is making them", async () => {
    const { deps, hub, github, changed, later } = await world();
    const { sent } = browsers(deps, DEV, WEBBY);
    await watchReviews(deps);
    github.permission[WEBBY.login] = "READ";
    const made = await call(deps, "POST", `/api/features/${KEY}/review`, WEBBY, reviewBody("changes", { text: "Count from one.", key: "post-0004" }));
    expect(bodyOf(made)).toMatchObject({ started: false });
    expect(sent().map((one) => [one.to, one.title, one.body])).toEqual([
      [DEV.login, `${WEBBY.login} asked for changes on ${KEY}`, "The agent did not start on them. Open the ticket to decide."],
    ]);
    // The tick's look finds the same review on GitHub: it is not alerted again.
    hub.reviews.push(review(WEBBY.login, "changes", HEAD, 0));
    changed();
    later(61_000);
    await watchReviews(deps);
    expect(sent()).toHaveLength(1);
  });
});

describe("reviewers and pull requests in a person's name", () => {
  /** The install keeps people's permission: Merge and Update branch go out in the reader's name. */
  async function keeping() {
    const made = await world();
    const team = made.deps.ui.team;
    made.deps.ui.team = { ...teamPortWith(made.bucket, made.org, madeUpTokenSecrets()), teamMembers: team.teamMembers };
    return made;
  }

  it("gives a reviewer nothing to steer even where they could merge in their own name, and does not ask whether Autopilot could act as them", async () => {
    const { deps } = await keeping();
    const owner = bodyOf<FeatureDetail>(await call(deps, "GET", `/api/features/${KEY}`, DEV));
    expect(vi.mocked(actAsPerson).mock.calls.map(([, person]) => person.login)).toContain(DEV.login);
    vi.mocked(actAsPerson).mockClear();
    const read = bodyOf<FeatureDetail>(await call(deps, "GET", `/api/features/${KEY}`, QA));
    // GitHub would let QA merge in their own name: the page still offers them none of it.
    expect(vi.mocked(actAsPerson).mock.calls.map(([, person]) => person.login)).not.toContain(QA.login);
    expect(read.viewer).toBe("reviewer");
    expect(read.can).toEqual({ merge: [], mergeWait: owner.can.mergeWait, answer: false, requestChanges: false, retry: false, drop: false, startOver: false });
    expect(read.repos.some((row) => row.update === true)).toBe(false);

    // Where the ticket's person sees Update branch and Sign in again, a reviewer's page has neither.
    const steered: FeatureDetail = {
      ...owner,
      repos: owner.repos.map((row) => ({ ...row, update: true as const })),
      can: { ...owner.can, merge: [], mergeWait: "Sign in again to merge.", asYou: "sign_in_again" },
    };
    const asReviewer = bodyOf<FeatureDetail>(asViewer({ reviewer: true } as never, { statusCode: 200, headers: {}, body: JSON.stringify(steered) }));
    expect(asReviewer.repos.map((row) => row.update)).toEqual(owner.repos.map(() => undefined));
    expect(asReviewer.can.asYou).toBeUndefined();
    expect(asReviewer.can.merge).toEqual([]);
  });

  it("refuses Update branch to a reviewer on the server, and updates nothing", async () => {
    const { deps, acted } = await keeping();
    const answer = await call(deps, "POST", `/api/features/${KEY}/update-branch`, QA, { repo: REPO, number: 31, sha: HEAD });
    expect([answer.statusCode, bodyOf(answer).error]).toEqual([403, NOT_YOURS]);
    expect(vi.mocked(actAsPerson)).not.toHaveBeenCalled();
    expect(acted).toEqual([]);
  });

  it("names the person a pull request was opened as its author: they cannot review it, the reviewer can", async () => {
    // Opened by the control function in sample-lead's name (the run's person), recorded as Autopilot's own.
    const { deps, acted } = await world({ author: { login: LEAD.login, bot: false } });
    await keepOwnPull(deps, { v: 1, repo: REPO, number: 31, ticket: KEY, run: "aaaaaaaaaaaa", as: { person: LEAD.id, login: LEAD.login }, at: NOW });
    const page = bodyOf<FeatureDetail>(await call(deps, "GET", `/api/features/${KEY}`, DEV));
    expect(page.repos[0]!.openedAs).toEqual({ as: "person", login: LEAD.login });
    const byQa = bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, QA));
    expect(byQa.pulls.map((pull) => [pull.author, pull.canReview, pull.cannot])).toEqual([[LEAD.login, true, null]]);
    const byLead = bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, LEAD));
    expect(byLead.pulls.map((pull) => [pull.author, pull.canReview, pull.cannot])).toEqual([[LEAD.login, false, REVIEW_WORDS.author]]);
    const refused = await call(deps, "POST", `/api/features/${KEY}/review`, LEAD, reviewBody("approve"));
    expect([refused.statusCode, bodyOf(refused).error]).toEqual([409, REVIEW_WORDS.author]);
    // The ticket's person is still offered no review, whoever it was opened as.
    const own = bodyOf<FeatureReviewing>(await call(deps, "GET", `/api/features/${KEY}/reviewing`, DEV));
    expect(own.pulls.map((pull) => pull.canReview)).toEqual([false]);
    // Home's Needs your review leaves out one's own pull request.
    expect(bodyOf<HomeScreen>(await call(deps, "GET", "/api/home", LEAD)).reviews ?? []).toEqual([]);
    expect(acted).toEqual([]);
  });
});
