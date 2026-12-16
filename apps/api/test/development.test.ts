import { describe, expect, it, vi } from "vitest";
import {
  CHECK_ASKS,
  REPO_QUESTION,
  repoAskOf,
  INSIGHTS_DAYS_KEY,
  INSIGHTS_TICKETS_KEY,
  signRunToken,
  signSession,
  verifyTaskToken,
  type CommitsPage,
  type ConflictFix,
  type ConflictsInput,
  type ExplainInput,
  type FeatureConflicts,
  type FeatureDetail,
  type FeatureExplanations,
  type FeatureFiles,
  type FeatureMergeResult,
  type FeaturesPage,
  type HomeScreen,
  type PendingAsk,
  type PullConflict,
  type PullExplanation,
  type PullsPage,
  type RunClaims,
  type RunResult,
  type SearchResults,
  type ShellData,
  type TicketsPage,
} from "@autopilot/core";
import type {
  CheckEntry,
  CheckSet,
  ChecksWord,
  CommitEntry,
  MergeOutcome,
  OpenPull,
  PullDetail,
  PullsReader,
  RepoTokens,
  SuiteSet,
  TokenKind,
} from "@autopilot/connectors/github-pulls";
import type { TaskSummary } from "@autopilot/connectors/aws";
import type { MergedPull, PullState } from "@autopilot/connectors/github";
import type { BoardIssue, BoardNote, OpenIssue } from "@autopilot/connectors/linear";
import * as say from "../src/messages";
import { HttpError, type FetchLike } from "@autopilot/connectors/http";
import { mergeFeature, postComment, postId, readPost } from "../src/web/development/features";
import { CONFLICTS_NO_BUCKET, FIXES_KEY, MERGING_KEY, conflictKey, type ConflictRecord } from "../src/web/development/conflict-fixes";
import { MERGE_GIVE_UP_MS } from "../src/web/development/conflicts";
import { tick } from "../src/tick";
import type { ObjectStorePort } from "../src/ports";
import { STAMP_KEY } from "../src/stamp";
import { HELD_KEY } from "../src/held";
import { COMMENT_PAGES, COMMENT_PAGES_MS, FeatureLinearClient, TicketClosed, type FeatureComment, type FeatureIssue } from "../src/web/development/linear";
import type { ConditionalObjects } from "../src/web/settings/lease";
import type { SessionObjects } from "../src/web/runs/sessions";
import { codexOf, forgetPull } from "../src/web/development/facts";
import {
  AUTO_BY,
  AUTO_RETRY_MS,
  EXPLAIN_AT_ONCE,
  EXPLAIN_GIVE_UP_MS,
  EXPLAIN_NO_BUCKET,
  WAITS_BUSY,
  WAITS_PAUSED,
  WAITS_TURN,
  explainKey,
  type ExplainRecord,
} from "../src/web/development/explanations";
import { emptyWebMemory } from "../src/ports";
import { MAX_EXPLAIN_DIFF } from "../src/tasks/explain";
import { SHA_KEPT, SHA_LOOKUPS_PER_MINUTE, keepNewest } from "../src/web/home/search";
import { judgeTriggers, runsOnChanges } from "../src/repo-checks";
import { canReview } from "../src/web/development/lists";
import type { DevelopmentPort } from "../src/web/development/port";
import { canStop } from "../src/web/home/screen";
import { UpstreamError } from "../src/home";
import { upstreamAnswer } from "../src/web";
import { BASE, NOW, RUN_KEY, checkedKey, http, httpEvent, noted, setup, taskArn, type World } from "./world";
import { pushing } from "./push-support";
import { watchReady } from "../src/web/alerts/moments";
import {
  MAX_REQUESTED,
  MAX_REQUESTED_CHARS,
  REQUESTED_FINDINGS_LINE,
  pullReviewKey,
  requestedFindingText,
  type KeptPullReview,
  type SettledFinding,
} from "@autopilot/core";
import { TEST_REPOS } from "../../../packages/core/test/repositories";

/**
 * Development, Feature detail and what Home adds: the endpoints, against made-up Linear
 * and GitHub. Nothing here reaches either.
 */

const ORIGIN = "https://autopilot.example.test";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const SESSION = signSession(
  { v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 },
  RUN_KEY,
);

const OTHER_SESSION = signSession(
  { v: 1, id: 4343, login: "sample-teammate", name: "Sample Teammate", avatarUrl: null, exp: NOW / 1000 + 3600 },
  RUN_KEY,
);
const WEB_FOR_TWO: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242, 4343] } };

const asApp = (method: string, path: string, body?: unknown) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${SESSION}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

const bodyOf = (response: { body: string }) => JSON.parse(response.body) as unknown;

// --- Autopilot's notes, written by the code that writes them on a real ticket ---------------

const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const BACKEND = "acme/api";
const MOBILE = "acme/app";
const WEB = "acme/site";
const pullUrl = (repo: string, number: number) => `https://github.com/${repo}/pull/${number}`;
const TASK_ID = "d1a03248dd314679b794e2cea585524b";
const PLAN_RUN = "aaaaaaaaaaaa";
const PART_ONE = "bbbbbbbbbbbb";
const PART_TWO = "cccccccccccc";
const SOLO_RUN = "dddddddddddd";
const ASK_RUN = "eeeeeeeeeeee";
const APP = "autopilot";
/**
 * ECS's word that these runs' workers run. Runs have no time limit, so a run with no ending is
 * going only while ECS has its task running (apps/api/src/live.ts).
 */
const running = (...runIds: string[]): TaskSummary[] =>
  runIds.map((runId, index) => ({ taskId: `${TASK_ID.slice(0, -1)}${index}`, runId, lastStatus: "RUNNING" }));

let count = 0;
const note = (body: string, minutesAgo: number): BoardNote => ({
  id: `note-${++count}`,
  body,
  createdAt: at(minutesAgo),
});

const claims = (runId: string, repo: string, key: string): RunClaims => ({
  v: 1,
  runId,
  issueId: `issue-${key}`,
  issueKey: key,
  repo,
  branch: `autopilot/${key.toLowerCase()}-x`,
  exp: NOW / 1000 + 600,
});

/** ENG-310: planned in two parts, backend then web, each with its pull request open: #31 and #48. */
const planned310 = () => [
  note(say.planStartedComment({ runId: PLAN_RUN, taskId: TASK_ID, repos: [BACKEND, MOBILE, WEB] }), 60),
  note(
    say.planComment(
      {
        v: 1,
        issueId: "issue-ENG-310",
        runId: PLAN_RUN,
        plan: {
          summary: "Sections come from the API.",
          parts: [
            { repo: "backend", task: "Add the sections endpoint." },
            { repo: "web", task: "Read the sections from it." },
          ],
          outside: [],
        },
      },
      RUN_KEY,
    ),
    55,
  ),
  note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-310-x", runId: PART_ONE, taskId: TASK_ID, part: { part: 1, of: 2 } }), 54),
  note(
    say.resultComment(claims(PART_ONE, BACKEND, "ENG-310"), {
      status: "pr_opened",
      summary: "Added the endpoint.",
      prUrl: pullUrl(BACKEND, 31),
      prNumber: 31,
    }),
    40,
  ),
  note(say.startedComment({ repo: WEB, branch: "autopilot/eng-310-x", runId: PART_TWO, taskId: TASK_ID, part: { part: 2, of: 2 } }), 39),
  note(
    say.resultComment(claims(PART_TWO, WEB, "ENG-310"), {
      status: "pr_opened",
      summary: "The page reads it.",
      prUrl: pullUrl(WEB, 48),
      prNumber: 48,
    }),
    20,
  ),
];

/** ENG-616: one run going on mobile, started five minutes ago. */
const working616 = () => [
  note(say.startedComment({ repo: MOBILE, branch: "autopilot/eng-616-x", runId: SOLO_RUN, taskId: TASK_ID }), 5),
];

/** ENG-320: a backend run that stopped to ask Claude's two questions. */
const asking320 = () => [
  note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-320-x", runId: ASK_RUN, taskId: TASK_ID }), 30),
  note(
    say.resultComment(claims(ASK_RUN, BACKEND, "ENG-320"), {
      status: "blocked",
      summary: "Claude Code needs answers before it can write the export.",
      details: ["Which columns?", "Cancelled orders too?"],
    }),
    25,
  ),
];

const ticket = (key: string, title: string, notes: BoardNote[]): BoardIssue => ({
  id: `issue-${key}`,
  identifier: key,
  title,
  url: `https://linear.app/acme/issue/${key}/some-title`,
  updatedAt: at(1),
  stateType: "started",
  notes,
});

const T310 = () => ticket("ENG-310", "Dashboard sections", planned310());
const T616 = () => ticket("ENG-616", "[FE-RN] Merge the notification services", working616());
const T320 = () => ticket("ENG-320", "[BE] Export orders", asking320());

/** ENG-310 planned in three parts, each with its pull request: backend #31, mobile #12, web #48. */
const planned3 = () => [
  note(say.planStartedComment({ runId: PLAN_RUN, taskId: TASK_ID, repos: [BACKEND, MOBILE, WEB] }), 90),
  note(
    say.planComment(
      {
        v: 1,
        issueId: "issue-ENG-310",
        runId: PLAN_RUN,
        plan: {
          summary: "Sections everywhere.",
          parts: [
            { repo: "backend", task: "Add the sections endpoint." },
            { repo: "mobile", task: "Show them in the app." },
            { repo: "web", task: "Show them on the web." },
          ],
          outside: [],
        },
      },
      RUN_KEY,
    ),
    85,
  ),
  ...([
    [BACKEND, 31, PART_ONE],
    [MOBILE, 12, PART_TWO],
    [WEB, 48, "ffffffffffff"],
  ] as const).flatMap(([repo, number, runId], index) => [
    note(say.startedComment({ repo, branch: "autopilot/eng-310-x", runId, taskId: TASK_ID, part: { part: index + 1, of: 3 } }), 80 - index * 20),
    note(
      say.resultComment(claims(runId, repo, "ENG-310"), { status: "pr_opened", summary: "Done.", prUrl: pullUrl(repo, number), prNumber: number }),
      70 - index * 20,
    ),
  ]),
];

/** The ticket as Feature detail reads it: Autopilot's notes, and anyone else's comments. */
function issueOf(board: BoardIssue, more: FeatureComment[] = [], change: Partial<FeatureIssue> = {}): FeatureIssue {
  const notes: FeatureComment[] = board.notes.map((each) => ({
    ...each,
    user: { name: "Autopilot", avatarUrl: null, me: true },
  }));
  return {
    id: board.id,
    identifier: board.identifier,
    title: board.title,
    description: "Load the sections from the API.",
    url: board.url,
    updatedAt: board.updatedAt,
    teamKey: "ENG",
    stateName: "In Review",
    stateType: board.stateType,
    labels: [
      { id: "label-autopilot", name: "Autopilot" },
      { id: "label-bug", name: "Bug" },
    ],
    comments: [...notes, ...more].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)),
    moreComments: false,
    ...change,
  };
}

const pullState = (repo: string, number: number, state: PullState["state"] = "open"): PullState => ({
  number,
  url: pullUrl(repo, number),
  state,
  endedAt: state === "open" ? null : at(5),
  mergedBy: state === "merged" ? "octo-cat" : null,
});

/** How GitHub's list says #31 and #48 stand, for Home. */
const PULLS = { 31: pullState(BACKEND, 31), 48: pullState(WEB, 48) };

// --- GitHub's pull requests -----------------------------------------------------------------

const sha = (n: number) => n.toString(16).padStart(40, "0");

/** An open pull request with its checks: what the reader's list and a commit's checks give together. */
function openPull(repo: string, number: number, change: Partial<OpenPull> = {}): OpenPull {
  return {
    number,
    title: `ENG-310 in ${repo}`,
    url: pullUrl(repo, number),
    draft: false,
    author: { login: APP, bot: true },
    branch: "autopilot/eng-310-x",
    headSha: sha(number),
    createdAt: at(40),
    updatedAt: at(20),
    body: "",
    checks: "passed",
    reviews: [],
    reviewsAsked: 0,
    comments: [],
    ...change,
  };
}

/** The checks behind a word, as GitHub would list them. */
const checkList = (word: ChecksWord): CheckEntry[] =>
  word === "none" ? [] : [{ id: "run:7001", name: word === "running" ? "build" : "test", state: word, url: null }];

const detailOf = (pull: OpenPull, change: Partial<PullDetail> = {}): PullDetail => ({
  ...pull,
  state: "open",
  mergedAt: null,
  closedAt: null,
  mergedBy: null,
  mergeable: true,
  files: 6,
  additions: 120,
  deletions: 14,
  checkList: checkList(change.checks ?? pull.checks),
  checksComplete: true,
  ...change,
});

/** What Codex's review comment looks like, as the App's account posts it. */
const codexSays = (verdict: "approve" | "request-changes", words: string, minutesAgo = 15) => ({
  author: { login: APP, bot: true },
  body: `${words}\n\n<!-- autopilot:codex-review verdict=${verdict} run=0123456789ab -->`,
  at: at(minutesAgo),
  url: null,
});

const commit = (hex: string, title: string, minutesAgo: number): CommitEntry => ({
  sha: hex,
  title,
  author: "sample-approver",
  at: at(minutesAgo),
  url: `https://github.com/commit/${hex.slice(0, 7)}`,
});

interface Hub {
  /** Each repository's open pull requests, with their checks, by its name. */
  open: Record<string, OpenPull[]>;
  /** Pull requests in full, with their checks, as "name#number". */
  details: Record<string, PullDetail>;
  commits: Record<string, CommitEntry[]>;
  /** Repositories GitHub does not answer for, by name. */
  down: string[];
  /** Repositories whose checks GitHub does not give, by name, while it lists their pull requests. */
  checksDown: string[];
  /** What GitHub says to a merge, as "name#number". Not here: it merges. */
  outcomes: Record<string, MergeOutcome>;
  /** GitHub Actions' runs on a commit, by its sha. Not here: all finished and passed. */
  suites: Record<string, SuiteSet>;
  /** When a pull request's head commit was committed, by its sha. Not here: half an hour ago. */
  committed: Record<string, string>;
  /** What happens on GitHub or in Linear once a merge is done, as "name#number". */
  afterMerge?: (merged: string) => void;
}

/** A pull request without its checks: as the reader's list or pull gives it. */
function withoutChecks<T extends { checks: unknown }>(pull: T): Omit<T, "checks" | "checkList" | "checksComplete"> {
  const { checks: _checks, checkList: _list, checksComplete: _complete, ...rest } = pull as T & { checkList?: unknown; checksComplete?: unknown };
  return rest;
}

/**
 * The bucket's conditional writes, as ObjectStore answers S3: a condition that does not hold
 * writes nothing and gives null. `beforePut` may throw, as the function stopping there would.
 */
function fakeBucket() {
  const kept = new Map<string, { value: unknown; etag: string }>();
  let version = 0;
  const hooks: { beforePut?: (key: string, value: unknown) => void } = {};
  const writes: ConditionalObjects = {
    getJsonTagged: async (key) => {
      const found = kept.get(checkedKey(key));
      return found ? { value: structuredClone(found.value), etag: found.etag } : null;
    },
    putJsonIf: async (key, value, condition) => {
      checkedKey(key);
      hooks.beforePut?.(key, value);
      const found = kept.get(key);
      if ("ifMatch" in condition ? found?.etag !== condition.ifMatch : found !== undefined) return null;
      const etag = `"v${++version}"`;
      kept.set(key, { value: structuredClone(value), etag });
      return etag;
    },
  };
  /** The post's record, by its key. */
  const record = (issueId: string, kind: "answer" | "changes", postKey = "post-0001") =>
    kept.get(`config/posts/${issueId}/${kind}-${postKey}.json`)?.value as Record<string, unknown> | undefined;
  return { writes, kept, hooks, record };
}

/** A store that takes the change stamp (stamp.ts) and nothing else. `moves` counts its moves. */
function stampStore() {
  let moved = 0;
  const objects: ObjectStorePort = {
    getJson: async (key) => (checkedKey(key), null),
    putJson: async (key) => {
      if (checkedKey(key) === STAMP_KEY) moved += 1;
    },
    uploadUrl: async (key) => (checkedKey(key), "https://example.com/upload"),
    downloadUrl: async (key) => (checkedKey(key), "https://example.com/download"),
  };
  return { objects, moves: () => moved };
}

/**
 * The function with its fakes. `log` holds every write, in order: merges, the description,
 * labels and comments. `tokens` (from the world) holds each repository token that was made.
 */
function world(change: Partial<World> = {}, hubChange: Partial<Hub> = {}, issues: FeatureIssue[] = []) {
  const made = setup({ web: WEB_ON, person: null, ...change });
  const hub: Hub = { open: {}, details: {}, commits: {}, down: [], checksDown: [], outcomes: {}, suites: {}, committed: {}, ...hubChange };
  const desk = {
    issues,
    down: false,
    commentDown: false,
    /** Linear refuses to move a ticket back to work. */
    reopenDown: false,
    /** How many times in a row Linear refuses to put the label on. */
    labelFailures: 0,
    /** How many times in a row taking the label off fails, as the function stopping there would. */
    unlabelFailures: 0,
    /** Each comment posted, by its id. */
    posts: new Map<string, string>(),
    /** Runs each time Linear has given a ticket, after the copy is made: Linear may change meanwhile. */
    afterRead: undefined as ((issue: FeatureIssue) => void) | undefined,
    /** Awaited before Linear gives a ticket: a request held there holds its lease. */
    hold: undefined as Promise<void> | undefined,
    /** Comments Linear has but leaves out of the ticket it gives, as past its first page. */
    unpaged: new Set<string>(),
    /** Linear does not give the description when it is read again just before a write. */
    descriptionDown: false,
  };
  const bucket = fakeBucket();
  const log: string[] = [];
  const descriptions: string[] = [];
  /** Each question put to GitHub's reader, as "what name": none is kept here. */
  const calls: string[] = [];
  /** A commit's checks: those of a pull request in full, else of an open one, else none. */
  const checksAt = (name: string, head: string): CheckSet => {
    const detail = Object.entries(hub.details).find(([key, pull]) => key.startsWith(`${name}#`) && pull.headSha === head)?.[1];
    if (detail) return { word: detail.checks, list: detail.checkList, complete: detail.checksComplete };
    const open = (hub.open[name] ?? []).find((pull) => pull.headSha === head);
    return open ? { word: open.checks, list: checkList(open.checks), complete: true } : { word: "none", list: [], complete: true };
  };
  const reader = (name: string, tokens: RepoTokens): PullsReader => {
    // Each call asks for its kind of token, as the real reader does.
    const up = async (kind: TokenKind, what: string) => {
      calls.push(`${what} ${name}`);
      await tokens(kind);
      if (hub.down.includes(name)) throw new Error(`GitHub does not answer for ${name}`);
    };
    return {
      openPulls: async () => {
        await up("pulls", "list");
        return { pulls: structuredClone((hub.open[name] ?? []).map(withoutChecks)), more: false };
      },
      pull: async (number) => {
        await up("pulls", `pull #${number}`);
        const detail = hub.details[`${name}#${number}`];
        return detail ? structuredClone(withoutChecks(detail)) : null;
      },
      checks: async (head) => {
        await up("checks", `checks ${head.slice(0, 7)}`);
        if (hub.checksDown.includes(name)) throw new Error(`GitHub gives no checks for ${name}`);
        return structuredClone(checksAt(name, head));
      },
      commits: async (howMany) => {
        await up("read", "commits");
        return structuredClone((hub.commits[name] ?? []).slice(0, howMany));
      },
      suites: async (head) => {
        await up("checks", `suites ${head.slice(0, 7)}`);
        return structuredClone(hub.suites[head] ?? { running: 0, failed: 0, complete: true });
      },
      commit: async (wanted) => {
        await up("read", `commit ${wanted}`);
        const listed = (hub.commits[name] ?? []).find((each) => each.sha.startsWith(wanted));
        if (listed) return structuredClone(listed);
        // A pull request's head commit, as the merge asks when it was made.
        const head = Object.entries(hub.details).find(([key, pull]) => key.startsWith(`${name}#`) && pull.headSha === wanted)?.[1];
        return head ? { ...commit(head.headSha, head.title, 30), at: hub.committed[head.headSha] ?? at(30) } : null;
      },
    };
  };
  const issueOn = (id: string) => desk.issues.find((issue) => issue.id === id);
  const port: DevelopmentPort = {
    github: (_owner, name, tokens) => reader(name, tokens),
    githubToMerge: (_owner, name, token) => ({
      merge: async (number, head) => {
        log.push(`merge ${name}#${number} at ${head} with ${token}`);
        const outcome = hub.outcomes[`${name}#${number}`] ?? { merged: true, sha: "f".repeat(40) };
        if (outcome.merged) hub.afterMerge?.(`${name}#${number}`);
        return outcome;
      },
    }),
    linear: async () => ({
      feature: async (key) => {
        if (desk.hold) await desk.hold;
        if (desk.down) throw new Error("Linear does not answer");
        const issue = desk.issues.find((each) => each.identifier === key);
        const copy = structuredClone(issue ?? null);
        if (copy) copy.comments = copy.comments.filter((each) => !desk.unpaged.has(each.id));
        if (issue) desk.afterRead?.(issue);
        return copy;
      },
      stateOf: async (id) => {
        if (desk.down) throw new Error("Linear does not answer");
        return issueOn(id)?.stateType ?? null;
      },
      // By its id, wherever it is in the thread.
      comment: async (id) => {
        if (desk.down) throw new Error("Linear does not answer");
        for (const issue of desk.issues) {
          const found = issue.comments.find((each) => each.id === id);
          if (found) return { issueId: issue.id, createdAt: found.createdAt };
        }
        return null;
      },
      descriptionOf: async (id) => {
        if (desk.down || desk.descriptionDown) throw new Error("Linear does not answer");
        return issueOn(id)?.description ?? null;
      },
      setDescription: async (id, text) => {
        log.push("describe");
        descriptions.push(text);
        const issue = issueOn(id);
        if (issue) issue.description = text;
      },
      removeLabel: async (id, labelId) => {
        if (desk.unlabelFailures > 0) {
          desk.unlabelFailures--;
          throw new Error("the function stopped");
        }
        log.push(`unlabel ${labelId}`);
        const issue = issueOn(id);
        if (issue) issue.labels = issue.labels.filter((label) => label.id !== labelId);
      },
      // As the real client does it: the state read again just before the move, then to the
      // team's first started state.
      reopen: async (id) => {
        if (desk.reopenDown) throw new Error("Linear refused to move the ticket");
        const issue = issueOn(id);
        if (issue?.stateType === "canceled" || issue?.stateType === "duplicate") throw new TicketClosed();
        if (issue?.stateType !== "completed") return null;
        log.push("reopen");
        Object.assign(issue, { stateType: "started", stateName: "In Progress" });
        return "In Progress";
      },
      // As the real client does it: a post under an id Linear has already counts as done.
      postComment: async (id, commentId, body) => {
        if (desk.commentDown) throw new Error("Linear refused the comment");
        if (desk.posts.has(commentId)) return;
        log.push("comment");
        desk.posts.set(commentId, body);
        issueOn(id)?.comments.push({
          id: commentId,
          body,
          createdAt: new Date(made.deps.now()).toISOString(),
          user: { name: "Autopilot", avatarUrl: null, me: true },
        });
      },
    }),
    writes: bucket.writes,
  };
  made.deps.ui.development = port;
  const linear = made.deps.linear;
  made.deps.linear = async () => {
    const client = await linear();
    return {
      ...client,
      addLabel: async (id, team, name) => {
        log.push(`label ${name}`);
        if (desk.labelFailures > 0) {
          desk.labelFailures--;
          throw new Error("Linear refused the label");
        }
        const issue = issueOn(id);
        if (issue && !issue.labels.some((label) => label.name.toLowerCase() === name)) {
          issue.labels.push({ id: "label-autopilot", name: "Autopilot" });
        }
        return client.addLabel(id, team, name);
      },
    };
  };
  const posted = () => [...desk.posts.values()];
  /** The kinds of token made, in order, for one repository. */
  const tokensFor = (name: string) => made.tokens.filter((token) => token.repo === name).map((token) => token.access);
  /** Tokens made that can merge. */
  const writeTokens = () => made.tokens.filter((token) => token.access === "write");
  /** Moves the clock on. */
  const later = (ms: number) => {
    const now = made.deps.now();
    made.deps.now = () => now + ms;
  };
  /** Runs `then` as soon as a token that can merge is made: just before a merge call. */
  const onWriteToken = (then: (repo: string) => void) => {
    const app = made.deps.githubApp;
    made.deps.githubApp = async () => {
      const real = await app();
      return {
        ...real,
        createRepoToken: async (installation, repo, access) => {
          const token = await real.createRepoToken(installation, repo, access);
          if (access === "write") then(String(repo));
          return token;
        },
      };
    };
  };
  return { ...made, hub, desk, bucket, log, descriptions, calls, posted, tokensFor, writeTokens, later, onWriteToken };
}

// --- Development ----------------------------------------------------------------------------

describe("Development's features", () => {
  const get = async (deps: Parameters<typeof http>[1]) => {
    const response = await http(asApp("GET", "/api/development/features"), deps);
    expect(response.statusCode).toBe(200);
    const page = bodyOf(response) as FeaturesPage;
    return (key: string) => {
      const row = page.features.find((each) => each.key === key)!;
      return { status: row.status, parts: row.parts.map((part) => `${part.repo}: ${part.stage}`), next: row.next };
    };
  };

  it("gives each of Autopilot's tickets its share in each repository, and what is next", async () => {
    const { deps } = world(
      { board: [T310(), T616()], pulls: PULLS, recentTasks: running(SOLO_RUN) },
      { open: { "api": [openPull(BACKEND, 31)], site: [openPull(WEB, 48, { checks: "running" })] } },
    );
    const row = await get(deps);
    expect(row("ENG-310")).toEqual({
      status: "needs_you",
      parts: ["backend: ready_to_merge", "web: checks_running"],
      next: { kind: "merge", label: "Review" },
    });
    expect(row("ENG-616")).toEqual({
      status: "agent_working",
      parts: ["mobile: implementing"],
      next: { kind: "watch", label: "Watch live" },
    });
  });

  it("offers to merge the feature once every pull request is ready", async () => {
    const { deps } = world(
      { board: [T310()], pulls: PULLS },
      { open: { "api": [openPull(BACKEND, 31)], site: [openPull(WEB, 48)] } },
    );
    expect((await get(deps))("ENG-310").next).toEqual({ kind: "merge", label: "Merge feature" });
  });

  it("does not call a part ready to merge on checks GitHub did not give again", async () => {
    const { deps, hub, later } = world(
      { board: [T310()], pulls: PULLS },
      { open: { "api": [openPull(BACKEND, 31)], site: [openPull(WEB, 48)] } },
    );
    expect((await get(deps))("ENG-310").parts).toEqual(["backend: ready_to_merge", "web: ready_to_merge"]);
    hub.checksDown.push("site");
    later(2 * 60_000 + 1);
    expect((await get(deps))("ENG-310")).toMatchObject({
      parts: ["backend: ready_to_merge", "web: open"],
      next: { kind: "merge", label: "Review" },
    });
  });

  it("keeps a feature waiting on a merge while a part is open, though Linear marks the ticket Done", async () => {
    // Linear marks a ticket Done when its first pull request merges: the backend part merged.
    const pulls = { 31: pullState(BACKEND, 31, "merged"), 48: pullState(WEB, 48) };
    const lists = { open: { site: [openPull(WEB, 48)] } };
    const { deps } = world({ board: [{ ...T310(), stateType: "completed" }], pulls }, lists);
    expect((await get(deps))("ENG-310")).toEqual({
      status: "needs_you",
      parts: ["backend: merged", "web: ready_to_merge"],
      next: { kind: "merge", label: "Merge feature" },
    });
    // Cancelled, or a duplicate, it waits for nobody.
    for (const stateType of ["canceled", "duplicate"]) {
      const dropped = world({ board: [{ ...T310(), stateType }], pulls }, lists);
      expect((await get(dropped.deps))("ENG-310"), stateType).toMatchObject({
        status: "cancelled",
        next: { kind: "done", label: "Cancelled" },
      });
    }
  });

  it("says no more than open of a pull request whose repository GitHub could not list", async () => {
    const { deps } = world(
      { board: [T310()], pulls: PULLS },
      { open: { "api": [openPull(BACKEND, 31, { comments: [codexSays("request-changes", "Fix the route.")] })] }, down: ["site"] },
    );
    expect((await get(deps))("ENG-310").parts).toEqual(["backend: changes_asked", "web: open"]);
    expect(noted(deps).join("\n")).toContain("GitHub could not list site");
  });
});

// --- What GitHub and Linear say, where a ticket shows ---------------------------------------

/**
 * ENG-634 as it was on 2026-12-11, a minute after its run was stopped: its title names the
 * backend, a run opened #120, a person asked for changes, the run that started on that was
 * stopped, and meanwhile the person had merged #120 on GitHub, which moved the ticket to Done.
 */
const RUN_634 = "5f002803be2a";
const BRANCH_634 = "autopilot/eng-634-x";
const CLAIMS_634 = claims("c3c3c3c3c3c3", BACKEND, "ENG-634");
const upToPull634 = () => [
  note(say.startedComment({ repo: BACKEND, branch: BRANCH_634, runId: CLAIMS_634.runId, taskId: TASK_ID }), 178),
  note(
    say.resultComment(CLAIMS_634, { status: "pr_opened", summary: "ENG-634 is implemented.", prUrl: pullUrl(BACKEND, 120), prNumber: 120 }),
    41,
  ),
];
const changesRun634 = () => [
  ...upToPull634(),
  note(say.startedComment({ repo: BACKEND, branch: BRANCH_634, runId: RUN_634, taskId: TASK_ID }), 28),
];
const stopped634 = () => [
  ...changesRun634(),
  note(
    say.resultComment(claims(RUN_634, BACKEND, "ENG-634"), {
      status: "blocked",
      summary: "Claude Code ended without a result (exit 143).",
      stopped: true,
    }),
    0.5,
  ),
];
const T634 = (notes: BoardNote[], change: Partial<BoardIssue> = {}): BoardIssue => ({
  ...ticket("ENG-634", "[BE] Every writer saves a sales lead through one path", notes),
  ...change,
});
/** Merged on GitHub by a person a minute ago, after the run on it began. */
const MERGED_120: PullState = { ...pullState(BACKEND, 120, "merged"), endedAt: at(1), mergedBy: "monalisa" };
const DONE = { stateType: "completed" };
const merged120 = () =>
  detailOf(openPull(BACKEND, 120, { title: "[BE] Every writer saves a sales lead through one path", branch: BRANCH_634 }), {
    state: "merged",
    mergedAt: at(1),
    closedAt: at(1),
    mergedBy: "monalisa",
  });
/** A pull request a person opened for a ticket: GitHub has it under the ticket's key. */
const byHand = (number: number, key: string, change: Partial<OpenPull> = {}) =>
  openPull(BACKEND, number, {
    title: `${key} by hand`,
    branch: `feature/${key.toLowerCase()}-by-hand`,
    author: { login: "octo-cat", bot: false },
    ...change,
  });
/** ENG-320 with a run that could not finish, and nothing pushed. */
const failed320 = () =>
  ticket("ENG-320", "[BE] Export orders", [
    note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-320-x", runId: ASK_RUN, taskId: TASK_ID }), 30),
    note(say.resultComment(claims(ASK_RUN, BACKEND, "ENG-320"), { status: "failed", summary: "The build broke." }), 25),
  ]);

describe("a ticket as GitHub and Linear have it, on Development and its page", () => {
  const rows = async (deps: Parameters<typeof http>[1]) => {
    const response = await http(asApp("GET", "/api/development/features"), deps);
    expect(response.statusCode).toBe(200);
    const page = bodyOf(response) as FeaturesPage;
    return (key: string) => {
      const row = page.features.find((each) => each.key === key)!;
      return {
        status: row.status,
        parts: row.parts.map((part) => `${part.repo}: ${part.stage}${part.pull ? ` #${part.pull.number}` : ""}`),
        next: row.next,
      };
    };
  };
  const page = async (deps: Parameters<typeof http>[1], key: string) => {
    const response = await http(asApp("GET", `/api/features/${key}`), deps);
    expect(response.statusCode).toBe(200);
    return bodyOf(response) as FeatureDetail;
  };
  const NOTHING_TO_DO = { merge: [], mergeWait: null, answer: false, requestChanges: false, retry: false, drop: false };

  it("lists ENG-634 as merged with its pull request, not as cancelled with none", async () => {
    const { deps } = world({ board: [T634(stopped634(), DONE)], pulls: { 120: MERGED_120 } });
    expect((await rows(deps))("ENG-634")).toEqual({
      status: "merged",
      parts: ["backend: merged #120"],
      next: { kind: "done", label: "Done" },
    });
    // Home has it as merged too, asks nothing about it, and the sidebar counts nothing.
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    expect(home.tickets.find((row) => row.key === "ENG-634")).toMatchObject({ status: "merged", pull: { number: 120, state: "merged" } });
    expect(home.gates).toEqual([]);
    expect(home.inFlight).toEqual([]);
    expect((bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData).counts).toEqual({});
  });

  it("shows ENG-634's page as merged, with the pull request and nothing left to do", async () => {
    const board = T634(stopped634(), DONE);
    const { deps } = world({}, { details: { "api#120": merged120() } }, [issueOf(board, [], { stateName: "Done" })]);
    const detail = await page(deps, "ENG-634");
    expect(detail).toMatchObject({ key: "ENG-634", status: "merged", state: "Done", stopped: null, questions: [] });
    expect(detail.repos).toHaveLength(1);
    expect(detail.repos[0]).toMatchObject({ repo: "backend", stage: "merged", pull: { repo: BACKEND, number: 120, state: "merged" } });
    expect(detail.can).toEqual(NOTHING_TO_DO);
    // Its files and its fix are the merged pull request's.
    const files = bodyOf(await http(asApp("GET", "/api/features/ENG-634/files"), deps)) as FeatureFiles;
    expect(files.pulls.map((each) => each.pull.number)).toEqual([120]);
  });

  it("keeps ENG-634's pull request while the run that was to change it works", async () => {
    const lists = { open: { "api": [openPull(BACKEND, 120, { branch: BRANCH_634 })] } };
    const { deps } = world({ board: [T634(changesRun634())], pulls: { 120: pullState(BACKEND, 120) }, recentTasks: running(RUN_634) }, lists);
    expect((await rows(deps))("ENG-634")).toEqual({
      status: "agent_working",
      // The agent is on it: its checks do not make it ready for anybody yet.
      parts: ["backend: implementing #120"],
      next: { kind: "watch", label: "Watch live" },
    });
    // Merged on GitHub while that run still goes: the pull request says so, and the run shows.
    const merged = world({ board: [T634(changesRun634(), DONE)], pulls: { 120: MERGED_120 }, recentTasks: running(RUN_634) });
    expect((await rows(merged.deps))("ENG-634")).toEqual({
      status: "agent_working",
      parts: ["backend: merged #120"],
      next: { kind: "watch", label: "Watch live" },
    });
    const home = bodyOf(await http(asApp("GET", "/api/home"), merged.deps)) as HomeScreen;
    expect(home.inFlight?.map((run) => run.runId)).toEqual([RUN_634]);
  });

  it("puts a ticket back at its open pull request when a person stopped the run that was to add to it", async () => {
    const lists = { open: { "api": [openPull(BACKEND, 120, { branch: BRANCH_634 })] } };
    const { deps } = world({ board: [T634(stopped634())], pulls: { 120: pullState(BACKEND, 120) } }, lists);
    expect((await rows(deps))("ENG-634")).toEqual({
      status: "needs_you",
      parts: ["backend: ready_to_merge #120"],
      next: { kind: "merge", label: "Merge feature" },
    });
    expect((bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData).counts).toEqual({ development: 1 });
    // And its page offers the merge again.
    const open = detailOf(openPull(BACKEND, 120, { branch: BRANCH_634 }));
    const shown = world({}, { details: { "api#120": open } }, [issueOf(T634(stopped634()))]);
    const detail = await page(shown.deps, "ENG-634");
    expect(detail).toMatchObject({ status: "needs_you", stopped: null });
    expect(detail.can).toMatchObject({ merge: [{ repo: BACKEND, number: 120, sha: sha(120) }], requestChanges: true, retry: false });
  });

  describe("a run that was adding to an open pull request, and failed or stopped", () => {
    const open120 = () => detailOf(openPull(BACKEND, 120, { branch: BRANCH_634 }));
    /** The run asked to change #120, with its start note as written since 2026-12-11 or before. */
    const followUp = (ending: RunResult, addsTo?: { url: string; sha: string | null }) => [
      ...upToPull634(),
      note(say.startedComment({ repo: BACKEND, branch: BRANCH_634, runId: RUN_634, taskId: TASK_ID, ...(addsTo ? { addsTo } : {}) }), 28),
      note(say.resultComment(claims(RUN_634, BACKEND, "ENG-634"), ending), 0.5),
    ];
    const FAILED: RunResult = { status: "failed", summary: "The build broke." };

    it("offers Merge beside why it stopped and Try again", async () => {
      const shown = world({}, { details: { "api#120": open120() } }, [issueOf(T634(followUp(FAILED)))]);
      const detail = await page(shown.deps, "ENG-634");
      expect(detail.status).toBe("failed");
      expect(detail.stopped).not.toBeNull();
      expect(detail.can).toMatchObject({ merge: [{ repo: BACKEND, number: 120, sha: sha(120) }], retry: true, drop: true });
      // A start note from before says no commit: whether the run pushed is not known.
      expect(detail.afterStop).toEqual({ repo: BACKEND, number: 120, asked: "add to the pull request", pushed: null });
      // And the merge goes, as any merge from the page.
      const asked = { repo: BACKEND, number: 120, sha: sha(120) };
      const merge = bodyOf(await http(asApp("POST", "/api/features/ENG-634/merge", { pulls: [asked] }), shown.deps)) as FeatureMergeResult;
      expect(merge).toMatchObject({ merged: [{ repo: BACKEND, number: 120 }], refused: null });
    });

    it("says what the run was asked, and whether it pushed anything before it stopped", async () => {
      const changes = posted("c-9", postComment("changes", "octo-cat", "Keep the old column too."), 29);
      const untouched = world({}, { details: { "api#120": open120() } }, [
        issueOf(T634(followUp(FAILED, { url: pullUrl(BACKEND, 120), sha: sha(120) })), [changes]),
      ]);
      expect((await page(untouched.deps, "ENG-634")).afterStop).toEqual({
        repo: BACKEND,
        number: 120,
        asked: 'make these changes: "Keep the old column too"',
        pushed: false,
      });
      // The branch moved while the run worked: it pushed something, and that is what gets merged.
      const moved = world({}, { details: { "api#120": open120() } }, [
        issueOf(T634(followUp({ status: "timed_out", summary: "Too slow." }, { url: pullUrl(BACKEND, 120), sha: "e".repeat(40) }))),
      ]);
      expect((await page(moved.deps, "ENG-634")).afterStop).toMatchObject({ pushed: true });
    });

    it("marks the verdict and the explanation as from before what a stopped run pushed, and writes neither again by itself", async () => {
      const before = "e".repeat(40);
      // Codex reviewed, and Claude explained, the commit the run started from; the run pushed past it.
      const reviewed = { ...codexSays("approve", "Sound."), body: `Sound.\n\n<!-- autopilot:codex-review verdict=approve run=0123456789ab sha=${before} -->` };
      const moved = world({ diffs: EXPLAIN_DIFFS }, { details: { "api#120": detailOf(openPull(BACKEND, 120, { branch: BRANCH_634, comments: [reviewed] })) } }, [
        issueOf(T634(followUp({ status: "timed_out", summary: "Too slow." }, { url: pullUrl(BACKEND, 120), sha: before }))),
      ]);
      const key = explainKey({ owner: "acme", name: "api" }, 120);
      const kept: ExplainRecord = {
        v: 1,
        repo: BACKEND,
        pull: 120,
        state: "ready",
        runId: CLAIMS_634.runId,
        by: `run ${CLAIMS_634.runId}`,
        headSha: before,
        startedAt: NOW - 3_600_000,
        ticket: { key: "ENG-634", title: "x", description: "" },
        explanation: { headSha: before, at: new Date(NOW - 3_600_000).toISOString(), problem: "Before.", fix: "After.", files: [], check: [] },
      };
      moved.bucket.kept.set(key, { value: kept, etag: '"run"' });
      const detail = await page(moved.deps, "ENG-634");
      expect(detail.afterStop).toMatchObject({ number: 120, pushed: true });
      expect(detail.repos[0]!.evidence!.codex).toMatchObject({ sha: before });
      expect(detail.repos[0]!.pull!.headSha).toBe(sha(120));
      expect(detail.explanations!.pulls[0]).toMatchObject({ headSha: sha(120), state: "ready", explanation: { headSha: before } });
      expect(moved.launches).toEqual([]);
      expect(moved.bucket.kept.get(key)!.value).toEqual(kept);
    });

    it("alerts at most once for its commits, as any ticket the page offers to merge (alerts in moments.ts)", async () => {
      const shown = world({}, { details: { "api#120": open120() } }, [issueOf(T634(followUp(FAILED)))]);
      const push = pushing(shown.deps);
      // The first look takes note of what waits; the next ones alert only what changed since.
      for (let n = 0; n < 4; n++) {
        await watchReady(shown.deps);
        shown.later(60_000);
      }
      const merges = push.sent.map((_, at) => push.read(at)).filter((alert) => alert.id.startsWith("merge:"));
      expect(merges.length).toBeLessThanOrEqual(1);
      expect((await page(shown.deps, "ENG-634")).can.merge).toHaveLength(1);
    });

    it("leaves Merge as it was when the run stopped to ask, or when its pull request is not open", async () => {
      const asking = followUp({ status: "blocked", summary: "Claude Code needs answers before it can go on.", details: ["Which?"] });
      const shown = world({}, { details: { "api#120": open120() } }, [issueOf(T634(asking))]);
      const detail = await page(shown.deps, "ENG-634");
      expect(detail.can.merge).toEqual([]);
      expect(detail.afterStop).toBeNull();
      const closed = world({}, { details: { "api#120": detailOf(openPull(BACKEND, 120, { branch: BRANCH_634 }), { state: "closed", closedAt: at(1) }) } }, [
        issueOf(T634(followUp(FAILED))),
      ]);
      const shut = await page(closed.deps, "ENG-634");
      expect(shut.can.merge).toEqual([]);
      expect(shut.afterStop).toBeNull();
    });

    it("tells a person's Stop the same way, where Merge was offered already", async () => {
      const shown = world({}, { details: { "api#120": open120() } }, [issueOf(T634(stopped634()))]);
      expect((await page(shown.deps, "ENG-634")).afterStop).toMatchObject({ number: 120, pushed: null });
    });
  });

  it("shows a ticket closed by hand in Linear as done, not as cancelled", async () => {
    const { deps } = world({ board: [{ ...failed320(), ...DONE }, { ...T616(), stateType: "canceled" }], recentTasks: [] });
    const row = await rows(deps);
    expect(row("ENG-320")).toEqual({ status: "done", parts: ["backend: no_pull"], next: { kind: "done", label: "Done" } });
    expect(row("ENG-616")).toMatchObject({ status: "cancelled", next: { kind: "done", label: "Cancelled" } });
    const shown = world({}, {}, [issueOf({ ...failed320(), ...DONE }, [], { stateName: "Done" })]);
    const detail = await page(shown.deps, "ENG-320");
    expect(detail).toMatchObject({ status: "done", state: "Done", stopped: null });
    expect(detail.can).toEqual(NOTHING_TO_DO);
  });

  it("shows a pull request a person opened for the ticket, and leaves it to them", async () => {
    const lists = { open: { "api": [byHand(77, "ENG-320")] } };
    const { deps } = world({ board: [failed320()], recentTasks: [] }, lists);
    expect((await rows(deps))("ENG-320")).toEqual({
      status: "failed",
      parts: ["backend: ready_to_merge #77"],
      next: { kind: "open", label: "See why it stopped" },
    });
    // It makes no card and counts for nothing in the sidebar: it is not Autopilot's to merge.
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    expect(home.gates.map((gate) => gate.kind)).toEqual(["blocked"]);
    expect((bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData).counts).toEqual({});

    // The ticket's page shows it in full, as GitHub has it, and offers no merge of it.
    const shown = world({ recentTasks: [] }, { ...lists, details: { "api#77": detailOf(byHand(77, "ENG-320")) } }, [issueOf(failed320())]);
    const detail = await page(shown.deps, "ENG-320");
    expect(detail.status).toBe("failed");
    expect(detail.repos[0]).toMatchObject({
      repo: "backend",
      stage: "ready_to_merge",
      pull: { repo: BACKEND, number: 77, state: "open", branch: "feature/eng-320-by-hand" },
      checks: "passed",
      // Its words are a person's: none of them is read as Autopilot's summary.
      evidence: { summary: null, ran: null, notDone: [] },
    });
    expect(detail.can).toMatchObject({ merge: [], mergeWait: null, requestChanges: false, retry: true });
    const files = bodyOf(await http(asApp("GET", "/api/features/ENG-320/files"), shown.deps)) as FeatureFiles;
    expect(files.pulls.map((each) => each.pull.number)).toEqual([77]);
    // A merge from the web app is refused, of the feature and of the pull request by itself:
    // the ticket does not wait on one of Autopilot's.
    const asked = { repo: BACKEND, number: 77, sha: sha(77) };
    const merge = bodyOf(await http(asApp("POST", "/api/features/ENG-320/merge", { pulls: [asked] }), shown.deps)) as FeatureMergeResult;
    expect(merge).toMatchObject({ merged: [], refused: "Its last run stopped." });
    expect(bodyOf(await http(asApp("POST", "/api/pulls/merge", asked), shown.deps))).toMatchObject({ merged: false });
    expect(shown.log.filter((line) => line.startsWith("merge "))).toEqual([]);
    expect(shown.writeTokens()).toEqual([]);

    // Nor are its merge conflicts Autopilot's to fix: the page says where they are fixed, and
    // asking starts nothing.
    shown.hub.details["api#77"] = { ...shown.hub.details["api#77"]!, mergeable: false };
    forgetPull(shown.deps, "acme", "api", 77);
    const theirs = "Autopilot did not open it: fix its conflicts on GitHub.";
    const conflicts = bodyOf(await http(asApp("GET", "/api/features/ENG-320/conflicts"), shown.deps)) as FeatureConflicts;
    expect(conflicts.pulls.map((each) => [each.pull.number, each.conflicting, each.blocked])).toEqual([[77, true, theirs]]);
    const fix = await http(asApp("POST", "/api/features/ENG-320/conflicts", asked), shown.deps);
    expect(bodyOf(fix)).toMatchObject({ fix: null, refused: theirs });
    const pressed = await http(asApp("POST", "/api/features/ENG-320/merge", { pulls: [asked] }), shown.deps);
    expect(bodyOf(pressed)).toMatchObject({ merged: [], refused: "Its last run stopped." });
    // Only the explanation the page's read starts: a person's pull request is the ticket's too.
    expect(shown.launches.map((each) => each.environment.AUTOPILOT_TASK_KIND)).toEqual(["explain"]);
    expect(shown.writeTokens()).toEqual([]);
  });

  it("counts the ticket as merged once the person's pull request is merged", async () => {
    const merged: MergedPull = {
      number: 77,
      title: "ENG-320 by hand",
      url: pullUrl(BACKEND, 77),
      mergedAt: at(10),
      author: "octo-cat",
      branch: "feature/eng-320-by-hand",
    };
    const { deps } = world({ board: [{ ...failed320(), ...DONE }], recentTasks: [], merged: { "api": [merged] } });
    expect((await rows(deps))("ENG-320")).toEqual({
      status: "merged",
      parts: ["backend: merged #77"],
      next: { kind: "done", label: "Done" },
    });
    // Before Linear has caught up, the run's ending no longer stands either.
    const early = world({ board: [failed320()], recentTasks: [], merged: { "api": [merged] } });
    expect((await rows(early.deps))("ENG-320")).toMatchObject({ status: "merged", parts: ["backend: merged #77"] });
  });

  it("waits on the person's pull request, without offering a merge, once Autopilot's own was closed", async () => {
    const closed: PullState = { ...pullState(BACKEND, 120, "closed"), endedAt: at(20) };
    const lists = { open: { "api": [byHand(77, "ENG-634")] } };
    const { deps } = world({ board: [T634(upToPull634())], pulls: { 120: closed } }, lists);
    expect((await rows(deps))("ENG-634")).toEqual({
      status: "needs_you",
      parts: ["backend: ready_to_merge #77"],
      next: { kind: "merge", label: "Review" },
    });
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    expect(home.gates).toEqual([]);
    expect((bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData).counts).toEqual({});
    // Without it, the ticket's work was thrown away.
    const alone = world({ board: [T634(upToPull634())], pulls: { 120: closed } });
    expect((await rows(alone.deps))("ENG-634")).toMatchObject({ status: "cancelled", parts: ["backend: closed #120"] });
  });

  it("shows a ticket labelled again after its pull request was closed as the new run has it", async () => {
    // #120 thrown away an hour ago, the branch deleted, and the label put on again: that run
    // starts afresh, and will have a pull request of its own.
    const closed: PullState = { ...pullState(BACKEND, 120, "closed"), endedAt: at(35) };
    const going = world({ board: [T634(changesRun634())], pulls: { 120: closed }, recentTasks: running(RUN_634) });
    expect((await rows(going.deps))("ENG-634")).toEqual({
      status: "agent_working",
      parts: ["backend: implementing"],
      next: { kind: "watch", label: "Watch live" },
    });
    // It could not finish: the ticket says so, and is not cancelled with the old pull request.
    const failed = [
      ...changesRun634(),
      note(say.resultComment(claims(RUN_634, BACKEND, "ENG-634"), { status: "failed", summary: "The build broke." }), 10),
    ];
    const stopped = world({ board: [T634(failed)], pulls: { 120: closed }, recentTasks: [] });
    expect((await rows(stopped.deps))("ENG-634")).toEqual({
      status: "failed",
      parts: ["backend: stopped"],
      next: { kind: "open", label: "See why it stopped" },
    });
    const closedDetail = detailOf(openPull(BACKEND, 120, { branch: BRANCH_634 }), { state: "closed", closedAt: at(35) });
    const shown = world({ recentTasks: [] }, { details: { "api#120": closedDetail } }, [issueOf(T634(failed))]);
    const detail = await page(shown.deps, "ENG-634");
    expect(detail).toMatchObject({ status: "failed", stopped: "The run could not finish." });
    expect(detail.repos).toEqual([expect.objectContaining({ repo: "backend", stage: "stopped", pull: null })]);
    expect(detail.can).toMatchObject({ merge: [], retry: true, drop: true });
  });

  it("shows what the notes name when GitHub's lists cannot be read", async () => {
    const { deps } = world({ board: [T634(stopped634(), DONE)], pulls: { 120: MERGED_120 }, listError: new Error("GitHub is down") }, { down: ["api", "app", "site"] });
    expect((await rows(deps))("ENG-634")).toMatchObject({ status: "merged", parts: ["backend: merged #120"] });
  });
});

describe("Development's pull requests", () => {
  it("lists every open pull request of the three repositories, the most recently changed first", async () => {
    const { deps } = world(
      {},
      {
        open: {
          "api": [openPull(BACKEND, 31, { comments: [codexSays("approve", "Looks right.")], updatedAt: at(10) })],
          app: [
            openPull(MOBILE, 98, {
              title: "xcodegen-migration",
              branch: "xcodegen",
              author: { login: "Octo-Cat", bot: false },
              reviewsAsked: 1,
              updatedAt: at(2),
            }),
            // Another bot's pull request is not Autopilot's, and not the person's either.
            openPull(MOBILE, 99, { title: "Bump a package", branch: "bump", author: { login: "dependabot", bot: true }, updatedAt: at(30) }),
          ],
        },
        down: ["site"],
      },
    );
    const response = await http(asApp("GET", "/api/development/pulls"), deps);
    expect(response.statusCode).toBe(200);
    const page = bodyOf(response) as PullsPage;
    expect(page.pulls.map((pull) => [pull.fullName, pull.number, pull.author, pull.ticketKey, pull.review, pull.reviewBy])).toEqual([
      [MOBILE, 98, { kind: "person", login: "Octo-Cat", you: true }, null, "waiting", "person"],
      [BACKEND, 31, { kind: "agent", login: APP, you: false }, "ENG-310", "approved", "codex"],
      [MOBILE, 99, { kind: "person", login: "dependabot", you: false }, null, "none", null],
    ]);
    expect(page.pulls[1]?.headSha).toBe(sha(31));
    expect(page.unread).toEqual(["web"]);
    expect(page.canReview).toBe(canReview());
  });

  it("keeps showing a repository GitHub stops answering for, with the time it last answered", async () => {
    const { deps, hub, later } = world({}, { open: { "api": [openPull(BACKEND, 31)] }, down: ["site"] });
    const first = bodyOf(await http(asApp("GET", "/api/development/pulls"), deps)) as PullsPage;
    expect([first.unread, first.stale]).toEqual([["web"], []]);
    later(31_000);
    hub.down.push("api");
    const page = bodyOf(await http(asApp("GET", "/api/development/pulls"), deps)) as PullsPage;
    expect(page.pulls.map((pull) => pull.number)).toEqual([31]);
    expect(page.stale).toEqual([{ repo: "backend", at: iso(NOW) }]);
    // Its checks are from then too: not known now.
    expect(page.pulls[0]?.checksStale).toBe(true);
    // A repository that never answered is still left out.
    expect(page.unread).toEqual(["web"]);
    expect(page.generatedAt).toBe(iso(NOW));
  });

  it("marks checks GitHub did not give again as not known, though the list is new", async () => {
    const { deps, hub, later } = world({}, { open: { "api": [openPull(BACKEND, 31)] } });
    const first = bodyOf(await http(asApp("GET", "/api/development/pulls"), deps)) as PullsPage;
    expect(first.pulls.map((pull) => [pull.checks, pull.checksStale])).toEqual([["passed", false]]);
    hub.checksDown.push("api");
    later(2 * 60_000 + 1);
    const page = bodyOf(await http(asApp("GET", "/api/development/pulls"), deps)) as PullsPage;
    expect(page.stale).toEqual([]);
    expect(page.pulls.map((pull) => [pull.checks, pull.checksStale])).toEqual([["passed", true]]);
  });

  it("fails, naming GitHub, only when no repository could be listed", async () => {
    const { deps } = world({}, { down: ["api", "app", "site"] });
    const response = await http(asApp("GET", "/api/development/pulls"), deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "GitHub" });
  });
});

describe("Development's tickets and commits", () => {
  const openIssue = (key: string, title: string, labels: string[], minutesAgo: number): OpenIssue => ({
    id: `issue-${key}`,
    identifier: key,
    title,
    description: "",
    url: `https://linear.app/acme/issue/${key}/x`,
    updatedAt: at(minutesAgo),
    priority: 0,
    stateName: "Todo",
    stateType: "unstarted",
    labels,
    children: 0,
  });

  it("lists the team's open tickets, newest first, and marks the ones that carry the label", async () => {
    const { deps } = world({
      open: [
        openIssue("ENG-921", "Invoice reminders", [], 3),
        openIssue("ENG-310", "[BE] Dashboard sections", [" Autopilot "], 1),
        { ...openIssue("ENG-1", "Elsewhere", [], 0), url: "https://example.com/not-linear" },
      ],
    });
    const response = await http(asApp("GET", "/api/development/tickets"), deps);
    expect(response.statusCode).toBe(200);
    const page = bodyOf(response) as TicketsPage;
    expect(page.tickets.map((row) => [row.key, row.title, row.repo, row.labelled, row.state])).toEqual([
      ["ENG-310", "Dashboard sections", "backend", true, "Todo"],
      ["ENG-921", "Invoice reminders", null, false, "Todo"],
    ]);
  });

  it("names Linear when it cannot list the tickets and none were read before", async () => {
    const { deps } = world({ openError: new Error("Linear is down") });
    const response = await http(asApp("GET", "/api/development/tickets"), deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "Linear" });
  });

  it("lists each repository's newest commits, newest first, and which could not be read", async () => {
    const { deps } = world(
      {},
      {
        commits: {
          "api": [commit("0123456789abcdef0123456789abcdef01234567", "ENG-611 validate phone numbers", 60)],
          site: [commit("89abcdef0123456789abcdef0123456789abcdef", "Fix a typo", 5)],
        },
        down: ["app"],
      },
    );
    const response = await http(asApp("GET", "/api/development/commits"), deps);
    expect(response.statusCode).toBe(200);
    const page = bodyOf(response) as CommitsPage;
    expect(page.commits.map((row) => [row.repo, row.title, row.ticketKey])).toEqual([
      ["web", "Fix a typo", null],
      ["backend", "ENG-611 validate phone numbers", "ENG-611"],
    ]);
    expect(page.unread).toEqual(["mobile"]);
  });
});

// --- Feature detail -------------------------------------------------------------------------

/** #31 and #48 in full: what Autopilot wrote in them, their checks, and Codex's word. */
function fullPulls(): Record<string, PullDetail> {
  const backendBody = [
    "## Summary",
    "",
    "A new endpoint returns the sections.",
    "",
    "## Checks",
    "",
    "go test ./...: ok",
    "",
    "## Not done by Autopilot",
    "",
    "- Offline caching, as asked.",
    "",
    "## Review by Codex",
    "",
    "It matches the plan.",
    "",
    "Verdict: approve",
  ].join("\n");
  return {
    "api#31": detailOf(openPull(BACKEND, 31, { body: backendBody }), {
      checkList: [
        { name: "test", state: "passed", url: "https://github.com/runs/1" },
        { name: "lint", state: "passed", url: null },
      ],
    }),
    "site#48": detailOf(
      openPull(WEB, 48, {
        checks: "running",
        body: "## Summary\n\nThe page reads it.\n\n![After](https://example.com/after.png)",
        comments: [codexSays("approve", "Looks right.")],
      }),
      {
        checkList: [
          { name: "build", state: "running", url: null },
          { name: "test", state: "passed", url: null },
        ],
      },
    ),
  };
}

/** #31 and #48 with every check passed, each changed as given: what a merge is decided on. */
function readyPulls(change: Record<string, Partial<PullDetail>> = {}): Record<string, PullDetail> {
  const pulls = fullPulls();
  const web = pulls["site#48"]!;
  pulls["site#48"] = { ...web, checks: "passed", checkList: web.checkList.map((check) => ({ ...check, state: "passed" })) };
  for (const [key, more] of Object.entries(change)) pulls[key] = { ...pulls[key]!, ...more };
  return pulls;
}

const iso = (ms: number) => new Date(ms).toISOString();

const person = (id: string, name: string, body: string, minutesAgo: number): FeatureComment => ({
  id,
  body,
  createdAt: at(minutesAgo),
  user: { name, avatarUrl: null, me: false },
});

/** A comment the web app posted with Autopilot's key, for a person. */
const posted = (id: string, body: string, minutesAgo: number): FeatureComment => ({
  id,
  body,
  createdAt: at(minutesAgo),
  user: { name: "Autopilot", avatarUrl: null, me: true },
});

describe("Feature detail", () => {
  const issue310 = () =>
    issueOf(T310(), [
      person("c-1", "Sample Approver", "Can the order be fixed?", 50),
      posted("c-2", postComment("answer", "octo-cat", "The API sets the order."), 45),
    ]);

  it("gives one row per repository: its pull request, checks, review and evidence", async () => {
    const { deps } = world({}, { details: fullPulls() }, [issue310()]);
    const response = await http(asApp("GET", "/api/features/ENG-310"), deps);
    expect(response.statusCode).toBe(200);
    const detail = bodyOf(response) as FeatureDetail;
    expect(detail).toMatchObject({ key: "ENG-310", title: "Dashboard sections", status: "needs_you", state: "In Review", stopped: null });
    const [backend, web] = detail.repos;
    expect(backend).toMatchObject({
      repo: "backend",
      stage: "ready_to_merge",
      pull: { repo: BACKEND, number: 31, state: "open", headSha: sha(31), files: 6 },
      checks: "passed",
      checksNote: "2 of 2 passed",
      review: "approved",
      reviewBy: "codex",
      evidence: {
        summary: "A new endpoint returns the sections.",
        ran: "go test ./...: ok",
        screens: [],
        codex: { verdict: "approve", at: null },
        notDone: ["Offline caching, as asked."],
      },
    });
    expect(web).toMatchObject({
      repo: "web",
      stage: "checks_running",
      checks: "running",
      checksNote: "1 of 2 passed, 1 running",
      evidence: {
        screens: [{ label: "After", url: "https://example.com/after.png" }],
        codex: { verdict: "approve", text: "Looks right.", at: at(15) },
      },
    });
    // A check still running holds the whole feature back, and says which.
    expect(detail.can).toEqual({
      merge: [],
      mergeWait: "web #48: Checks are still running: build.",
      answer: false,
      requestChanges: true,
      retry: false,
      drop: false,
    });
  });

  it("offers the merge, in the plan's order at the commits shown, once every part may be merged", async () => {
    const { deps } = world({}, { details: readyPulls() }, [issue310()]);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail.can).toEqual({
      merge: [
        { repo: BACKEND, number: 31, sha: sha(31) },
        { repo: WEB, number: 48, sha: sha(48) },
      ],
      mergeWait: null,
      answer: false,
      requestChanges: true,
      retry: false,
      drop: false,
    });
    // Codex's word is shown, and not asked for: the person's click is the approval.
    const unreviewed = world({}, { details: readyPulls({ "site#48": { comments: [] } }) }, [issue310()]);
    const plain = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), unreviewed.deps)) as FeatureDetail;
    expect(plain.repos[1]?.evidence?.codex).toBeNull();
    expect(plain.can.merge).toHaveLength(2);
  });

  it("holds the merge back while a part's checks are GitHub's word from before", async () => {
    const { deps, hub, later } = world({}, { details: readyPulls() }, [issue310()]);
    expect((bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail).can.merge).toHaveLength(2);
    hub.checksDown.push("api");
    later(2 * 60_000 + 1);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail.repos[0]).toMatchObject({ stage: "open", checks: "passed", checksStale: true, evidence: { checksStale: true } });
    expect(detail.repos[1]).toMatchObject({ stage: "ready_to_merge", checksStale: false, evidence: { checksStale: false } });
    expect(detail.can).toMatchObject({ merge: [], mergeWait: "backend #31: Its checks are not known just now: GitHub did not answer." });
  });

  it("dates each region by the oldest read behind it, not by when the page asked", async () => {
    const { deps, later } = world({}, { details: readyPulls() }, [issue310()]);
    await http(asApp("GET", "/api/features/ENG-310"), deps);
    // GitHub's answers are reused for 15 seconds, Repo readiness's for ten minutes.
    later(10_000);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail.ages).toEqual({ linear: iso(NOW + 10_000), github: iso(NOW), readiness: iso(NOW) });
    expect(detail.generatedAt).toBe(iso(NOW));
  });

  it("treats every pull request as a person's while the App's own name cannot be read", async () => {
    const { deps } = world({}, { details: readyPulls() }, [issue310()]);
    const app = deps.githubApp;
    deps.githubApp = async () => ({
      ...(await app()),
      describe: async () => {
        throw new Error("GitHub is down");
      },
    });
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail.can.merge).toEqual([]);
    expect(detail.can.mergeWait).toBe("backend #31: Autopilot could not tell its own pull requests apart just now.");
    // What Autopilot wrote in them is not taken as its own: an autopilot/ branch proves nothing.
    expect(detail.repos[0]?.evidence).toMatchObject({ summary: null, codex: null, notDone: [] });
  });

  it("tells the thread: the plan, people's comments and what was sent from the web app", async () => {
    const { deps } = world({}, { details: fullPulls() }, [issue310()]);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    // Oldest first, as in Linear.
    expect(detail.thread.map((entry) => [entry.kind, entry.who.name, entry.text, entry.items])).toEqual([
      ["plan", "Claude", "Sections come from the API.", ["Backend: Add the sections endpoint.", "Web: Read the sections from it."]],
      ["comment", "Sample Approver", "Can the order be fixed?", []],
      ["answer", "octo-cat", "The API sets the order.", []],
    ]);
    expect(detail.runs.map((run) => [run.kind, run.repo, run.outcome])).toEqual([
      ["code", "web", "pull_request"],
      ["code", "backend", "pull_request"],
      ["plan", null, "planned"],
    ]);
  });

  it("carries Claude's questions, and lets them be answered", async () => {
    const { deps } = world({}, {}, [issueOf(T320())]);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-320"), deps)) as FeatureDetail;
    expect(detail.questions).toEqual(["Which columns?", "Cancelled orders too?"]);
    // Questions are answered, not tried again; the ticket may still be taken off Autopilot.
    expect(detail.can).toEqual({ merge: [], mergeWait: null, answer: true, requestChanges: false, retry: false, drop: true });
    expect(detail.thread.at(-1)).toMatchObject({ kind: "question", items: ["Which columns?", "Cancelled orders too?"] });
  });

  it("has no ticket of another team, none Linear lacks, and none outside Linear", async () => {
    const stranger = issueOf(ticket("ENG-777", "[BE] Elsewhere", []), [], { url: "https://example.com/ENG-777" });
    const { deps } = world({}, {}, [issueOf(T310(), [], { teamKey: "OPS" }), stranger]);
    for (const key of ["OPS-1", "ENG-310", "ENG-999", "ENG-777", "ENG-0"]) {
      const response = await http(asApp("GET", `/api/features/${key}`), deps);
      expect(response.statusCode, key).toBe(404);
      expect(bodyOf(response)).toEqual({ error: "no such ticket" });
    }
  });

  it("names Linear when it does not answer", async () => {
    const { deps, desk } = world();
    desk.down = true;
    const response = await http(asApp("GET", "/api/features/ENG-310"), deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "Linear" });
  });

  it("reads back what it posts, and nothing that only looks like it", () => {
    const words = "First line.\n\n> a quote\nLast line.";
    expect(readPost(postComment("changes", "octo-cat", words))).toEqual({ kind: "changes", login: "octo-cat", text: words });
    expect(readPost(postComment("answer", "sample-approver", "Yes."))).toEqual({ kind: "answer", login: "sample-approver", text: "Yes." });
    expect(readPost("**Autopilot** opened a pull request: https://github.com/x")).toBeNull();
    expect(readPost("**Answer** by someone <script> from the web app:\n\nYes.")).toBeNull();
  });
});

describe("Feature detail's files changed", () => {
  const issue310 = () => issueOf(T310());
  /** Each pull request's diff, as GitHub gives it, by number. */
  const DIFFS = {
    31: [
      "diff --git a/api/sections.go b/api/sections.go",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/api/sections.go",
      "@@ -0,0 +1,2 @@",
      "+package api",
      "+// Sections.",
      "",
    ].join("\n"),
    48: [
      "diff --git a/src/home.tsx b/src/home.tsx",
      "index 1..2 100644",
      "--- a/src/home.tsx",
      "+++ b/src/home.tsx",
      "@@ -3,2 +3,2 @@ export function Home() {",
      "-  const sections = FIXED;",
      "+  const sections = useSections();",
      "   return <Page />;",
      "",
    ].join("\n"),
  };
  const diffsAsked = (asked: readonly string[]) => asked.filter((what) => what.startsWith("github diff"));

  it("gives each pull request's files with their hunks, in the rows' order, read with a token for the pull request and its code", async () => {
    const { deps, asked } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    const response = await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    expect(response.statusCode).toBe(200);
    const files = bodyOf(response) as FeatureFiles;
    expect(files).toMatchObject({ key: "ENG-310", title: "Dashboard sections", generatedAt: iso(NOW) });
    expect(files.pulls).toEqual([
      {
        repo: "backend",
        pull: { repo: BACKEND, number: 31, url: pullUrl(BACKEND, 31), state: "open" },
        headSha: sha(31),
        files: 6,
        additions: 120,
        deletions: 14,
        changed: [
          {
            path: "api/sections.go",
            from: null,
            status: "added",
            additions: 2,
            deletions: 0,
            binary: false,
            hunks: [{ header: "@@ -0,0 +1,2 @@", oldStart: 0, newStart: 1, lines: ["+package api", "+// Sections."] }],
          },
        ],
        tooLarge: false,
      },
      expect.objectContaining({
        repo: "web",
        pull: expect.objectContaining({ repo: WEB, number: 48 }),
        changed: [expect.objectContaining({ path: "src/home.tsx", status: "modified", additions: 1, deletions: 1 })],
      }),
    ]);
    // A diff is the code: GitHub refuses it to the token that reads pull requests alone.
    expect(diffsAsked(asked)).toEqual(["github diff api#31 with token-review", "github diff site#48 with token-review"]);
  });

  it("reads a head commit's changes from GitHub once, and again once the head moves", async () => {
    const { deps, asked, hub } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    expect(diffsAsked(asked)).toHaveLength(2);
    // A new commit on #31: its changes are read again, and #48's are not.
    hub.details["api#31"] = { ...hub.details["api#31"]!, headSha: sha(310) };
    forgetPull(deps, "acme", "api", 31);
    const again = bodyOf(await http(asApp("GET", "/api/features/ENG-310/files"), deps)) as FeatureFiles;
    expect(again.pulls[0]!.headSha).toBe(sha(310));
    expect(diffsAsked(asked)).toEqual([
      "github diff api#31 with token-review",
      "github diff site#48 with token-review",
      "github diff api#31 with token-review",
    ]);
  });

  it("never keeps a diff under a head it may not be of: a push while it is read leaves it unkept", async () => {
    const { deps, asked, hub } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    const repo = deps.repo;
    let pushed = false;
    deps.repo = (token, owner, name) => {
      const real = repo(token, owner, name);
      return {
        ...real,
        pullDiff: async (number) => {
          const diff = await real.pullDiff(number);
          if (number === 31 && !pushed) {
            pushed = true;
            hub.details["api#31"] = { ...hub.details["api#31"]!, headSha: sha(310) };
          }
          return diff;
        },
      };
    };
    // The page still has #31 at its old head: the diff read is not kept under it. It is read once
    // more for the new head, and kept under that one; the next look, still at the old head, reads
    // it again to learn the head moved, and finds the new head's kept.
    await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    // #48's head held: its diff was kept.
    expect(diffsAsked(asked)).toEqual([
      "github diff api#31 with token-review",
      "github diff site#48 with token-review",
      "github diff api#31 with token-review",
      "github diff api#31 with token-review",
    ]);
    // At its new head, it is kept as before.
    forgetPull(deps, "acme", "api", 31);
    const again = bodyOf(await http(asApp("GET", "/api/features/ENG-310/files"), deps)) as FeatureFiles;
    expect(again.pulls[0]!.headSha).toBe(sha(310));
    await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    expect(diffsAsked(asked)).toHaveLength(4);
  });

  it("never gives one commit's changes under another's name: a push while the diff is read gives the new head's", async () => {
    const { deps, hub } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    const repo = deps.repo;
    const later = [
      "diff --git a/api/later.go b/api/later.go",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/api/later.go",
      "@@ -0,0 +1,1 @@",
      "+package api",
      "",
    ].join("\n");
    let pushed = false;
    deps.repo = (token, owner, name) => {
      const real = repo(token, owner, name);
      return {
        ...real,
        // The push lands after the pull request was read and before its diff: GitHub gives the new head's.
        pullDiff: async (number) => {
          if (number !== 31) return real.pullDiff(number);
          if (!pushed) {
            pushed = true;
            hub.details["api#31"] = { ...hub.details["api#31"]!, headSha: sha(310), files: 1, additions: 1, deletions: 0 };
          }
          return later;
        },
      };
    };
    const files = bodyOf(await http(asApp("GET", "/api/features/ENG-310/files"), deps)) as FeatureFiles;
    expect(files.pulls[0]).toMatchObject({ headSha: sha(310), files: 1, additions: 1, deletions: 0 });
    expect(files.pulls[0]!.changed!.map((file) => file.path)).toEqual(["api/later.go"]);

    // A head that moves at every read is GitHub's to name: nothing is given under a head it is not of.
    let next = 400;
    deps.repo = (token, owner, name) => {
      const real = repo(token, owner, name);
      return {
        ...real,
        pullDiff: async (number) => {
          if (number === 31) hub.details["api#31"] = { ...hub.details["api#31"]!, headSha: sha(next++) };
          return real.pullDiff(number);
        },
      };
    };
    hub.details["api#31"] = { ...hub.details["api#31"]!, headSha: sha(399) };
    forgetPull(deps, "acme", "api", 31);
    const moving = await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    expect(moving.statusCode).toBe(502);
    expect(bodyOf(moving)).toEqual({ error: "upstream", connector: "GitHub" });
  });

  it("gives the counts alone, and says so, when GitHub will not give a diff that large", async () => {
    const { deps, world: made } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    made.diffError = new HttpError("GitHub", 406, "Sorry, the diff exceeded the maximum number of lines (20000)");
    const files = bodyOf(await http(asApp("GET", "/api/features/ENG-310/files"), deps)) as FeatureFiles;
    expect(files.pulls.map((pull) => [pull.repo, pull.files, pull.changed, pull.tooLarge])).toEqual([
      ["backend", 6, null, true],
      ["web", 6, null, true],
    ]);
  });

  it("names GitHub when it does not answer, and has no ticket Linear does not have", async () => {
    const { deps, world: made } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    made.diffError = new Error("GitHub is down");
    const down = await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    expect(down.statusCode).toBe(502);
    expect(bodyOf(down)).toEqual({ error: "upstream", connector: "GitHub" });
    // Not kept: the next look asks GitHub again, and has the changes.
    made.diffError = undefined;
    const back = await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    expect(back.statusCode).toBe(200);
    const missing = await http(asApp("GET", "/api/features/ENG-999/files"), deps);
    expect(missing.statusCode).toBe(404);
    expect(bodyOf(missing)).toEqual({ error: "no such ticket" });
  });

  it("says what GitHub answered when it refuses or fails, and that it took too long, not that it could not be reached", async () => {
    const { deps, world: made } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    // What GitHub says to a token that may not read the code, as it did on 2026-12-11.
    made.diffError = new HttpError("GitHub", 403, '{"message":"Resource not accessible by integration","status":"403"}');
    const refused = await http(asApp("GET", "/api/features/ENG-310/files"), deps);
    expect([refused.statusCode, bodyOf(refused)]).toEqual([502, { error: "upstream", connector: "GitHub", answered: 403 }]);
    // What it said is in the function's own notes, not in the answer.
    expect(noted(deps).at(-1)).toBe(
      'GET /api/features/ENG-310/files | GitHub failed: GitHub answered 403: {"message":"Resource not accessible by integration","status":"403"}',
    );
    made.diffError = new HttpError("GitHub", 503, "Service Unavailable");
    expect(bodyOf(await http(asApp("GET", "/api/features/ENG-310/files"), deps))).toEqual({ error: "upstream", connector: "GitHub", answered: 503 });
    made.diffError = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(bodyOf(await http(asApp("GET", "/api/features/ENG-310/files"), deps))).toEqual({ error: "upstream", connector: "GitHub", timedOut: true });
    // Only the named service's own answer counts as what it answered.
    expect(upstreamAnswer(new UpstreamError("AWS", new HttpError("GitHub", 403, "no")))).toEqual({ error: "upstream", connector: "AWS" });
  });

  it("reads a ticket's pull requests side by side: one slow diff does not hold up the next", async () => {
    const { deps } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    // The stand-in for GitHub, with a first diff that does not come until it is let go.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const order: string[] = [];
    const repo = deps.repo;
    deps.repo = (token, owner, name) => {
      const real = repo(token, owner, name);
      return {
        ...real,
        pullDiff: async (number) => {
          order.push(`asked ${name}#${number}`);
          if (number === 31) await held;
          order.push(`read ${name}#${number}`);
          return real.pullDiff(number);
        },
      };
    };
    const answer = http(asApp("GET", "/api/features/ENG-310/files"), deps);
    await vi.waitFor(() => expect(order).toEqual(["asked api#31", "asked site#48", "read site#48"]));
    release();
    const files = bodyOf(await answer) as FeatureFiles;
    // In the rows' order all the same.
    expect(files.pulls.map((pull) => pull.pull.number)).toEqual([31, 48]);
  });

  it("is only for people signed in to the web app", async () => {
    const { deps } = world({ diffs: DIFFS }, { details: fullPulls() }, [issue310()]);
    const response = await http(httpEvent("GET", "/api/features/ENG-310/files", "", { origin: ORIGIN }), deps);
    expect(response.statusCode).toBe(401);
  });
});

describe("merging a feature", () => {
  const merge = (deps: Parameters<typeof http>[1], body: unknown) => http(asApp("POST", "/api/features/ENG-310/merge", body), deps);
  const mergeOne = (deps: Parameters<typeof http>[1], body: unknown) => http(asApp("POST", "/api/pulls/merge", body), deps);
  const both = { pulls: [{ repo: BACKEND, number: 31, sha: sha(31) }, { repo: WEB, number: 48, sha: sha(48) }] };
  const backendOnly = { pulls: [{ repo: BACKEND, number: 31, sha: sha(31) }] };
  const BACK_31 = { repo: BACKEND, number: 31 };
  const WEB_48 = { repo: WEB, number: 48 };
  const result = (change: Partial<FeatureMergeResult>): FeatureMergeResult => ({
    merged: [],
    failed: null,
    untried: [],
    refused: null,
    ...change,
  });
  const merged31 = (pull: PullDetail): PullDetail => ({ ...pull, state: "merged", mergedAt: at(0), mergedBy: "octo-cat" });

  it("merges every open part, in the plan's order, each at the commit shown, with a token made for it", async () => {
    const { deps, log, writeTokens } = world({}, { details: readyPulls() }, [issueOf(T310())]);
    deps.webMemory.home = { at: NOW, data: {} as HomeScreen };
    const response = await merge(deps, both);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response) as FeatureMergeResult).toEqual(result({ merged: [BACK_31, WEB_48] }));
    expect(log).toEqual([`merge api#31 at ${sha(31)} with token-write`, `merge site#48 at ${sha(48)} with token-write`]);
    expect(writeTokens().map((token) => token.repo)).toEqual(["api", "site"]);
    expect(deps.webMemory.home).toBeUndefined();
  });

  it("refuses one part sent alone while another is open, the wrong order, and another feature's", async () => {
    const { deps, log, writeTokens } = world({}, { details: readyPulls() }, [issueOf(T310())]);
    for (const pulls of [
      [{ repo: BACKEND, number: 31, sha: sha(31) }],
      [{ repo: WEB, number: 48, sha: sha(48) }],
      [{ repo: WEB, number: 48, sha: sha(48) }, { repo: BACKEND, number: 31, sha: sha(31) }],
      [{ repo: BACKEND, number: 99, sha: sha(99) }, { repo: WEB, number: 48, sha: sha(48) }],
    ]) {
      const response = await merge(deps, { pulls });
      expect(response.statusCode).toBe(409);
      expect(bodyOf(response)).toEqual({ error: "name every open pull request of the feature, in the plan's order" });
    }
    for (const body of [
      {},
      { pulls: [] },
      { pulls: [{ repo: BACKEND, number: 31, sha: "abc" }] },
      { pulls: [{ repo: "example/elsewhere", number: 31, sha: sha(31) }] },
      { pulls: [{ repo: BACKEND, number: 31, sha: sha(31), noChecks: "yes" }] },
    ]) {
      const response = await merge(deps, body);
      expect(response.statusCode).toBe(400);
      expect(bodyOf(response)).toEqual({ error: "name the pull requests to merge" });
    }
    expect(log).toEqual([]);
    expect(writeTokens()).toEqual([]);
  });

  it("refuses while a part is still being built: the feature, and the part before it alone", async () => {
    // Part 2 started 39 minutes ago and has not reported: its run is still going.
    const building = issueOf(ticket("ENG-310", "Dashboard sections", planned310().slice(0, -1)));
    const { deps, log, writeTokens } = world({ recentTasks: running(PART_TWO) }, { details: readyPulls() }, [building]);
    const refused = "Autopilot is still working on this ticket.";
    expect(bodyOf(await merge(deps, backendOnly))).toEqual(result({ untried: [BACK_31], refused }));
    expect(bodyOf(await mergeOne(deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: false, reason: `ENG-310: ${refused}` });
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail.can).toMatchObject({ merge: [], mergeWait: refused, requestChanges: false });
    expect(log).toEqual([]);
    expect(writeTokens()).toEqual([]);
  });

  it("merges a part alone only once every part before it in the plan is merged", async () => {
    const { deps, hub, log, writeTokens } = world({}, { details: readyPulls() }, [issueOf(T310())]);
    expect(bodyOf(await mergeOne(deps, { repo: WEB, number: 48, sha: sha(48) }))).toEqual({
      merged: false,
      reason: "Merge backend #31 first: it comes before this one in ENG-310's plan.",
    });
    expect(writeTokens()).toEqual([]);
    expect(bodyOf(await mergeOne(deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: true, sha: "f".repeat(40) });
    hub.details["api#31"] = merged31(hub.details["api#31"]!);
    expect(bodyOf(await mergeOne(deps, { repo: WEB, number: 48, sha: sha(48) }))).toEqual({ merged: true, sha: "f".repeat(40) });
    expect(log).toEqual([`merge api#31 at ${sha(31)} with token-write`, `merge site#48 at ${sha(48)} with token-write`]);
  });

  it("refuses the feature, and each part alone, once a part was closed without merging", async () => {
    const closed = readyPulls({ "api#31": { state: "closed", closedAt: at(1) } });
    const { deps, log, writeTokens } = world({}, { details: closed }, [issueOf(T310())]);
    const refused = "backend #31 was closed without merging, so the feature cannot be merged here as a whole.";
    expect(bodyOf(await merge(deps, { pulls: [{ repo: WEB, number: 48, sha: sha(48) }] }))).toEqual(result({ untried: [WEB_48], refused }));
    expect(bodyOf(await mergeOne(deps, { repo: WEB, number: 48, sha: sha(48) }))).toEqual({ merged: false, reason: `ENG-310: ${refused}` });
    // The page says why, as Home's card does, and offers neither a merge nor changes.
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail).toMatchObject({ status: "blocked", doneEarly: false });
    expect(detail.stopped).toContain("Pull request #31 in api was closed without merging");
    expect(detail.can).toMatchObject({ merge: [], mergeWait: null, requestChanges: false });
    expect(log).toEqual([]);
    expect(writeTokens()).toEqual([]);
  });

  it("on Home and the page, follows the gate when one part merged, one was closed and one is open", async () => {
    // Linear marked it Done when the backend part merged. The mobile part was closed; the web part is open.
    const three = ticket("ENG-310", "Dashboard sections", planned3());
    const states = { 31: pullState(BACKEND, 31, "merged"), 12: pullState(MOBILE, 12, "closed"), 48: pullState(WEB, 48) };
    const pulls = readyPulls({ "api#31": { state: "merged", mergedAt: at(5), mergedBy: "octo-cat" } });
    pulls["app#12"] = detailOf(openPull(MOBILE, 12), { state: "closed", closedAt: at(3) });
    const { deps, log } = world(
      { board: [{ ...three, stateType: "completed" }], pulls: states },
      { details: pulls, open: { site: [openPull(WEB, 48)] } },
      [issueOf(three, [], { stateType: "completed", stateName: "Done" })],
    );
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    // Not "Ready to merge", and not merged either: the web part is still open.
    expect(home.tickets.find((row) => row.key === "ENG-310")).toMatchObject({ status: "blocked", repo: "web" });
    const gate = home.gates.find((each) => each.ticketKey === "ENG-310")!;
    const why = "Pull request #12 in app was closed without merging, so the feature cannot be merged here as a whole.";
    expect(gate).toMatchObject({ kind: "blocked" });
    expect(gate.detail.startsWith(why)).toBe(true);
    // The page gives the same reason, and no longer says the open part can still be merged here.
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail).toMatchObject({ status: "blocked", state: "Done", doneEarly: false });
    expect(detail.stopped?.startsWith(why)).toBe(true);
    expect(detail.can).toMatchObject({ merge: [], mergeWait: null, requestChanges: false });
    const refused = "mobile #12 was closed without merging, so the feature cannot be merged here as a whole.";
    expect(bodyOf(await merge(deps, { pulls: [{ repo: WEB, number: 48, sha: sha(48) }] }))).toEqual(result({ untried: [WEB_48], refused }));
    expect(log).toEqual([]);
  });

  it("stops a merge when this app wrote on the ticket, or a post was sent to it, since the gate was read", async () => {
    const own = { name: "Autopilot", avatarUrl: null, me: true };
    const lockTaken = (made: ReturnType<typeof world>) =>
      void made.bucket.writes.putJsonIf("config/posts/ENG-310.lock", { v: 1, owner: "a-send", until: new Date(NOW + 30_000).toISOString() }, { ifNoneMatch: "*" });
    const cases: [string, (made: ReturnType<typeof world>) => void][] = [
      // Changes asked for after the gate was read, before Autopilot's start note.
      [
        "Changes were asked for on the ticket since the merge was checked.",
        (made) =>
          made.desk.issues[0]!.comments.push({ id: "post-new", body: postComment("changes", "octo-cat", "Use the shared card."), createdAt: at(0), user: own }),
      ],
      [
        "A run on the ticket ended since the merge was checked.",
        (made) =>
          made.desk.issues[0]!.comments.push({
            id: "note-new-result",
            body: say.resultComment(claims("ffffffffffff", WEB, "ENG-310"), { status: "no_changes", summary: "Nothing to change." }),
            createdAt: at(0),
            user: own,
          }),
      ],
      // A post on its way: its comment is not there yet, but the lease on the ticket's posts moved.
      ["A post was sent to the ticket since the merge was checked.", lockTaken],
    ];
    for (const [reason, write] of cases) {
      const made = world({}, { details: readyPulls() }, [issueOf(T310())]);
      made.onWriteToken(() => write(made));
      expect(bodyOf(await merge(made.deps, both)), reason).toEqual(result({ failed: { ...BACK_31, reason }, untried: [WEB_48] }));
      expect(made.log, reason).toEqual([]);
      const one = world({}, { details: readyPulls() }, [issueOf(T310())]);
      one.onWriteToken(() => write(one));
      expect(bodyOf(await mergeOne(one.deps, { repo: BACKEND, number: 31, sha: sha(31) })), reason).toEqual({ merged: false, reason: `ENG-310: ${reason}` });
      expect(one.log, reason).toEqual([]);
    }
    // A post on its way when the merge begins: nothing is tried, and no token is made.
    const busy = world({}, { details: readyPulls() }, [issueOf(T310())]);
    lockTaken(busy);
    const refused = "A post to the ticket is on its way. Try again in a moment.";
    expect(bodyOf(await merge(busy.deps, both))).toEqual(result({ untried: [BACK_31, WEB_48], refused }));
    expect(bodyOf(await mergeOne(busy.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: false, reason: `ENG-310: ${refused}` });
    expect(busy.writeTokens()).toEqual([]);
  });

  it("reads Linear again just before each merge call, after its token is made", async () => {
    const cancel = (made: ReturnType<typeof world>, stateType: string) => () => {
      made.desk.issues[0]!.stateType = stateType;
    };
    // Cancelled, or marked a duplicate, as the first part's token is made: nothing merges.
    for (const stateType of ["canceled", "duplicate"]) {
      const first = world({}, { details: readyPulls() }, [issueOf(T310())]);
      first.onWriteToken(cancel(first, stateType));
      expect(bodyOf(await merge(first.deps, both)), stateType).toEqual(
        result({ failed: { ...BACK_31, reason: "The ticket is closed in Linear." }, untried: [WEB_48] }),
      );
      expect(first.log, stateType).toEqual([]);
    }
    // The same for one pull request merged by itself.
    const one = world({}, { details: readyPulls() }, [issueOf(T310())]);
    one.onWriteToken(cancel(one, "canceled"));
    expect(bodyOf(await mergeOne(one.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({
      merged: false,
      reason: "ENG-310: The ticket is closed in Linear.",
    });
    expect(one.log).toEqual([]);

    // Cancelled as the later part's token is made, after the ticket was read again: the first stays merged, the rest does not go.
    const later = world({}, { details: readyPulls() }, [issueOf(T310())]);
    later.hub.afterMerge = (merged) => {
      later.hub.details[merged] = merged31(later.hub.details[merged]!);
    };
    later.onWriteToken((repo) => {
      if (repo === "site") later.desk.issues[0]!.stateType = "canceled";
    });
    expect(bodyOf(await merge(later.deps, both))).toEqual(
      result({ merged: [BACK_31], failed: { ...WEB_48, reason: "The ticket is closed in Linear." } }),
    );
    // Each at the commit the page showed.
    expect(later.log).toEqual([`merge api#31 at ${sha(31)} with token-write`]);

    // A new run starts as the later part's token is made: it does not go either.
    const run = world({}, { details: readyPulls() }, [issueOf(T310())]);
    run.hub.afterMerge = (merged) => {
      run.hub.details[merged] = merged31(run.hub.details[merged]!);
    };
    run.onWriteToken((repo) => {
      if (repo !== "site") return;
      run.desk.issues[0]!.comments.push({
        ...note(say.startedComment({ repo: WEB, branch: "autopilot/eng-310-x", runId: "ffffffffffff", taskId: TASK_ID, part: { part: 2, of: 2 } }), 0),
        user: { name: "Autopilot", avatarUrl: null, me: true },
      });
    });
    expect(bodyOf(await merge(run.deps, both))).toEqual(
      result({ merged: [BACK_31], failed: { ...WEB_48, reason: "Autopilot started a new run on the ticket." } }),
    );
    expect(run.log).toEqual([`merge api#31 at ${sha(31)} with token-write`]);
  });

  it("refuses while a part the plan expects has no pull request to be found, but not one that changed nothing", async () => {
    const notes = planned310();
    const ended = (change: Parameters<typeof say.resultComment>[1]) => note(say.resultComment(claims(PART_TWO, WEB, "ENG-310"), change), 20);
    notes[notes.length - 1] = ended({ status: "pr_opened", summary: "The page reads it.", prUrl: "https://github.com/example-org/elsewhere/pull/5", prNumber: 5 });
    const lost = world({}, { details: readyPulls() }, [issueOf(ticket("ENG-310", "Dashboard sections", notes))]);
    const refused = "Part 2 of 2 (web) has no pull request Autopilot can find.";
    expect(bodyOf(await merge(lost.deps, backendOnly))).toEqual(result({ untried: [BACK_31], refused }));
    expect(bodyOf(await mergeOne(lost.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: false, reason: `ENG-310: ${refused}` });
    expect(lost.writeTokens()).toEqual([]);

    notes[notes.length - 1] = ended({ status: "no_changes", summary: "Nothing to change." });
    const empty = world({}, { details: readyPulls() }, [issueOf(ticket("ENG-310", "Dashboard sections", notes))]);
    expect(bodyOf(await merge(empty.deps, backendOnly))).toEqual(result({ merged: [BACK_31] }));
  });

  it("refuses a ticket with more comments than Linear gave: a part may be in those not read", async () => {
    const { deps, log } = world({}, { details: readyPulls() }, [issueOf(T310(), [], { moreComments: true })]);
    const refused = "The ticket has more comments than Autopilot reads, so it cannot be sure of every part: merge on GitHub.";
    expect(bodyOf(await merge(deps, both))).toEqual(result({ untried: [BACK_31, WEB_48], refused }));
    expect(bodyOf(await mergeOne(deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: false, reason: `ENG-310: ${refused}` });
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail.can).toMatchObject({ merge: [], mergeWait: refused });
    expect(log).toEqual([]);
  });

  it("judges every part as GitHub has it this moment, and refuses when it does not answer for one", async () => {
    const { deps, hub } = world({}, { details: readyPulls() }, [issueOf(T310())]);
    // The page read the feature a moment ago, and what GitHub said then is kept.
    expect((bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail).can.merge).toHaveLength(2);
    hub.details["api#31"] = { ...hub.details["api#31"]!, state: "closed", closedAt: at(0) };
    const refused = "backend #31 was closed without merging, so the feature cannot be merged here as a whole.";
    expect(bodyOf(await merge(deps, both))).toEqual(result({ untried: [BACK_31, WEB_48], refused }));

    const before = world({}, { details: readyPulls({ "api#31": merged31(readyPulls()["api#31"]!) }) }, [issueOf(T310())]);
    await http(asApp("GET", "/api/features/ENG-310"), before.deps);
    // GitHub stops answering for the backend: what it said of #31 before does not count.
    before.hub.down = ["api"];
    expect(bodyOf(await mergeOne(before.deps, { repo: WEB, number: 48, sha: sha(48) }))).toEqual({
      merged: false,
      reason: "ENG-310: GitHub could not be asked about every part just now.",
    });
    expect(before.writeTokens()).toEqual([]);
  });

  it("refuses a ticket cancelled in Linear, a duplicate included", async () => {
    for (const stateType of ["canceled", "duplicate"]) {
      const { deps, log } = world({}, { details: readyPulls() }, [issueOf(T310(), [], { stateType })]);
      const refused = "The ticket is closed in Linear.";
      expect(bodyOf(await merge(deps, both)), stateType).toEqual(result({ untried: [BACK_31, WEB_48], refused }));
      expect(bodyOf(await mergeOne(deps, { repo: BACKEND, number: 31, sha: sha(31) })), stateType).toEqual({
        merged: false,
        reason: `ENG-310: ${refused}`,
      });
      expect(log, stateType).toEqual([]);
    }
  });

  it("reads the ticket again after each merge, and stops once it no longer waits on a merge", async () => {
    const { deps, desk, hub, log } = world({}, { details: readyPulls() }, [issueOf(T310())]);
    // Someone cancels the ticket in Linear while the backend part merges.
    hub.afterMerge = () => {
      desk.issues[0]!.stateType = "canceled";
    };
    expect(bodyOf(await merge(deps, both))).toEqual(
      result({ merged: [BACK_31], failed: { ...WEB_48, reason: "The ticket is closed in Linear." } }),
    );
    expect(log).toEqual([`merge api#31 at ${sha(31)} with token-write`]);
    // Linear stops answering after the first merge: what merged is still said, and nothing more goes.
    const quiet = world({}, { details: readyPulls() }, [issueOf(T310())]);
    quiet.hub.afterMerge = () => {
      quiet.desk.down = true;
    };
    expect(bodyOf(await merge(quiet.deps, both))).toEqual(
      result({ merged: [BACK_31], failed: { ...WEB_48, reason: "Linear could not be asked about the ticket again." } }),
    );
    // A new run starts while the backend part merges: Done in Linear or not, nothing more goes.
    const busy = world({}, { details: readyPulls() }, [issueOf(T310())]);
    busy.hub.afterMerge = (merged) => {
      busy.hub.details[merged] = merged31(busy.hub.details[merged]!);
      busy.desk.issues[0]!.stateType = "completed";
      busy.desk.issues[0]!.comments.push({
        ...note(say.startedComment({ repo: WEB, branch: "autopilot/eng-310-x", runId: "ffffffffffff", taskId: TASK_ID, part: { part: 2, of: 2 } }), 0),
        user: { name: "Autopilot", avatarUrl: null, me: true },
      });
    };
    expect(bodyOf(await merge(busy.deps, both))).toEqual(
      result({ merged: [BACK_31], failed: { ...WEB_48, reason: "Autopilot is still working on this ticket." } }),
    );
  });

  it("merges the rest once Linear marks the ticket Done as its first pull request merges", async () => {
    // GitHub has the backend part merged, and Linear's Git automation marks the ticket Done.
    const doneOnMerge = (made: ReturnType<typeof world>) => (merged: string) => {
      made.hub.details[merged] = merged31(made.hub.details[merged]!);
      made.desk.issues[0]!.stateType = "completed";
      made.desk.issues[0]!.stateName = "Done";
    };
    const together = world({}, { details: readyPulls() }, [issueOf(T310())]);
    together.hub.afterMerge = doneOnMerge(together);
    expect(bodyOf(await merge(together.deps, both))).toEqual(result({ merged: [BACK_31, WEB_48] }));
    expect(together.log).toEqual([
      `merge api#31 at ${sha(31)} with token-write`,
      `merge site#48 at ${sha(48)} with token-write`,
    ]);

    // One at a time: the backend part merges alone, the ticket turns Done, and the web part follows.
    const apart = world({}, { details: readyPulls() }, [issueOf(T310())]);
    apart.hub.afterMerge = doneOnMerge(apart);
    expect(bodyOf(await mergeOne(apart.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: true, sha: "f".repeat(40) });
    expect(apart.desk.issues[0]!.stateType).toBe("completed");
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), apart.deps)) as FeatureDetail;
    // It still waits on the person, and takes changes: they reopen it first.
    expect(detail).toMatchObject({ status: "needs_you", state: "Done", doneEarly: true });
    expect(detail.can).toEqual({
      merge: [{ repo: WEB, number: 48, sha: sha(48) }],
      mergeWait: null,
      answer: false,
      requestChanges: true,
      retry: false,
      drop: false,
    });
    expect(bodyOf(await mergeOne(apart.deps, { repo: WEB, number: 48, sha: sha(48) }))).toEqual({ merged: true, sha: "f".repeat(40) });
    expect(apart.log).toEqual([
      `merge api#31 at ${sha(31)} with token-write`,
      `merge site#48 at ${sha(48)} with token-write`,
    ]);

    // Or the rest as a feature, from Feature detail.
    const backendIn = { "api#31": { state: "merged" as const, mergedAt: at(5), mergedBy: "octo-cat" } };
    const rest = world({}, { details: readyPulls(backendIn) }, [issueOf(T310(), [], { stateType: "completed", stateName: "Done" })]);
    expect(bodyOf(await merge(rest.deps, { pulls: [{ repo: WEB, number: 48, sha: sha(48) }] }))).toEqual(result({ merged: [WEB_48] }));

    // Cancelled is another matter: nothing more merges, and the page offers nothing.
    const dropped = world({}, { details: readyPulls(backendIn) }, [issueOf(T310(), [], { stateType: "canceled", stateName: "Canceled" })]);
    const refused = "The ticket is closed in Linear.";
    expect(bodyOf(await mergeOne(dropped.deps, { repo: WEB, number: 48, sha: sha(48) }))).toEqual({ merged: false, reason: `ENG-310: ${refused}` });
    expect(bodyOf(await merge(dropped.deps, { pulls: [{ repo: WEB, number: 48, sha: sha(48) }] }))).toEqual(result({ untried: [WEB_48], refused }));
    const page = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), dropped.deps)) as FeatureDetail;
    expect(page.doneEarly).toBe(false);
    expect(page.can.merge).toEqual([]);
    expect(dropped.writeTokens()).toEqual([]);
  });

  it("asks about the workflows of the repository each pull request is in, whatever the plan says", async () => {
    const notes = planned310();
    // Part 2 is the web part in the plan, but its pull request is in the mobile repository.
    notes[notes.length - 1] = note(
      say.resultComment(claims(PART_TWO, WEB, "ENG-310"), { status: "pr_opened", summary: "The page reads it.", prUrl: pullUrl(MOBILE, 77), prNumber: 77 }),
      20,
    );
    const details = { ...readyPulls(), "app#77": detailOf(openPull(MOBILE, 77, { checks: "none" })) };
    const { deps, writeTokens } = world(
      { files: { app: { ".github/workflows/ci.yml": "on: push\n" } } },
      { details },
      [issueOf(ticket("ENG-310", "Dashboard sections", notes))],
    );
    const pulls = [{ repo: BACKEND, number: 31, sha: sha(31) }, { repo: MOBILE, number: 77, sha: sha(77), noChecks: true }];
    expect(bodyOf(await merge(deps, { pulls }))).toEqual(
      result({ failed: { repo: MOBILE, number: 77, reason: "Its checks have not reported yet." }, untried: [BACK_31] }),
    );
    expect(writeTokens()).toEqual([]);
  });

  it("waits for every workflow run on the head commit, not only the checks GitHub has made so far", async () => {
    // lint passed; test, which needs lint, is not queued yet, so it has no check run: the run is not over.
    const ci = { files: { "api": { ".github/workflows/ci.yml": "on: [push]\n" } } };
    const suite = (change: Partial<SuiteSet>) => ({ [sha(31)]: { running: 0, failed: 0, complete: true, ...change } });
    const going = world(ci, { details: readyPulls(), suites: suite({ running: 1 }) }, [issueOf(T310())]);
    const running = "Checks are still running: a workflow on it has not finished.";
    expect(bodyOf(await merge(going.deps, both))).toEqual(result({ failed: { ...BACK_31, reason: running }, untried: [WEB_48] }));
    expect(bodyOf(await mergeOne(going.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: false, reason: running });
    expect(going.writeTokens()).toEqual([]);
    for (const [change, reason] of [
      [{ failed: 1 }, "A workflow on it did not pass."],
      [{ complete: false }, "GitHub has more checks on it than Autopilot reads: merge it on GitHub."],
    ] as const) {
      const other = world(ci, { details: readyPulls(), suites: suite(change) }, [issueOf(T310())]);
      expect(bodyOf(await mergeOne(other.deps, { repo: BACKEND, number: 31, sha: sha(31) })), reason).toEqual({ merged: false, reason });
    }
    // Once the run is over, the merge goes ahead.
    going.hub.suites = suite({});
    expect(bodyOf(await mergeOne(going.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: true, sha: "f".repeat(40) });
  });

  it("holds a merge for two minutes after the last commit: a workflow's run may not be made yet", async () => {
    // One workflow's run is over. GitHub has not made the other's yet: there is no suite to wait on, only time.
    const ci = { files: { "api": { ".github/workflows/ci.yml": "on: push\n", ".github/workflows/e2e.yml": "on: pull_request\n" } } };
    const { deps, later, writeTokens } = world(ci, { details: readyPulls(), committed: { [sha(31)]: at(1) } }, [issueOf(T310())]);
    const starting = "Its checks may still be starting: the last commit is under 2 minutes old.";
    expect(bodyOf(await mergeOne(deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: false, reason: starting });
    expect(bodyOf(await merge(deps, both))).toEqual(result({ failed: { ...BACK_31, reason: starting }, untried: [WEB_48] }));
    expect(writeTokens()).toEqual([]);
    later(60_000);
    expect(bodyOf(await mergeOne(deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: true, sha: "f".repeat(40) });
    // A commit GitHub gives no time for is not taken as old enough.
    const undated = world(ci, { details: readyPulls(), committed: { [sha(31)]: "" } }, [issueOf(T310())]);
    expect(bodyOf(await mergeOne(undated.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({
      merged: false,
      reason: "Autopilot could not tell when its last commit was made.",
    });
  });

  it("merges nothing while one part's check failed, and makes no token that could merge", async () => {
    const failed = readyPulls({ "site#48": { checks: "failed", checkList: checkList("failed") } });
    const { deps, log, writeTokens } = world({}, { details: failed }, [issueOf(T310())]);
    expect(bodyOf(await merge(deps, both))).toEqual(result({ failed: { ...WEB_48, reason: "A check failed: test." }, untried: [BACK_31] }));
    expect(log).toEqual([]);
    expect(writeTokens()).toEqual([]);
  });

  it("offers the merge past a check that failed, naming it, and merges past it only as the page said", async () => {
    const failed = readyPulls({ "site#48": { checks: "failed", checkList: checkList("failed") } });
    const { deps, log } = world({}, { details: failed }, [issueOf(T310())]);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
    expect(detail.can.merge).toEqual([
      { repo: BACKEND, number: 31, sha: sha(31) },
      { repo: WEB, number: 48, sha: sha(48), failedChecks: ["test"], failedCheckIds: ["run:7001"] },
    ]);
    expect(detail.can.mergeWait).toBeNull();
    // Sent without the check, nothing is merged (see above); nor with its name alone. Sent with its id, both are.
    const named = { pulls: [both.pulls[0], { ...both.pulls[1], failedChecks: ["test"] }] };
    expect(bodyOf(await merge(deps, named))).toEqual(result({ failed: { ...WEB_48, reason: "A check failed: test." }, untried: [BACK_31] }));
    expect(log).toEqual([]);
    const past = { pulls: [both.pulls[0], { ...both.pulls[1], failedChecks: ["test"], failedCheckIds: ["run:7001"] }] };
    expect(bodyOf(await merge(deps, past))).toEqual(result({ merged: [BACK_31, WEB_48] }));
    expect(log).toEqual([`merge api#31 at ${sha(31)} with token-write`, `merge site#48 at ${sha(48)} with token-write`]);
  });

  it("does not merge past a check that failed since the page showed it, nor while another still runs", async () => {
    const past = { pulls: [both.pulls[0], { ...both.pulls[1], failedChecks: ["test"], failedCheckIds: ["run:7001"] }] };
    const changed = "It changed since this page read it. Look again before merging.";
    const cases: [PullDetail["checkList"], string][] = [
      [
        [
          { id: "run:7001", name: "test", state: "failed", url: null },
          { id: "run:7002", name: "lint", state: "failed", url: null },
        ],
        changed,
      ],
      // Another workflow's job of the same name, failed once the two were run again on the same commit.
      [
        [
          { id: "run:7001", name: "test", state: "passed", url: null },
          { id: "run:8001", name: "test", state: "failed", url: null },
        ],
        changed,
      ],
      // A check GitHub gave no id for cannot be named, so it is never merged past.
      [[{ name: "test", state: "failed", url: null }], changed],
      [
        [
          { id: "run:7001", name: "test", state: "failed", url: null },
          { id: "run:7003", name: "build", state: "running", url: null },
        ],
        "Checks are still running: build.",
      ],
    ];
    for (const [list, reason] of cases) {
      const { deps, log, writeTokens } = world({}, { details: readyPulls({ "site#48": { checks: "failed", checkList: list } }) }, [issueOf(T310())]);
      expect(bodyOf(await merge(deps, past)), reason).toEqual(result({ failed: { ...WEB_48, reason }, untried: [BACK_31] }));
      expect(log, reason).toEqual([]);
      expect(writeTokens(), reason).toEqual([]);
    }
    // While one still runs, the page offers no merge, and says why.
    const running = readyPulls({
      "site#48": {
        checks: "failed",
        checkList: [
          { id: "run:7001", name: "test", state: "failed", url: null },
          { id: "run:7003", name: "build", state: "running", url: null },
        ],
      },
    });
    const page = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), world({}, { details: running }, [issueOf(T310())]).deps)) as FeatureDetail;
    expect(page.can).toMatchObject({ merge: [], mergeWait: "web #48: Checks are still running: build." });
  });

  it("goes past no more failed workflows than the failed checks it was told of", async () => {
    const ci = { files: { site: { ".github/workflows/ci.yml": "on: [push]\n" } } };
    const failed = readyPulls({ "site#48": { checks: "failed", checkList: checkList("failed") } });
    const suites = (count: number) => ({ [sha(48)]: { running: 0, failed: count, complete: true } });
    const past = { pulls: [both.pulls[0], { ...both.pulls[1], failedChecks: ["test"], failedCheckIds: ["run:7001"] }] };
    const one = world(ci, { details: failed, suites: suites(1) }, [issueOf(T310())]);
    expect(bodyOf(await merge(one.deps, past))).toEqual(result({ merged: [BACK_31, WEB_48] }));
    const two = world(ci, { details: failed, suites: suites(2) }, [issueOf(T310())]);
    expect(bodyOf(await merge(two.deps, past))).toEqual(result({ failed: { ...WEB_48, reason: "A workflow on it did not pass." }, untried: [BACK_31] }));
  });

  it("refuses a part a person opened, another bot's, a moved head, checks still going, or a draft", async () => {
    const cases: [Partial<PullDetail>, string][] = [
      [{ author: { login: "octo-cat", bot: false } }, "Autopilot did not open it: merge it on GitHub."],
      [{ author: { login: "dependabot", bot: true }, branch: "autopilot/eng-310-x" }, "Autopilot did not open it: merge it on GitHub."],
      [{ headSha: sha(310) }, "It changed since this page read it. Look again before merging."],
      [{ checks: "running", checkList: checkList("running") }, "Checks are still running: build."],
      [{ checksComplete: false }, "GitHub has more checks on it than Autopilot reads: merge it on GitHub."],
      [{ draft: true }, "It is a draft."],
    ];
    for (const [change, reason] of cases) {
      const { deps, log, writeTokens } = world({}, { details: readyPulls({ "api#31": change }) }, [issueOf(T310())]);
      expect(bodyOf(await merge(deps, both)), reason).toEqual(result({ failed: { ...BACK_31, reason }, untried: [WEB_48] }));
      expect(log, reason).toEqual([]);
      expect(writeTokens(), reason).toEqual([]);
    }
  });

  it("asks GitHub again before it merges: what the page was shown is not enough", async () => {
    const { deps, hub, log } = world({}, { details: readyPulls() }, [issueOf(T310())]);
    expect((bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail).can.merge).toHaveLength(2);
    // A check fails after the page read the feature, and GitHub's answer from then is still kept.
    hub.details["site#48"] = { ...hub.details["site#48"]!, checks: "failed", checkList: checkList("failed") };
    expect(bodyOf(await merge(deps, both))).toEqual(result({ failed: { ...WEB_48, reason: "A check failed: test." }, untried: [BACK_31] }));
    expect(log).toEqual([]);
  });

  it("merges a part without checks only as the page said, and only where no workflow runs on its changes", async () => {
    const none = readyPulls({ "api#31": { checks: "none", checkList: [] } });
    const quiet = world({}, { details: none }, [issueOf(T310())]);
    // The page is told which part has none, to say so before the merge.
    const offered = (bodyOf(await http(asApp("GET", "/api/features/ENG-310"), quiet.deps)) as FeatureDetail).can.merge;
    expect(offered).toEqual([
      { repo: BACKEND, number: 31, sha: sha(31), noChecks: true },
      { repo: WEB, number: 48, sha: sha(48) },
    ]);
    const unsaid = "No checks ran on it, and the merge did not say it was meant without them.";
    expect(bodyOf(await merge(quiet.deps, both))).toEqual(result({ failed: { ...BACK_31, reason: unsaid }, untried: [WEB_48] }));
    expect(quiet.writeTokens()).toEqual([]);
    expect(bodyOf(await merge(quiet.deps, { pulls: offered }))).toEqual(result({ merged: [BACK_31, WEB_48] }));
    // A workflow that runs on pushes or pull requests, in any form: its checks are still to come.
    for (const on of ["on: push\n", "on: [workflow_dispatch, push]\n", "on:\n  push:\n    branches: [main]\n", "on: pull_request\n"]) {
      const checked = world({ files: { "api": { ".github/workflows/ci.yml": on } } }, { details: none }, [issueOf(T310())]);
      expect(bodyOf(await merge(checked.deps, { pulls: offered })), on).toEqual(
        result({ failed: { ...BACK_31, reason: "Its checks have not reported yet." }, untried: [WEB_48] }),
      );
      const page = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), checked.deps)) as FeatureDetail;
      expect(page.can, on).toMatchObject({ merge: [], mergeWait: "backend #31: Its checks have not reported yet." });
      expect(checked.writeTokens(), on).toEqual([]);
    }
  });

  it("stops at the first part GitHub does not merge, and says what merged and what was not tried", async () => {
    const moved = world(
      {},
      { details: readyPulls(), outcomes: { "api#31": { merged: false, why: "moved", message: "Head branch was modified" } } },
      [issueOf(T310())],
    );
    expect(bodyOf(await merge(moved.deps, both))).toEqual(
      result({ failed: { ...BACK_31, reason: "It changed since this page read it. Look again before merging." }, untried: [WEB_48] }),
    );
    expect(moved.log).toHaveLength(1);
    // A rule of the repository stops it, not a conflict: that is said as GitHub said it. (A conflict
    // is fixed first: see "a pull request's merge conflicts".)
    const ruled = world(
      {},
      {
        details: readyPulls(),
        outcomes: { "site#48": { merged: false, why: "not_mergeable", message: "At least 1 approving review is required" } },
      },
      [issueOf(T310())],
    );
    expect(bodyOf(await merge(ruled.deps, both))).toEqual(
      result({ merged: [BACK_31], failed: { ...WEB_48, reason: "GitHub cannot merge it: At least 1 approving review is required" } }),
    );
  });
});

describe("whether a repository's workflows run on its changes", () => {
  it("counts push, pull_request and pull_request_target, as a word, a list or a map", () => {
    for (const text of ["on: push", "on: [workflow_dispatch, push]", "on:\n  push:\n    branches: [main]", "on: pull_request", "on:\n  pull_request_target:"]) {
      expect(runsOnChanges(text), text).toBe(true);
    }
    for (const text of ["on: workflow_dispatch", "on:\n  schedule:\n    - cron: '0 0 * * *'", "name: push", "on: [push", ""]) {
      expect(runsOnChanges(text), text).toBe(false);
    }
  });

  it("is not known while a workflow was not read, or the list of files was cut short", () => {
    const ci = ".github/workflows/ci.yml";
    const nightly = ".github/workflows/nightly.yml";
    expect(judgeTriggers([], [])).toBe(false);
    expect(judgeTriggers([nightly], [{ path: nightly, text: "on: schedule" }])).toBe(false);
    expect(judgeTriggers([ci, nightly], [{ path: ci, text: "on: push" }, { path: nightly, text: null }])).toBe(true);
    expect(judgeTriggers([nightly], [{ path: nightly, text: null }])).toBeNull();
    expect(judgeTriggers([ci, nightly], [{ path: nightly, text: "on: schedule" }])).toBeNull();
    expect(judgeTriggers([nightly], [{ path: nightly, text: "on: schedule" }], true)).toBeNull();
  });
});

describe("answering Claude's questions", () => {
  const answer = (deps: Parameters<typeof http>[1], text: unknown, key = "ENG-320", post: unknown = "post-0001") =>
    http(asApp("POST", `/api/features/${key}/answer`, { text, key: post }), deps);

  it("puts the answer in the description, says so in the thread, and starts the ticket again", async () => {
    const { deps, log, descriptions, posted } = world({}, {}, [issueOf(T320())]);
    const response = await answer(deps, "  All of them.\nYes, those too.  ");
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ ok: true, restarted: true });
    expect(log).toEqual(["describe", "comment", "unlabel label-autopilot", "label autopilot"]);
    expect(descriptions[0]).toBe(
      [
        "Load the sections from the API.",
        "",
        "## Answers to Claude's questions",
        "",
        `From octo-cat, in Autopilot, ${new Date(NOW).toISOString().slice(0, 10)}. Claude asked:`,
        "",
        "- Which columns?",
        "- Cancelled orders too?",
        "",
        "Answer:",
        "",
        "All of them.\nYes, those too.",
      ].join("\n"),
    );
    expect(posted()).toEqual(["**Answer** by octo-cat from the web app:\n\nAll of them.\nYes, those too."]);
  });

  it("sent again after the label was not put back, writes nothing twice and puts it back", async () => {
    const { deps, log, desk, descriptions, posted } = world({}, {}, [issueOf(T320())]);
    desk.labelFailures = 2;
    const failed = await answer(deps, "All of them.");
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "Linear" });
    expect(log).toEqual(["describe", "comment", "unlabel label-autopilot", "label autopilot", "label autopilot"]);
    const again = await answer(deps, "All of them.");
    expect(again.statusCode).toBe(200);
    // The answer and its comment are there already, and the label is off: it only goes back on.
    expect(log.slice(5)).toEqual(["label autopilot"]);
    expect(descriptions).toHaveLength(1);
    expect(posted()).toHaveLength(1);
  });

  it("leaves the label alone, and says so, when the comment is not written", async () => {
    const { deps, log, desk, descriptions, posted } = world({}, {}, [issueOf(T320())]);
    desk.commentDown = true;
    const failed = await answer(deps, "All of them.");
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "Linear" });
    expect(log).toEqual(["describe"]);
    desk.commentDown = false;
    expect((await answer(deps, "All of them.")).statusCode).toBe(200);
    expect(log).toEqual(["describe", "comment", "unlabel label-autopilot", "label autopilot"]);
    expect(descriptions).toHaveLength(1);
    expect(posted()).toHaveLength(1);
  });

  it("writes a new answer to new questions, even in the same words", async () => {
    const LATER_RUN = "ffffffffffff";
    const twice = ticket("ENG-320", "[BE] Export orders", [
      ...asking320(),
      note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-320-x", runId: LATER_RUN, taskId: TASK_ID }), 20),
      note(
        say.resultComment(claims(LATER_RUN, BACKEND, "ENG-320"), {
          status: "blocked",
          summary: "Claude Code needs answers before it can choose the file's format.",
          details: ["CSV or Excel?"],
        }),
        15,
      ),
    ]);
    const before = [
      "Load the sections from the API.",
      "",
      "## Answers to Claude's questions",
      "",
      "From octo-cat, in Autopilot, 2027-01-14. Claude asked:",
      "",
      "- Which columns?",
      "- Cancelled orders too?",
      "",
      "Answer:",
      "",
      "Yes.",
    ].join("\n");
    const { deps, descriptions } = world({}, {}, [issueOf(twice, [], { description: before })]);
    expect(bodyOf(await answer(deps, "Yes."))).toEqual({ ok: true, restarted: true });
    expect(descriptions).toHaveLength(1);
    expect(descriptions[0]?.startsWith(before)).toBe(true);
    expect(descriptions[0]).toContain("Claude asked:\n\n- CSV or Excel?\n\nAnswer:\n\nYes.");
  });

  it("refuses when no question waits, when paused, without the post's key, and words that are empty or too long", async () => {
    const { deps, log, config } = world({}, {}, [issueOf(T320()), issueOf(T310())]);
    const none = await answer(deps, "Yes.", "ENG-310");
    expect(none.statusCode).toBe(409);
    expect(bodyOf(none)).toEqual({ error: "no questions are waiting" });
    for (const text of ["   ", "x".repeat(4001), 42]) {
      const response = await answer(deps, text);
      expect(response.statusCode).toBe(400);
      expect(bodyOf(response)).toEqual({ error: "say it in 1 to 4000 characters" });
    }
    for (const body of [{ text: "Yes." }, ...["short", "x".repeat(65), "no spaces allowed", 12345678].map((key) => ({ text: "Yes.", key }))]) {
      const response = await http(asApp("POST", "/api/features/ENG-320/answer", body), deps);
      expect(response.statusCode).toBe(400);
      expect(bodyOf(response)).toEqual({ error: "send the post's key" });
    }
    config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    const paused = await answer(deps, "Yes.");
    expect(paused.statusCode).toBe(409);
    expect(bodyOf(paused)).toEqual({ error: "Autopilot is paused" });
    expect(log).toEqual([]);
  });
});

describe("a ticket that stopped", () => {
  const STOP_RUN = "cccccccccccc";
  /** ENG-330: a backend run that ended without pushing anything, and said why. */
  const stopped330 = (result: Parameters<typeof say.resultComment>[1]) =>
    ticket("ENG-330", "[BE] Check the Mac app", [
      note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-330-x", runId: STOP_RUN, taskId: TASK_ID }), 30),
      note(say.resultComment(claims(STOP_RUN, BACKEND, "ENG-330"), result), 25),
    ]);
  const T330 = () =>
    stopped330({
      status: "blocked",
      summary: "Claude Code could not do this ticket.\n\nI made no changes. It is a test on a Mac, at https://example.com/mac, for @someone.",
    });
  const retry = (deps: Parameters<typeof http>[1], text: unknown, key = "ENG-330", post: unknown = "post-0001") =>
    http(asApp("POST", `/api/features/${key}/retry`, { text, key: post }), deps);
  const drop = (deps: Parameters<typeof http>[1], key = "ENG-330") => http(asApp("POST", `/api/features/${key}/drop`, {}), deps);

  it("says why in the run's own words, and may be tried again or taken off Autopilot from the page", async () => {
    const { deps } = world({}, {}, [issueOf(T330())]);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-330"), deps)) as FeatureDetail;
    expect(detail.stopped).toBe("The run ended without pushing anything. It needs your input.");
    // As the worker wrote it: the breaks that keep Linear from linking are gone again.
    expect(detail.account).toBe(
      "Claude Code could not do this ticket.\n\nI made no changes. It is a test on a Mac, at https://example.com/mac, for @someone.",
    );
    expect(detail.can).toMatchObject({ answer: false, retry: true, drop: true });
  });

  /** The question ENG-330's run asked, left for later when nobody answered in time. */
  const left = (over: Partial<PendingAsk> = {}): PendingAsk =>
    ({
      v: 1,
      askId: "a0123456789ab",
      kind: "questions",
      questions: [{ question: "Mac or iPad?", header: "Device", options: [{ label: "Mac" }, { label: "iPad" }] }],
      runId: STOP_RUN,
      askedAt: "2026-03-02T09:00:00.000Z",
      waitUntil: "2026-03-02T11:00:00.000Z",
      parkedAt: "2026-03-02T11:00:00.000Z",
      ticket: "ENG-330",
      repo: "example-org/backend",
      ...over,
    }) as PendingAsk;
  /** The bucket's session records, holding `pending` as the run's pending.json: reads only. */
  const withSession = (deps: Parameters<typeof http>[1], pending: unknown, fail = false) => {
    const read: string[] = [];
    const objects: SessionObjects = {
      getJson: async (key) => {
        read.push(checkedKey(key));
        if (fail) throw new Error("S3 is down");
        return key === `transcripts/sessions/${STOP_RUN}/pending.json` ? pending : null;
      },
      getJsonTagged: async () => {
        throw new Error("the page writes nothing");
      },
      putJsonIf: async () => {
        throw new Error("the page writes nothing");
      },
    };
    deps.ui.runs = { ...deps.ui.runs, sessions: objects };
    return read;
  };

  it("gives the question the last run's session left for later, for the page to take the answer", async () => {
    const { deps } = world({}, {}, [issueOf(T330())]);
    const read = withSession(deps, left());
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-330"), deps)) as FeatureDetail;
    expect(detail.pending).toEqual(left());
    expect(read).toEqual([`transcripts/sessions/${STOP_RUN}/pending.json`]);
  });

  it("gives the repository check's question, with the repositories as choices, for the page's ask card", async () => {
    const CHECK_RUN = "cccccccccccc";
    const plan = { v: 1 as const, kind: "plan" as const, runId: CHECK_RUN, issueId: "issue-ENG-330", issueKey: "ENG-330", exp: NOW / 1000 + 600 };
    const unsure = ticket("ENG-330", "Show the plan name on the settings page", [
      note(say.planStartedComment({ runId: CHECK_RUN, taskId: TASK_ID, repos: [BACKEND, MOBILE, WEB] }), 30),
      note(
        say.resultComment(
          plan,
          { status: "blocked", summary: CHECK_ASKS, details: [REPO_QUESTION], candidates: [{ repo: "web", why: "w" }, { repo: "mobile", why: "m" }] },
          [],
          say.pickRepoLine,
        ),
        25,
      ),
    ]);
    const asked = repoAskOf({ runId: CHECK_RUN, ticket: "ENG-330", candidates: [{ repo: "web", why: "w" }, { repo: "mobile", why: "m" }], nowMs: NOW - 25 * 60_000 })!;
    const { deps } = world({}, {}, [issueOf(unsure)]);
    withSession(deps, asked);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-330"), deps)) as FeatureDetail;
    expect(detail.pending).toEqual(asked);
    expect(detail.runs[0]).toMatchObject({ runId: CHECK_RUN, kind: "plan" });
    expect(detail.questions).toEqual([REPO_QUESTION]);
    expect(detail.thread.at(-1)).toMatchObject({ kind: "question", items: [REPO_QUESTION] });
  });

  it("gives the question with its kept answer when the answer's run did not start, for the page to start it", async () => {
    const record = { v: 1, askId: "a0123456789ab", answer: { kind: "questions", answers: [{ picked: ["Mac"] }] }, by: "octo-cat", at: "2026-03-02T12:00:00.000Z" };
    const { deps } = world({}, {}, [issueOf(T330())]);
    withSession(deps, { v: 1, answered: "a0123456789ab", record, nonce: "0011223344556677", parked: left() });
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-330"), deps)) as FeatureDetail;
    expect(detail.pending).toEqual({ ...left(), kept: record });

    // Its start was accepted: the next run is on its way, and nothing is offered.
    const accepted = world({}, {}, [issueOf(T330())]);
    withSession(accepted.deps, { v: 1, answered: "a0123456789ab", record, nonce: "0011223344556677", parked: left(), started: "2026-03-02T12:00:01.000Z" });
    expect((bodyOf(await http(asApp("GET", "/api/features/ENG-330"), accepted.deps)) as FeatureDetail).pending).toBeNull();

    // Another ticket's, or kept for an ask the run did not leave for later: none.
    for (const parked of [left({ ticket: "ENG-999" }), { ...left(), parkedAt: undefined }]) {
      const other = world({}, {}, [issueOf(T330())]);
      withSession(other.deps, { v: 1, answered: "a0123456789ab", record, nonce: "0011223344556677", parked });
      expect((bodyOf(await http(asApp("GET", "/api/features/ENG-330"), other.deps)) as FeatureDetail).pending).toBeNull();
    }
  });

  it("gives none once the session ended without leaving it for later, nor another ticket's, nor one it cannot read", async () => {
    const { parkedAt: _parked, ...waited } = left();
    for (const [pending, fail] of [
      [waited, false],
      [left({ ticket: "ENG-999" }), false],
      [{ v: 1, answered: "a0123456789ab" }, false],
      [left(), true],
    ] as const) {
      const { deps } = world({}, {}, [issueOf(T330())]);
      withSession(deps, pending, fail);
      const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-330"), deps)) as FeatureDetail;
      expect(detail.pending).toBeNull();
      expect(detail.stopped).toBe("The run ended without pushing anything. It needs your input.");
    }
  });

  it("leaves the last output out of a failed run's account", async () => {
    const failed = stopped330({ status: "failed", summary: "The clone failed.", logTail: "fatal: repository not found" });
    const { deps } = world({}, {}, [issueOf(failed)]);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-330"), deps)) as FeatureDetail;
    expect(detail.stopped).toBe("The run could not finish.");
    expect(detail.account).toBe("The clone failed.");
    expect(detail.can).toMatchObject({ retry: true, drop: true });
  });

  it("offers nothing of the kind to a ticket that waits on a merge, or one taken off Autopilot", async () => {
    const merging = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), world({}, { details: readyPulls() }, [issueOf(T310())]).deps)) as FeatureDetail;
    expect(merging).toMatchObject({ stopped: null, account: null, can: { retry: false, drop: false } });
    const off = issueOf(T330(), [], { labels: [{ id: "label-bug", name: "Bug" }] });
    const dropped = bodyOf(await http(asApp("GET", "/api/features/ENG-330"), world({}, {}, [off]).deps)) as FeatureDetail;
    expect(dropped.can).toMatchObject({ retry: false, drop: false });
  });

  it("tries again with nothing said: a comment, and the label off and back on", async () => {
    const { deps, log, descriptions, posted } = world({}, {}, [issueOf(T330())]);
    const response = await retry(deps, "   ");
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ ok: true, restarted: true });
    expect(log).toEqual(["comment", "unlabel label-autopilot", "label autopilot"]);
    expect(descriptions).toEqual([]);
    expect(posted()).toEqual(["**Try again** by octo-cat from the web app."]);
  });

  it("tries again with words for Claude: they go into the description, where the run reads them", async () => {
    const { deps, log, descriptions, posted } = world({}, {}, [issueOf(T330())]);
    const response = await retry(deps, "Skip the Mac part. Check the iPad build only.");
    expect(response.statusCode).toBe(200);
    expect(log).toEqual(["describe", "comment", "unlabel label-autopilot", "label autopilot"]);
    expect(descriptions[0]).toBe(
      [
        "Load the sections from the API.",
        "",
        "## Before trying again",
        "",
        `From octo-cat, in Autopilot, ${new Date(NOW).toISOString().slice(0, 10)}:`,
        "",
        "Skip the Mac part. Check the iPad build only.",
      ].join("\n"),
    );
    expect(posted()).toEqual(["**Try again** by octo-cat from the web app:\n\nSkip the Mac part. Check the iPad build only."]);
    // Sent again with the same key, nothing is written twice.
    expect((await retry(deps, "Skip the Mac part. Check the iPad build only.")).statusCode).toBe(200);
    expect(descriptions).toHaveLength(1);
    expect(posted()).toHaveLength(1);
  });

  it("adds its words to the description as Linear has it just before the write, and writes nothing it cannot read", async () => {
    const { deps, desk, log, descriptions } = world({}, {}, [issueOf(T330())]);
    // A teammate edits the description while GitHub and the rest are read.
    desk.afterRead = (issue) => {
      issue.description = "Load the sections from the API.\n\nAlso the iPad layout.";
      desk.afterRead = undefined;
    };
    expect((await retry(deps, "Skip the Mac part.")).statusCode).toBe(200);
    expect(descriptions[0]).toBe(
      [
        "Load the sections from the API.",
        "",
        "Also the iPad layout.",
        "",
        "## Before trying again",
        "",
        `From octo-cat, in Autopilot, ${new Date(NOW).toISOString().slice(0, 10)}:`,
        "",
        "Skip the Mac part.",
      ].join("\n"),
    );
    // A description that cannot be read again is not written over: nothing else happens either.
    const down = world({}, {}, [issueOf(T330())]);
    down.desk.descriptionDown = true;
    const response = await retry(down.deps, "Skip the Mac part.");
    expect(response.statusCode).toBe(502);
    expect(down.log).toEqual([]);
    expect(log).toEqual(["describe", "comment", "unlabel label-autopilot", "label autopilot"]);
  });

  it("does not add its words twice when its write got there and its record did not", async () => {
    const { deps, bucket, log, descriptions } = world({}, {}, [issueOf(T330())]);
    let failures = 1;
    bucket.hooks.beforePut = (key, value) => {
      if (key.includes("/retry-") && (value as { described?: string }).described && failures-- > 0) throw new Error("S3 is down");
    };
    expect((await retry(deps, "Skip the Mac part.")).statusCode).toBe(502);
    expect(log).toEqual(["describe"]);
    // Sent again with the same key: the section is there already, and is not written again.
    expect((await retry(deps, "Skip the Mac part.")).statusCode).toBe(200);
    expect(log).toEqual(["describe", "comment", "unlabel label-autopilot", "label autopilot"]);
    expect(descriptions).toHaveLength(1);
  });

  it("reads back a try again as the thread's", () => {
    expect(readPost(postComment("retry", "octo-cat", ""))).toEqual({ kind: "retry", login: "octo-cat", text: "" });
    expect(readPost(postComment("retry", "octo-cat", "Use staging."))).toEqual({ kind: "retry", login: "octo-cat", text: "Use staging." });
  });

  it("does not try again while questions wait, nor a ticket that has not stopped", async () => {
    const asking = world({}, {}, [issueOf(T320())]);
    const refused = await retry(asking.deps, "", "ENG-320");
    expect(refused.statusCode).toBe(409);
    expect(bodyOf(refused)).toEqual({ error: "questions are waiting for an answer" });
    const merging = world({}, { details: readyPulls() }, [issueOf(T310())]);
    const notStopped = await retry(merging.deps, "", "ENG-310");
    expect(notStopped.statusCode).toBe(409);
    expect(bodyOf(notStopped)).toEqual({ error: "the ticket has not stopped" });
    expect([...asking.log, ...merging.log]).toEqual([]);
  });

  it("takes a ticket that stopped off Autopilot: only its label comes off", async () => {
    const { deps, log, descriptions, posted } = world({}, {}, [issueOf(T330())]);
    deps.webMemory.home = { at: NOW, data: {} as HomeScreen };
    const response = await drop(deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ ok: true });
    expect(log).toEqual(["unlabel label-autopilot"]);
    expect(descriptions).toEqual([]);
    expect(posted()).toEqual([]);
    expect(deps.webMemory.home).toBeUndefined();
    // Sent again, the label is gone already.
    expect((await drop(deps)).statusCode).toBe(200);
    expect(log).toEqual(["unlabel label-autopilot"]);
  });

  it("stops a run that a start under way launched while the ticket was taken off", async () => {
    const { deps, log, comments } = world({}, {}, [issueOf(T330())]);
    // ECS shows no task when the drop first looks, and the start's task once the label is off.
    const late: TaskSummary = { taskId: TASK_ID, runId: "dddddddddddd", lastStatus: "PROVISIONING", startedBy: "autopilot/eng-330" };
    const other: TaskSummary = { taskId: `${TASK_ID.slice(0, -1)}9`, runId: "eeeeeeeeeeee", lastStatus: "RUNNING", startedBy: "autopilot/eng-616" };
    deps.launcher.recentTasks = async () => (log.includes("unlabel label-autopilot") ? [late, other] : []);
    const stops: string[] = [];
    deps.ui.runs = {
      logs: null,
      sessions: null,
      tasks: {
        describe: async () => null,
        stopRun: async (taskId, runId, reason) => {
          stops.push(`${taskId} ${runId} ${reason}`);
          return { kind: "stopped", task: {} as never };
        },
      },
    };
    const response = await drop(deps);
    expect(bodyOf(response)).toEqual({ ok: true });
    expect(log).toEqual(["unlabel label-autopilot"]);
    // Only this ticket's task, as Stop stops it, and the ticket is told as Stop tells it.
    expect(stops).toEqual([`${TASK_ID} dddddddddddd Taken off Autopilot from the web app by octo-cat`]);
    expect(comments).toEqual([expect.stringContaining("stopped run dddddddddddd from the web app")]);
  });

  it("does not take off a ticket that waits on a merge", async () => {
    const { deps, log } = world({}, { details: readyPulls() }, [issueOf(T310())]);
    const response = await drop(deps, "ENG-310");
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "the ticket has not stopped" });
    expect(log).toEqual([]);
  });
});

describe("asking for changes", () => {
  const ask = (deps: Parameters<typeof http>[1], text: string, key = "ENG-310", post = "post-0001") =>
    http(asApp("POST", `/api/features/${key}/request-changes`, { text, key: post }), deps);

  it("posts the person's words as they wrote them, then puts the label back on", async () => {
    const { deps, log, descriptions, posted } = world({}, { details: fullPulls() }, [issueOf(T310())]);
    const words = "Use the shared card.\n\n- Keep the old route for now.";
    const response = await ask(deps, words);
    expect(response.statusCode).toBe(200);
    // The comment comes first: a run that carries on reads people's comments, and not
    // Autopilot's own notes, so it must not begin like one.
    expect(log).toEqual(["comment", "unlabel label-autopilot", "label autopilot"]);
    expect(posted()).toEqual([`**Changes requested** by octo-cat from the web app:\n\n${words}`]);
    expect(posted()[0]?.startsWith("**Autopilot**")).toBe(false);
    expect(descriptions).toEqual([]);
  });

  it("writes one comment for one post, however often it is sent", async () => {
    const { deps, log, posted } = world({}, { details: fullPulls() }, [issueOf(T310())]);
    expect((await ask(deps, "Use the shared card.")).statusCode).toBe(200);
    expect((await ask(deps, "Use the shared card.")).statusCode).toBe(200);
    expect(posted()).toHaveLength(1);
    // Nor is the label moved again: that would start Autopilot twice.
    expect(log).toEqual(["comment", "unlabel label-autopilot", "label autopilot"]);
    // Another post is another comment, even in the same words.
    expect((await ask(deps, "Use the shared card.", "ENG-310", "post-0002")).statusCode).toBe(200);
    expect(posted()).toHaveLength(2);
  });

  it("changes nothing on the ticket when the comment cannot be posted", async () => {
    const { deps, log, desk } = world({}, { details: fullPulls() }, [issueOf(T310())]);
    desk.commentDown = true;
    const response = await ask(deps, "Use the shared card.");
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "Linear" });
    expect(log).toEqual([]);
  });

  /** ENG-310 as Linear's merge automation leaves it: the backend part merged, the ticket Done, the web part open. */
  const backendIn = { "api#31": { state: "merged" as const, mergedAt: at(5), mergedBy: "octo-cat" } };
  const doneEarly = () => world({}, { details: readyPulls(backendIn) }, [issueOf(T310(), [], { stateType: "completed", stateName: "Done" })]);

  it("reopens a ticket Linear marked Done while a part is open, then posts, then puts the label back", async () => {
    const { deps, log, desk, posted } = doneEarly();
    const response = await ask(deps, "Use the shared card.");
    expect(response.statusCode).toBe(200);
    expect(log).toEqual(["reopen", "comment", "unlabel label-autopilot", "label autopilot"]);
    expect(desk.issues[0]).toMatchObject({ stateType: "started", stateName: "In Progress" });
    expect(posted()).toEqual(["**Changes requested** by octo-cat from the web app:\n\nUse the shared card."]);
  });

  it("posts nothing and leaves the label alone when the ticket cannot be reopened", async () => {
    const { deps, log, desk, posted } = doneEarly();
    desk.reopenDown = true;
    const response = await ask(deps, "Use the shared card.");
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "Linear" });
    expect(log).toEqual([]);
    expect(posted()).toEqual([]);
    expect(desk.issues[0]).toMatchObject({ stateType: "completed", labels: issueOf(T310()).labels });
  });

  it("sent again, does only what was not done: no second move, comment or label", async () => {
    const { deps, log, desk, posted } = doneEarly();
    // Reopened, but the comment could not be posted.
    desk.commentDown = true;
    expect((await ask(deps, "Use the shared card.")).statusCode).toBe(502);
    expect(log).toEqual(["reopen"]);
    // Sent again: the ticket is open now, and is not moved twice.
    desk.commentDown = false;
    expect((await ask(deps, "Use the shared card.")).statusCode).toBe(200);
    const all = ["reopen", "comment", "unlabel label-autopilot", "label autopilot"];
    expect(log).toEqual(all);
    // Sent once more after all of it went through: nothing is written, and Autopilot is not started twice.
    expect((await ask(deps, "Use the shared card.")).statusCode).toBe(200);
    expect(log).toEqual(all);
    expect(posted()).toHaveLength(1);
  });

  it("refuses a cancelled or duplicate ticket, one Done with nothing left open, and an answer to a Done one", async () => {
    for (const stateType of ["canceled", "duplicate"]) {
      const { deps, log } = world({}, { details: readyPulls(backendIn) }, [issueOf(T310(), [], { stateType })]);
      const response = await ask(deps, "Use the shared card.");
      expect(response.statusCode, stateType).toBe(409);
      expect(bodyOf(response), stateType).toEqual({ error: "the ticket is closed" });
      expect(log, stateType).toEqual([]);
    }
    const allIn = readyPulls({ ...backendIn, "site#48": { state: "merged", mergedAt: at(1), mergedBy: "octo-cat" } });
    const over = world({}, { details: allIn }, [issueOf(T310(), [], { stateType: "completed", stateName: "Done" })]);
    const response = await ask(over.deps, "Use the shared card.");
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "the ticket is closed" });
    const page = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), over.deps)) as FeatureDetail;
    expect(page.can.requestChanges).toBe(false);
    expect(over.log).toEqual([]);

    const done = doneEarly();
    const answered = await http(asApp("POST", "/api/features/ENG-310/answer", { text: "Yes.", key: "post-0001" }), done.deps);
    expect(answered.statusCode).toBe(409);
    expect(bodyOf(answered)).toEqual({ error: "the ticket is closed" });
    expect(done.log).toEqual([]);
  });

  it("refuses without an open pull request, and while Autopilot works on the ticket", async () => {
    const { deps, log } = world({ recentTasks: running(SOLO_RUN) }, {}, [issueOf(T320()), issueOf(T616())]);
    const stopped = await ask(deps, "Use the shared card.", "ENG-320");
    expect(stopped.statusCode).toBe(409);
    expect(bodyOf(stopped)).toEqual({ error: "the feature has no open pull request" });
    const working = await ask(deps, "Use the shared card.", "ENG-616");
    expect(working.statusCode).toBe(409);
    expect(bodyOf(working)).toEqual({ error: "Autopilot is working on this ticket" });
    expect(log).toEqual([]);
  });
});

describe("asking for changes with the code review's findings", () => {
  const ask = (deps: Parameters<typeof http>[1], body: Record<string, unknown>, key = "ENG-310") =>
    http(asApp("POST", `/api/features/${key}/request-changes`, { key: "post-0001", text: "", ...body }), deps);

  const settled = (id: string, severity: SettledFinding["severity"], change: Partial<SettledFinding> = {}): SettledFinding => ({
    id,
    round: 1,
    severity,
    dimension: "bugs",
    title: `The ${id} finding`,
    place: `src/${id.toLowerCase()}.ts:1`,
    why: `Why ${id} matters.`,
    fix: `How to fix ${id}.`,
    outcome: "left",
    ...change,
  });

  /** A run's code review of an open pull request, kept as the worker keeps it. */
  const keep = (bucket: ReturnType<typeof world>["bucket"], repo: string, pull: number, findings: SettledFinding[], change: Partial<KeptPullReview> = {}) => {
    const [owner, name] = repo.split("/") as [string, string];
    const kept: KeptPullReview = {
      v: 1,
      repo,
      pull,
      runId: "0123456789ab",
      sha: "a".repeat(40),
      at: iso(NOW - 3_600_000),
      by: "Codex · High effort",
      rubric: "ap-feature",
      rounds: 2,
      didNotRun: null,
      findings,
      ...change,
    };
    bucket.kept.set(pullReviewKey({ owner, name }, pull), { value: kept, etag: '"review"' });
  };

  const WEB_FINDINGS = [
    settled("F1", "high", { outcome: "fixed" }),
    settled("F2", "critical"),
    settled("F3", "medium"),
    settled("F4", "low"),
  ];

  it("writes the ticked findings from its own record, after the person's words", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    keep(made.bucket, WEB, 48, WEB_FINDINGS);
    // The browser's words for a finding are not read: only its id.
    const response = await ask(made.deps, { text: "Keep the old route.", findings: [{ repo: WEB, pull: 48, ids: ["F3", "F2"], title: "ignored" }] });
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ ok: true, restarted: true });
    expect(made.log).toEqual(["comment", "unlabel label-autopilot", "label autopilot"]);
    expect(made.posted()).toEqual([
      [
        "**Changes requested** by octo-cat from the web app:",
        "",
        "Keep the old route.",
        "",
        REQUESTED_FINDINGS_LINE,
        "",
        "**F2 · Critical: The F2 finding**",
        "- Where: `src/f2.ts:1`",
        "- Why it matters: Why F2 matters.",
        "- Suggested fix: How to fix F2.",
        "",
        "**F3 · Medium: The F3 finding**",
        "- Where: `src/f3.ts:1`",
        "- Why it matters: Why F3 matters.",
        "- Suggested fix: How to fix F3.",
      ].join("\n"),
    ]);
    // The thread reads it back as the person's request, and the next run takes it as one.
    expect(readPost(made.posted()[0]!)).toMatchObject({ kind: "changes", login: "octo-cat" });
  });

  it("may say nothing else, and groups the findings of two pull requests", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    keep(made.bucket, BACKEND, 31, [settled("F1", "high")]);
    keep(made.bucket, WEB, 48, WEB_FINDINGS);
    const response = await ask(made.deps, {
      findings: [
        { repo: BACKEND, pull: 31, ids: ["F1"] },
        { repo: WEB, pull: 48, ids: ["F2"] },
      ],
    });
    expect(response.statusCode).toBe(200);
    expect(made.posted()).toEqual([
      [
        "**Changes requested** by octo-cat from the web app:",
        "",
        REQUESTED_FINDINGS_LINE,
        "",
        `**In ${BACKEND}, pull request #31:**`,
        "",
        "**F1 · High: The F1 finding**\n- Where: `src/f1.ts:1`\n- Why it matters: Why F1 matters.\n- Suggested fix: How to fix F1.",
        "",
        `**In ${WEB}, pull request #48:**`,
        "",
        "**F2 · Critical: The F2 finding**\n- Where: `src/f2.ts:1`\n- Why it matters: Why F2 matters.\n- Suggested fix: How to fix F2.",
      ].join("\n"),
    ]);
  });

  it("needs words or a finding, and findings named by pull request and id", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    keep(made.bucket, WEB, 48, WEB_FINDINGS);
    expect((await ask(made.deps, { findings: [] })).statusCode).toBe(400);
    const bad = await ask(made.deps, { findings: [{ repo: WEB, pull: 48, ids: ["The F2 finding"] }] });
    expect(bad.statusCode).toBe(400);
    expect(bodyOf(bad)).toEqual({ error: "send the findings by pull request and id" });
    expect(made.log).toEqual([]);
  });

  it("refuses a finding that is unknown, already fixed, or not on an open pull request, and writes nothing", async () => {
    const asked = [
      { repo: WEB, pull: 48, ids: ["F9"] },
      { repo: WEB, pull: 48, ids: ["F1"] },
      { repo: WEB, pull: 47, ids: ["F2"] },
      { repo: BACKEND, pull: 31, ids: ["F1"] },
    ];
    for (const findings of asked) {
      const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
      keep(made.bucket, WEB, 48, WEB_FINDINGS);
      const response = await ask(made.deps, { text: "Also this.", findings: [findings] });
      expect(response.statusCode, JSON.stringify(findings)).toBe(409);
      expect(bodyOf(response)).toEqual({ error: "the code review has changed" });
      expect(made.log).toEqual([]);
      expect(made.posted()).toEqual([]);
    }
    // A review that did not run has nothing open.
    const none = world({}, { details: fullPulls() }, [issueOf(T310())]);
    keep(none.bucket, WEB, 48, [], { rounds: 0, didNotRun: "No Codex API key is set." });
    expect((await ask(none.deps, { findings: [{ repo: WEB, pull: 48, ids: ["F1"] }] })).statusCode).toBe(409);
  });

  const long = (id: string, severity: SettledFinding["severity"]) => settled(id, severity, { why: "w".repeat(900), fix: "f".repeat(900) });

  it("posts a request too long for one comment as several, in order, every one before the label", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    keep(made.bucket, WEB, 48, [long("F1", "low"), long("F2", "medium"), long("F3", "critical"), long("F4", "high"), long("F5", "high")]);
    const response = await ask(made.deps, { text: "Keep the old route.", findings: [{ repo: WEB, pull: 48, ids: ["F1", "F2", "F3", "F4", "F5"] }] });
    expect(response.statusCode).toBe(200);
    // Every ticked finding went.
    expect(bodyOf(response)).toEqual({ ok: true, restarted: true });
    expect(made.log).toEqual(["comment", "comment", "comment", "unlabel label-autopilot", "label autopilot"]);
    const parts = made.posted();
    expect(parts).toHaveLength(3);
    for (const part of parts) {
      // Each is the person's request, as the run and the thread read one, and whole within what a run reads.
      expect(readPost(part)).toMatchObject({ kind: "changes", login: "octo-cat" });
      expect(part.length).toBeLessThanOrEqual(MAX_REQUESTED_CHARS);
    }
    expect(parts[0]).toContain("Keep the old route.");
    expect(parts[1]!.split("\n")[2]).toBe("More findings from the code review to fix, part 2 of 3:");
    expect(parts[2]!.split("\n")[2]).toBe("More findings from the code review to fix, part 3 of 3:");
    // The worst first, each once and whole.
    const order = ["F3", "F4", "F5", "F2", "F1"].map((id) => parts.join("\n").indexOf(`**${id} ·`));
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!))).toBe(true);
    // The thread shows it as one request.
    const page = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), made.deps)) as FeatureDetail;
    const asked = page.thread.filter((entry) => entry.kind === "changes");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.text).toContain("**F1 · Low");
    expect(asked[0]!.text.startsWith("Keep the old route.")).toBe(true);
  });

  it("sent again after a part failed, posts only the parts still missing, then moves the label", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    const longer = (id: string, severity: SettledFinding["severity"]) => settled(id, severity, { why: "w".repeat(1_000), fix: "f".repeat(1_000) });
    keep(made.bucket, WEB, 48, [longer("F1", "critical"), longer("F2", "high"), longer("F3", "high")]);
    const port = made.deps.ui.development;
    const linear = port.linear;
    let failing = true;
    port.linear = async () => {
      const client = await linear();
      return {
        ...client,
        postComment: async (id, commentId, body) => {
          if (failing && made.desk.posts.size === 2) throw new Error("Linear refused the comment");
          return client.postComment(id, commentId, body);
        },
      };
    };
    const findings = [{ repo: WEB, pull: 48, ids: ["F1", "F2", "F3"] }];
    expect((await ask(made.deps, { findings })).statusCode).toBe(502);
    expect(made.log).toEqual(["comment", "comment"]);
    // The review moves on meanwhile: the send again posts what it began with.
    keep(made.bucket, WEB, 48, []);
    failing = false;
    expect((await ask(made.deps, { findings })).statusCode).toBe(200);
    expect(made.log).toEqual(["comment", "comment", "comment", "unlabel label-autopilot", "label autopilot"]);
    const parts = made.posted();
    expect(parts).toHaveLength(3);
    expect(parts[2]).toContain("part 3 of 3");
    expect(parts[2]).toContain("**F3 · High");
    // Once more: nothing again.
    expect((await ask(made.deps, { findings })).statusCode).toBe(200);
    expect(made.posted()).toHaveLength(3);
  });

  it("past what a run reads, leaves the least severe behind and says how many", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    const many = Array.from({ length: 23 }, (_, i) => long(`F${i + 1}`, i < 3 ? "low" : "high"));
    keep(made.bucket, WEB, 48, many);
    const response = await ask(made.deps, { findings: [{ repo: WEB, pull: 48, ids: many.map((each) => each.id) }] });
    expect(response.statusCode).toBe(200);
    // Two to a comment, ten comments: twenty go.
    expect(bodyOf(response)).toEqual({ ok: true, restarted: true, left: 3 });
    expect(made.posted()).toHaveLength(MAX_REQUESTED);
    const all = made.posted().join("\n");
    for (const id of ["F1", "F2", "F3"]) expect(all).not.toContain(`**${id} ·`);
  });

  it("sends once for the same post key, whatever the review says by then", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    keep(made.bucket, WEB, 48, WEB_FINDINGS);
    const findings = [{ repo: WEB, pull: 48, ids: ["F2"] }];
    expect((await ask(made.deps, { findings })).statusCode).toBe(200);
    // The review has moved on: the post went through before, and nothing is refused or done again.
    keep(made.bucket, WEB, 48, [settled("F2", "critical", { outcome: "fixed" })]);
    expect((await ask(made.deps, { findings })).statusCode).toBe(200);
    expect(made.posted()).toHaveLength(1);
    expect(made.log).toEqual(["comment", "unlabel label-autopilot", "label autopilot"]);
  });

  it("posts the comment a send that stopped began, without reading the review again once it is there", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    keep(made.bucket, WEB, 48, WEB_FINDINGS);
    made.desk.labelFailures = 2;
    const findings = [{ repo: WEB, pull: 48, ids: ["F2"] }];
    expect((await ask(made.deps, { findings })).statusCode).toBe(502);
    expect(made.posted()).toHaveLength(1);
    // The review is gone now; the comment is there, so the send goes on.
    made.bucket.kept.delete(pullReviewKey({ owner: WEB.split("/")[0]!, name: WEB.split("/")[1]! }, 48));
    expect((await ask(made.deps, { findings })).statusCode).toBe(200);
    expect(made.posted()).toHaveLength(1);
  });

  it("is as before for a ticket without findings: the words alone", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    expect((await ask(made.deps, { text: "Use the shared card." })).statusCode).toBe(200);
    expect(made.posted()).toEqual(["**Changes requested** by octo-cat from the web app:\n\nUse the shared card."]);
    const page = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), made.deps)) as FeatureDetail;
    expect(page.repos.every((row) => row.evidence?.findings === undefined)).toBe(true);
  });

  it("shows each open finding's size on the page, for the card to fit them before the press", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    keep(made.bucket, WEB, 48, WEB_FINDINGS);
    const page = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), made.deps)) as FeatureDetail;
    const web = page.repos.find((row) => row.pull?.repo === WEB);
    expect(web?.evidence?.findings?.sizes).toEqual({
      F2: requestedFindingText(WEB_FINDINGS[1]!).length,
      F3: requestedFindingText(WEB_FINDINGS[2]!).length,
      F4: requestedFindingText(WEB_FINDINGS[3]!).length,
    });
  });
});

describe("a ticket's comments, as Linear gives them", () => {
  const comment = (n: number) => ({
    id: `comment-${n}`,
    body: `Comment ${n}`,
    createdAt: new Date(NOW - (5_000 - n) * 1000).toISOString(),
    user: { name: "sample", displayName: "Sample Admin", avatarUrl: null, isMe: false },
  });
  /** Linear with `pages` pages of comments, two to a page: the ticket with the first, then the rest by cursor. */
  const client = (pages: number, slow?: { clock: { at: number }; each: number; fail?: (after: number) => Error | null }) => {
    const asked: Record<string, unknown>[] = [];
    const pageOf = (index: number) => ({
      nodes: [comment(index * 2), comment(index * 2 + 1)],
      pageInfo: { hasNextPage: index < pages - 1, endCursor: index < pages - 1 ? `after-${index}` : null },
    });
    const fetchImpl: FetchLike = async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: Record<string, unknown> };
      asked.push(variables);
      const after = typeof variables.after === "string" ? Number(variables.after.replace("after-", "")) + 1 : 0;
      // Linear as slow as it may be: each request takes its time on the clock the client reads.
      if (slow) {
        slow.clock.at += slow.each;
        const failure = slow.fail?.(after);
        if (failure) throw failure;
      }
      const answer =
        after === 0
          ? {
              data: {
                issue: {
                  id: "issue-ENG-1",
                  identifier: "ENG-1",
                  title: "[BE] Export orders",
                  description: "Load the sections from the API.",
                  url: "https://linear.app/acme/issue/ENG-1/x",
                  updatedAt: at(1),
                  team: { key: "ENG" },
                  state: { name: "Todo", type: "unstarted" },
                  labels: { nodes: [] },
                  comments: pageOf(0),
                },
              },
            }
          : { data: { issue: { comments: pageOf(after) } } };
      return new Response(JSON.stringify(answer), { status: 200 });
    };
    return { linear: new FeatureLinearClient("made-up-key", fetchImpl, slow ? () => slow.clock.at : undefined), asked };
  };

  it("reads every page, oldest first, and says it has them all", async () => {
    const { linear, asked } = client(3);
    const issue = (await linear.feature("ENG-1"))!;
    expect(issue.comments.map((each) => each.id)).toEqual([0, 1, 2, 3, 4, 5].map((n) => `comment-${n}`));
    expect(issue.moreComments).toBe(false);
    expect(asked).toEqual([{ id: "ENG-1" }, { id: "ENG-1", after: "after-0" }, { id: "ENG-1", after: "after-1" }]);
  });

  it("stops after its last page, and says the ticket has more", async () => {
    const { linear, asked } = client(COMMENT_PAGES + 2);
    const issue = (await linear.feature("ENG-1"))!;
    expect(issue.comments).toHaveLength(COMMENT_PAGES * 2);
    expect(issue.moreComments).toBe(true);
    expect(asked).toHaveLength(COMMENT_PAGES);
  });

  it("stops once its time is up, well within the function's minute, and says the ticket has more", async () => {
    // Eight requests of 8 seconds each would take 64 seconds.
    const clock = { at: NOW };
    const { linear, asked } = client(COMMENT_PAGES, { clock, each: 8_000 });
    const issue = (await linear.feature("ENG-1"))!;
    expect(clock.at - NOW).toBeLessThanOrEqual(COMMENT_PAGES_MS + 8_000);
    expect(asked).toHaveLength(3);
    expect(issue.comments).toHaveLength(6);
    expect(issue.moreComments).toBe(true);
    // A page cut short by the time left gives what was read; one that fails before then is Linear's failure.
    const cut = { at: NOW };
    const late = client(COMMENT_PAGES, { clock: cut, each: 8_000, fail: (after) => (after === 2 ? (cut.at = NOW + COMMENT_PAGES_MS, new Error("aborted")) : null) });
    expect((await late.linear.feature("ENG-1"))!).toMatchObject({ moreComments: true, comments: expect.any(Array) });
    const early = client(COMMENT_PAGES, { clock: { at: NOW }, each: 1_000, fail: (after) => (after === 2 ? new Error("Linear answered 502") : null) });
    await expect(early.linear.feature("ENG-1")).rejects.toThrow("Linear answered 502");
  });
});

describe("a ticket's description, read again just before it is written", () => {
  const client = (answer: unknown, status = 200) => {
    const asked: unknown[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      asked.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(answer), { status });
    };
    return { linear: new FeatureLinearClient("made-up-key", fetchImpl), asked };
  };

  it("is Linear's as it is now, empty when it has none, null for no ticket, and a failure otherwise", async () => {
    const now = client({ data: { issue: { description: "Edited meanwhile." } } });
    expect(await now.linear.descriptionOf("issue-ENG-330")).toBe("Edited meanwhile.");
    expect(now.asked).toEqual([expect.objectContaining({ variables: { id: "issue-ENG-330" } })]);
    expect(await client({ data: { issue: { description: null } } }).linear.descriptionOf("issue-ENG-330")).toBe("");
    expect(await client({ data: { issue: null } }).linear.descriptionOf("issue-ENG-330")).toBeNull();
    await expect(client({ error: "down" }, 502).linear.descriptionOf("issue-ENG-330")).rejects.toThrow();
  });
});

describe("moving a ticket back to work in Linear", () => {
  const STATES = [
    { id: "state-done", name: "Done", type: "completed", position: 4 },
    { id: "state-review", name: "In Review", type: "started", position: 3 },
    { id: "state-backlog", name: "Backlog", type: "backlog", position: 0 },
    { id: "state-progress", name: "In Progress", type: "started", position: 2 },
    { id: "state-todo", name: "Todo", type: "unstarted", position: 1 },
    { id: "state-canceled", name: "Canceled", type: "canceled", position: 5 },
  ];
  const DONE = { id: "state-done", type: "completed" };
  const PROGRESS = { id: "state-progress", type: "started" };
  const CANCELED = { id: "state-canceled", type: "canceled" };
  const move = (from: { id: string; type: string }, to: { id: string; type: string }, minutesAgo: number) => ({
    createdAt: at(minutesAgo),
    fromState: from,
    toState: to,
  });
  /**
   * Linear as the client asks it, in order: the ticket with its team's states, its state again
   * just before the move, the move, then its state and history just after.
   */
  const client = (
    states: unknown[],
    world: { first?: string; before?: string; moved?: boolean; after?: { id: string; type: string }; history?: unknown[] } = {},
  ) => {
    const asked: unknown[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: unknown };
      asked.push(body.variables);
      const answer = /mutation AutopilotMove\(/.test(body.query)
        ? { data: { issueUpdate: { success: world.moved ?? true } } }
        : /query AutopilotStates\(/.test(body.query)
          ? { data: { issue: { state: { type: world.first ?? "completed" }, team: { states: { nodes: states } } } } }
          : /query AutopilotState\(/.test(body.query)
            ? { data: { issue: { state: { type: world.before ?? "completed" } } } }
            : { data: { issue: { state: world.after ?? PROGRESS, history: { nodes: world.history ?? [move(DONE, PROGRESS, 0)] } } } };
      return new Response(JSON.stringify(answer), { status: 200 });
    };
    return { linear: new FeatureLinearClient("made-up-key", fetchImpl), asked };
  };
  const ID = { id: "issue-ENG-310" };
  const TO_PROGRESS = { id: "issue-ENG-310", stateId: "state-progress" };

  it("goes to the team's first state of the kind started, in the team's order, with no id kept here", async () => {
    const { linear, asked } = client(STATES);
    expect(await linear.reopen("issue-ENG-310")).toBe("In Progress");
    // Read, read again just before the move, move, read just after.
    expect(asked).toEqual([ID, ID, TO_PROGRESS, ID]);
  });

  it("fails when the team has no started state, or Linear does not move the ticket", async () => {
    const none = client(STATES.filter((state) => state.type !== "started"));
    await expect(none.linear.reopen("issue-ENG-310")).rejects.toThrow("no state of the kind started");
    expect(none.asked).toHaveLength(1);
    await expect(client(STATES, { moved: false }).linear.reopen("issue-ENG-310")).rejects.toThrow("the ticket was not moved");
  });

  it("moves only a ticket that is still Done, read with its team's states and again just before the move", async () => {
    for (const closed of ["canceled", "duplicate"]) {
      const first = client(STATES, { first: closed });
      await expect(first.linear.reopen("issue-ENG-310"), closed).rejects.toBeInstanceOf(TicketClosed);
      expect(first.asked, closed).toHaveLength(1);
      // Cancelled after the first read: the second, just before the move, sees it, and nothing moves.
      const between = client(STATES, { before: closed });
      await expect(between.linear.reopen("issue-ENG-310"), closed).rejects.toBeInstanceOf(TicketClosed);
      expect(between.asked, closed).toEqual([ID, ID]);
    }
    const open = client(STATES, { first: "started" });
    expect(await open.linear.reopen("issue-ENG-310")).toBeNull();
    expect(open.asked).toHaveLength(1);
    const reopened = client(STATES, { before: "started" });
    expect(await reopened.linear.reopen("issue-ENG-310")).toBeNull();
    expect(reopened.asked).toEqual([ID, ID]);
  });

  it("puts a cancel back that came between the last read and the move, and refuses", async () => {
    // The history, newest first: cancelled a moment before the move, which went over it.
    const over = client(STATES, { history: [move(CANCELED, PROGRESS, 0), move(DONE, CANCELED, 0.1)] });
    await expect(over.linear.reopen("issue-ENG-310")).rejects.toBeInstanceOf(TicketClosed);
    expect(over.asked).toEqual([ID, ID, TO_PROGRESS, ID, { id: "issue-ENG-310", stateId: "state-canceled" }]);
    // Cancelled just after the move: it stays cancelled, and the post is refused.
    const after = client(STATES, { after: CANCELED, history: [move(PROGRESS, CANCELED, 0), move(DONE, PROGRESS, 0.1)] });
    await expect(after.linear.reopen("issue-ENG-310")).rejects.toBeInstanceOf(TicketClosed);
    expect(after.asked).toEqual([ID, ID, TO_PROGRESS, ID]);
  });
});

describe("posts sent again, at once, or to a long thread", () => {
  const ask = (deps: Parameters<typeof http>[1], text = "Use the shared card.", post = "post-0001") =>
    http(asApp("POST", "/api/features/ENG-310/request-changes", { text, key: post }), deps);
  const answer = (deps: Parameters<typeof http>[1], text = "All of them.") =>
    http(asApp("POST", "/api/features/ENG-320/answer", { text, key: "post-0001" }), deps);
  /** Stops the function once, just before it would keep the step that says this. */
  const stopBefore = (made: ReturnType<typeof world>, step: "cycling" | "cycled") => {
    let stopped = false;
    made.bucket.hooks.beforePut = (key, value) => {
      if (stopped || key.endsWith(".lock") || !(value as Record<string, unknown>)[step]) return;
      if (step === "cycled" || !(value as Record<string, unknown>).cycled) {
        stopped = true;
        throw new Error("the function stopped");
      }
    };
  };
  /** Autopilot's answer to the label, as the control function writes it within seconds. */
  const runStarts = (made: ReturnType<typeof world>) =>
    made.desk.issues[0]!.comments.push({
      id: "note-run-again",
      body: say.startedComment({ repo: WEB, branch: "autopilot/eng-310-x", runId: "ffffffffffff", taskId: TASK_ID }),
      createdAt: new Date(made.deps.now()).toISOString(),
      user: { name: "Autopilot", avatarUrl: null, me: true },
    });
  const STARTING = { ok: true, restarted: false, starting: true };
  const RESTARTED = { ok: true, restarted: true };
  const MOVED = ["unlabel label-autopilot", "label autopilot"];

  it("stopped just before the label came off, moves it when sent again, and does not say it is starting", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    // The function stops as it takes the label off, and on its one more try.
    made.desk.unlabelFailures = 2;
    const failed = await ask(made.deps);
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "Linear" });
    expect(made.log).toEqual(["comment"]);
    expect(made.bucket.record("issue-ENG-310", "changes")).not.toHaveProperty("cycling");
    // The comment is past the first page Linear gives: it is found by its id, and not written twice.
    made.desk.unpaged = new Set(made.desk.posts.keys());
    made.later(30_000);
    expect(bodyOf(await ask(made.deps))).toEqual(RESTARTED);
    expect(made.log).toEqual(["comment", ...MOVED]);
    expect(made.posted()).toHaveLength(1);
  });

  it("stopped once the label was off and before that was kept, puts it back once when sent again", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    stopBefore(made, "cycling");
    const failed = await ask(made.deps);
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "AWS" });
    expect(made.log).toEqual(["comment", "unlabel label-autopilot"]);
    made.later(30_000);
    expect(bodyOf(await ask(made.deps))).toEqual(RESTARTED);
    expect(made.log).toEqual(["comment", ...MOVED]);
  });

  it("writes nothing to a ticket cancelled while GitHub was read", async () => {
    for (const stateType of ["canceled", "duplicate"]) {
      for (const kind of ["changes", "answer"] as const) {
        const made = world({}, { details: fullPulls() }, [issueOf(kind === "changes" ? T310() : T320())]);
        made.desk.afterRead = (issue) => {
          issue.stateType = stateType;
        };
        const response = kind === "changes" ? await ask(made.deps) : await answer(made.deps);
        expect(response.statusCode, `${kind} ${stateType}`).toBe(409);
        expect(bodyOf(response), `${kind} ${stateType}`).toEqual({ error: "the ticket is closed" });
        expect(made.log, `${kind} ${stateType}`).toEqual([]);
        expect(made.descriptions, `${kind} ${stateType}`).toEqual([]);
      }
    }
  });

  it("takes only a run that started or ended since as proof the label moved, not a refusal or an old run's late word", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    stopBefore(made, "cycled");
    expect((await ask(made.deps)).statusCode).toBe(502);
    const comments = made.desk.issues[0]!.comments;
    const own = { name: "Autopilot", avatarUrl: null, me: true };
    // A refusal, and a late word on the web part's run from before: neither is proof.
    made.later(30_000);
    comments.push({ id: "note-busy", body: say.busyComment("abababababab", 3, 3), createdAt: new Date(made.deps.now()).toISOString(), user: own });
    comments.push({
      id: "note-late",
      body: say.resultComment(claims(PART_TWO, WEB, "ENG-310"), { status: "pr_opened", summary: "The page reads it.", prUrl: pullUrl(WEB, 48), prNumber: 48 }),
      createdAt: new Date(made.deps.now()).toISOString(),
      user: own,
    });
    made.later(3 * 60_000);
    expect(bodyOf(await ask(made.deps))).toEqual(RESTARTED);
    expect(made.log).toEqual(["comment", ...MOVED, ...MOVED]);

    // A run that ended whose start note was never written: proof.
    const ended = world({}, { details: fullPulls() }, [issueOf(T310())]);
    stopBefore(ended, "cycled");
    expect((await ask(ended.deps)).statusCode).toBe(502);
    ended.later(30_000);
    ended.desk.issues[0]!.comments.push({
      id: "note-new-run",
      body: say.resultComment(claims("ffffffffffff", WEB, "ENG-310"), { status: "pr_opened", summary: "Changed.", prUrl: pullUrl(WEB, 48), prNumber: 48 }),
      createdAt: new Date(ended.deps.now()).toISOString(),
      user: own,
    });
    ended.later(3 * 60_000);
    expect(bodyOf(await ask(ended.deps))).toEqual(RESTARTED);
    expect(ended.log).toEqual(["comment", ...MOVED]);
  });

  it("stopped after the label went back on, says it is starting, and never moves it twice", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    stopBefore(made, "cycled");
    expect((await ask(made.deps)).statusCode).toBe(502);
    expect(made.log).toEqual(["comment", ...MOVED]);
    // Sent again before Autopilot answered: it may still be starting, so nothing moves.
    made.later(30_000);
    expect(bodyOf(await ask(made.deps))).toEqual(STARTING);
    // Autopilot answered with a run: that proves the label moved.
    runStarts(made);
    made.later(30_000);
    expect(bodyOf(await ask(made.deps))).toEqual(RESTARTED);
    expect(made.bucket.record("issue-ENG-310", "changes")).toHaveProperty("cycled");
    // Long after, it is done: nothing moves either.
    made.later(10 * 60_000);
    expect(bodyOf(await ask(made.deps))).toEqual(RESTARTED);
    expect(made.log).toEqual(["comment", ...MOVED]);
  });

  it("moves the label again when Autopilot never answered it, once the startup window is over", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    stopBefore(made, "cycled");
    expect((await ask(made.deps)).statusCode).toBe(502);
    made.later(3 * 60_000);
    expect(bodyOf(await ask(made.deps))).toEqual(RESTARTED);
    expect(made.log).toEqual(["comment", ...MOVED, ...MOVED]);
    expect(made.posted()).toHaveLength(1);
  });

  it("does not take a comment and the label as proof that the label moved", async () => {
    // A comment from an earlier send with no record of it, the label on, and no run since.
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    const id = postId("changes", "issue-ENG-310", "post-0001");
    const words = postComment("changes", "octo-cat", "Use the shared card.");
    made.desk.posts.set(id, words);
    made.desk.issues[0]!.comments.push({ id, body: words, createdAt: at(1), user: { name: "Autopilot", avatarUrl: null, me: true } });
    expect(bodyOf(await ask(made.deps))).toEqual(STARTING);
    expect(made.log).toEqual([]);
    // Past the startup window with no run: the label is moved, and the comment is not written again.
    made.later(2 * 60_000);
    expect(bodyOf(await ask(made.deps))).toEqual(RESTARTED);
    expect(made.log).toEqual(MOVED);
    // With a run that started after the comment, nothing is moved.
    const answered = world({}, { details: fullPulls() }, [issueOf(T310())]);
    answered.desk.posts.set(id, words);
    answered.desk.issues[0]!.comments.push({ id, body: words, createdAt: at(1), user: { name: "Autopilot", avatarUrl: null, me: true } });
    runStarts(answered);
    answered.desk.issues[0]!.comments.push({
      ...note(say.resultComment(claims("ffffffffffff", WEB, "ENG-310"), { status: "pr_opened", summary: "Changed.", prUrl: pullUrl(WEB, 48), prNumber: 48 }), 0),
      user: { name: "Autopilot", avatarUrl: null, me: true },
    });
    expect(bodyOf(await ask(answered.deps))).toEqual(RESTARTED);
    expect(answered.log).toEqual([]);
  });

  it("refuses posts to a ticket with more comments than Linear gave, and the page offers none", async () => {
    for (const ticketOf of [T310, T320]) {
      const made = world({}, { details: fullPulls() }, [issueOf(ticketOf(), [], { moreComments: true })]);
      const response = ticketOf === T310 ? await ask(made.deps) : await answer(made.deps);
      expect(response.statusCode).toBe(409);
      expect(bodyOf(response)).toEqual({ error: "the ticket has more comments than Autopilot reads" });
      expect(made.log).toEqual([]);
      const key = ticketOf === T310 ? "ENG-310" : "ENG-320";
      const detail = bodyOf(await http(asApp("GET", `/api/features/${key}`), made.deps)) as FeatureDetail;
      expect(detail.can).toMatchObject({ answer: false, requestChanges: false });
      // The page says to answer in Linear: a question may be past the comments Linear gave.
      expect(detail.longThread).toBe(true);
    }
    const whole = world({}, { details: fullPulls() }, [issueOf(T320())]);
    expect((bodyOf(await http(asApp("GET", "/api/features/ENG-320"), whole.deps)) as FeatureDetail).longThread).toBe(false);
  });

  /** ENG-310 as Linear's merge automation leaves it: the backend part merged, the ticket Done, the web part open. */
  const doneEarly = () =>
    world({}, { details: readyPulls({ "api#31": { state: "merged", mergedAt: at(5), mergedBy: "octo-cat" } }) }, [
      issueOf(T310(), [], { stateType: "completed", stateName: "Done" }),
    ]);

  it("does not reopen a ticket cancelled after it was read", async () => {
    for (const stateType of ["canceled", "duplicate"]) {
      const made = doneEarly();
      made.desk.afterRead = (issue) => {
        issue.stateType = stateType;
      };
      const response = await ask(made.deps);
      expect(response.statusCode, stateType).toBe(409);
      expect(bodyOf(response), stateType).toEqual({ error: "the ticket is closed" });
      expect(made.log, stateType).toEqual([]);
      expect(made.desk.issues[0], stateType).toMatchObject({ stateType, labels: issueOf(T310()).labels });
    }
  });

  it("runs one post to a ticket at a time: the same post sent twice at once is done once", async () => {
    const made = doneEarly();
    let release!: () => void;
    made.desk.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The second send waits for the lease; the first, held in Linear, goes on once it does.
    made.deps.sleep = async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const [first, second] = await Promise.all([ask(made.deps), ask(made.deps)]);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect([bodyOf(first), bodyOf(second)]).toEqual([RESTARTED, RESTARTED]);
    expect(made.log).toEqual(["reopen", "comment", ...MOVED]);
    // Let go after: the next post takes the lease at once.
    expect(made.bucket.kept.get("config/posts/ENG-310.lock")?.value).toMatchObject({ owner: null });
  });

  it("waits for a post another send holds, takes over one that ran out, and refuses without a bucket", async () => {
    const made = world({}, { details: fullPulls() }, [issueOf(T310())]);
    const lock = (owner: string, until: number) => made.bucket.writes.putJsonIf("config/posts/ENG-310.lock", { v: 1, owner, until: new Date(until).toISOString() }, { ifNoneMatch: "*" });
    await lock("another-send", NOW + 60_000);
    const busy = await ask(made.deps);
    expect(busy.statusCode).toBe(409);
    expect(bodyOf(busy)).toEqual({ error: "another post to this ticket is on its way" });
    expect(made.log).toEqual([]);
    // A send that stopped without letting go: its lease runs out, and the next one takes it.
    made.later(2 * 60_000);
    expect(bodyOf(await ask(made.deps))).toEqual(RESTARTED);
    expect(made.log).toEqual(["comment", ...MOVED]);

    const bare = world({}, { details: fullPulls() }, [issueOf(T310())]);
    bare.deps.ui.development = { ...bare.deps.ui.development, writes: null };
    const none = await ask(bare.deps);
    expect(none.statusCode).toBe(409);
    expect(bodyOf(none)).toEqual({ error: "Autopilot has no bucket to keep track of posts yet" });
    expect(bare.log).toEqual([]);
  });
});

describe("Linear's comments by id", () => {
  const ID = postId("changes", "issue-ENG-310", "post-0001");
  const client = (answers: ((body: { query: string }) => unknown)[]) => {
    const asked: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      asked.push(/mutation AutopilotPost/.test(body.query) ? "post" : "look");
      const answer = answers.shift()!(body);
      return new Response(JSON.stringify(answer), { status: 200 });
    };
    return { linear: new FeatureLinearClient("made-up-key", fetchImpl), asked };
  };

  it("are UUIDs, version 4, one for each post", () => {
    expect(ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(postId("changes", "issue-ENG-310", "post-0001")).toBe(ID);
    expect(postId("changes", "issue-ENG-310", "post-0002")).not.toBe(ID);
    expect(postId("answer", "issue-ENG-310", "post-0001")).not.toBe(ID);
    expect(postId("changes", "issue-ENG-311", "post-0001")).not.toBe(ID);
  });

  it("count as posted only when the comment is found by its id, on that ticket", async () => {
    const exists = client([
      () => ({ errors: [{ message: "Entity already exists" }] }),
      () => ({ data: { comment: { id: ID, issue: { id: "issue-ENG-310" } } } }),
    ]);
    await exists.linear.postComment("issue-ENG-310", ID, "words");
    expect(exists.asked).toEqual(["post", "look"]);
    // Linear's words alone are no proof that the post got there: the label is not moved on them.
    const said = client([() => ({ errors: [{ message: "Entity already exists" }] }), () => ({ data: { comment: null } })]);
    await expect(said.linear.postComment("issue-ENG-310", ID, "words")).rejects.toThrow("Linear: Entity already exists");
    expect(said.asked).toEqual(["post", "look"]);
    const found = client([
      () => ({ errors: [{ message: "Conflict" }] }),
      () => ({ data: { comment: { id: ID, issue: { id: "issue-ENG-310" } } } }),
    ]);
    await found.linear.postComment("issue-ENG-310", ID, "words");
    expect(found.asked).toEqual(["post", "look"]);
  });

  it("fail when the comment is not there, or is on another ticket", async () => {
    const missing = client([() => ({ errors: [{ message: "Internal error" }] }), () => ({ data: { comment: null } })]);
    await expect(missing.linear.postComment("issue-ENG-310", ID, "words")).rejects.toThrow("Linear: Internal error");
    const elsewhere = client([
      () => ({ errors: [{ message: "Conflict" }] }),
      () => ({ data: { comment: { id: ID, issue: { id: "issue-ENG-999" } } } }),
    ]);
    await expect(elsewhere.linear.postComment("issue-ENG-310", ID, "words")).rejects.toThrow("Linear: Conflict");
  });

  it("send the id with the comment", async () => {
    let sent: unknown;
    const posting = client([
      (body) => {
        sent = (body as { variables?: unknown }).variables;
        return { data: { commentCreate: { success: true } } };
      },
    ]);
    await posting.linear.postComment("issue-ENG-310", ID, "words");
    expect(sent).toEqual({ id: ID, issueId: "issue-ENG-310", body: "words" });
  });
});

describe("merging one pull request", () => {
  const merge = (deps: Parameters<typeof http>[1], body: unknown) => http(asApp("POST", "/api/pulls/merge", body), deps);

  it("merges one of Autopilot's at the commit the person saw, or says why GitHub did not", async () => {
    const { deps, hub, log } = world(
      {},
      { details: readyPulls(), outcomes: { "site#48": { merged: false, why: "not_mergeable", message: "Merge conflict" } } },
      [issueOf(T310())],
    );
    deps.webMemory.home = { at: NOW, data: {} as HomeScreen };
    expect(bodyOf(await merge(deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: true, sha: "f".repeat(40) });
    expect(deps.webMemory.home).toBeUndefined();
    // The part before it is in now, so the web part may go by itself.
    hub.details["api#31"] = { ...hub.details["api#31"]!, state: "merged", mergedAt: at(0), mergedBy: "octo-cat" };
    expect(bodyOf(await merge(deps, { repo: WEB, number: 48, sha: sha(48) }))).toEqual({
      merged: false,
      reason: "GitHub cannot merge it: Merge conflict",
    });
    expect(log).toEqual([`merge api#31 at ${sha(31)} with token-write`, `merge site#48 at ${sha(48)} with token-write`]);
  });

  it("refuses a person's pull request, a moved head or checks not passed, before any token can merge", async () => {
    const cases: [Partial<PullDetail>, string][] = [
      [{ author: { login: "octo-cat", bot: false } }, "Autopilot did not open it: merge it on GitHub."],
      [{ author: { login: "dependabot", bot: true } }, "Autopilot did not open it: merge it on GitHub."],
      [{ headSha: sha(310) }, "It changed since this page read it. Look again before merging."],
      [{ checks: "failed", checkList: checkList("failed") }, "A check failed: test."],
      [{ checks: "running", checkList: checkList("running") }, "Checks are still running: build."],
      [{ state: "merged", mergedAt: at(1), mergedBy: "octo-cat" }, "It is merged already."],
    ];
    for (const [change, reason] of cases) {
      const { deps, log, writeTokens } = world({}, { details: readyPulls({ "api#31": change }) });
      expect(bodyOf(await merge(deps, { repo: BACKEND, number: 31, sha: sha(31) })), reason).toEqual({ merged: false, reason });
      expect(log, reason).toEqual([]);
      expect(writeTokens(), reason).toEqual([]);
    }
    const { deps } = world();
    expect(bodyOf(await merge(deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({ merged: false, reason: "GitHub has no such pull request." });
  });

  it("merges one without checks only as the page said, and only where no workflow runs on its changes", async () => {
    const none = readyPulls({ "api#31": { checks: "none", checkList: [] } });
    const quiet = world({}, { details: none }, [issueOf(T310())]);
    expect(bodyOf(await merge(quiet.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({
      merged: false,
      reason: "No checks ran on it, and the merge did not say it was meant without them.",
    });
    expect(quiet.writeTokens()).toEqual([]);
    expect(bodyOf(await merge(quiet.deps, { repo: BACKEND, number: 31, sha: sha(31), noChecks: true }))).toEqual({ merged: true, sha: "f".repeat(40) });
    const pushed = world(
      { files: { "api": { ".github/workflows/deploy.yml": "on:\n  push:\n    branches: [main]\n" } } },
      { details: none },
      [issueOf(T310())],
    );
    expect(bodyOf(await merge(pushed.deps, { repo: BACKEND, number: 31, sha: sha(31), noChecks: true }))).toEqual({
      merged: false,
      reason: "Its checks have not reported yet.",
    });
    expect(pushed.writeTokens()).toEqual([]);
  });

  it("refuses one whose ticket Autopilot cannot tell, or that is not among its ticket's parts", async () => {
    const stray = readyPulls({ "api#31": { branch: "fix-things", title: "Fix things" } });
    const { deps, writeTokens } = world({}, { details: stray }, [issueOf(T310())]);
    expect(bodyOf(await merge(deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({
      merged: false,
      reason: "Autopilot cannot tell which ticket it is for: merge it on GitHub.",
    });
    const other = readyPulls({ "api#31": { branch: "autopilot/eng-320-x" } });
    const elsewhere = world({}, { details: other }, [issueOf(T310())]);
    expect(bodyOf(await merge(elsewhere.deps, { repo: BACKEND, number: 31, sha: sha(31) }))).toEqual({
      merged: false,
      reason: "ENG-320 is not one of Autopilot's tickets in Linear: merge it on GitHub.",
    });
    expect([...writeTokens(), ...elsewhere.writeTokens()]).toEqual([]);
  });

  it("refuses a pull request named without its head commit, or outside the three repositories", async () => {
    const { deps, log } = world();
    for (const body of [
      { repo: BACKEND, number: 31 },
      { repo: "example/elsewhere", number: 31, sha: sha(31) },
      { repo: BACKEND, number: -1, sha: sha(31) },
      { repo: BACKEND, number: 31, sha: sha(31), noChecks: "yes" },
    ]) {
      const response = await merge(deps, body);
      expect(response.statusCode).toBe(400);
      expect(bodyOf(response)).toEqual({ error: "name a pull request and its head commit" });
    }
    expect(log).toEqual([]);
  });
});

describe("Codex's word in a pull request Autopilot opened", () => {
  const reviewed = (section: string[]) =>
    codexOf(openPull(BACKEND, 31, { body: ["## Summary", "", "Done.", "", "## Review by Codex", "", ...section].join("\n") }), APP)?.verdict;

  it("is the section's last line, exactly as the worker writes it", () => {
    expect(reviewed(["Fine.", "", "Verdict: approve"])).toBe("approve");
    expect(reviewed(["Fix the route.", "", "  Verdict: request changes  "])).toBe("request_changes");
    expect(reviewed(["Did not run: no key"])).toBe("did_not_run");
  });

  it("is no verdict for anything else, wherever a verdict seems to be said", () => {
    expect(reviewed(["Verdict: approve", "", "But the route is wrong."])).toBe("none");
    expect(reviewed(["Verdict: approve."])).toBe("none");
    expect(reviewed(["verdict: Approve"])).toBe("none");
    expect(reviewed(["Verdict: approve, mostly"])).toBe("none");
  });

  it("is read from the last section of that name: what the worker copied in comes before it", () => {
    const body = (last: string[]) =>
      ["## Summary", "", "Done.", "", "## Review by Codex", "", "Verdict: approve", "", "## Review by Codex", "", ...last].join("\n");
    expect(codexOf(openPull(BACKEND, 31, { body: body(["Fix the route.", "", "Verdict: request changes"]) }), APP)?.verdict).toBe(
      "request_changes",
    );
    expect(codexOf(openPull(BACKEND, 31, { body: body(["Did not run: no key"]) }), APP)?.verdict).toBe("did_not_run");
  });

  it("names the commit Codex read when its comment says, and none when it is from before that was kept", () => {
    const head = "d".repeat(40);
    const withSha = { ...codexSays("approve", "Sound."), body: `Sound.\n\n<!-- autopilot:codex-review verdict=approve run=0123456789ab sha=${head} -->` };
    expect(codexOf(openPull(BACKEND, 31, { comments: [withSha] }), APP)).toMatchObject({ verdict: "approve", text: "Sound.", sha: head });
    const older = codexOf(openPull(BACKEND, 31, { comments: [codexSays("approve", "Sound.")] }), APP);
    expect(older).toMatchObject({ verdict: "approve" });
    expect(older!.sha).toBeUndefined();
    expect(codexOf(openPull(BACKEND, 31, { body: "## Review by Codex\n\nVerdict: approve" }), APP)!.sha).toBeUndefined();
  });

  it("is not read from another account's pull request, nor while the App's name is not known", () => {
    const section = "## Review by Codex\n\nVerdict: approve";
    expect(codexOf(openPull(BACKEND, 31, { body: section, author: { login: "octo-cat", bot: false } }), APP)).toBeNull();
    expect(codexOf(openPull(BACKEND, 31, { body: section }), null)).toBeNull();
  });
});

// --- What Home adds -------------------------------------------------------------------------

describe("Home's screen", () => {
  const merged = (number: number, daysAgo: number): MergedPull => ({
    number,
    title: `Change ${number}`,
    url: pullUrl(BACKEND, number),
    mergedAt: at(daysAgo * 24 * 60),
    author: APP,
    branch: `autopilot/eng-${number}-x`,
  });

  it("adds the runs going now, each card's line, this week's merges, and whether Stop works", async () => {
    const { deps } = world(
      { board: [T310(), T616()], pulls: PULLS, recentTasks: running(SOLO_RUN), merged: { "api": [merged(20, 1), merged(21, 3), merged(22, 12)] } },
      { open: { "api": [openPull(BACKEND, 31, { comments: [codexSays("approve", "Fine.")] })], site: [openPull(WEB, 48, { comments: [codexSays("approve", "Fine.")] })] } },
    );
    const response = await http(asApp("GET", "/api/home"), deps);
    expect(response.statusCode).toBe(200);
    const home = bodyOf(response) as HomeScreen;
    expect(home.inFlight).toEqual([
      {
        runId: SOLO_RUN,
        ticketKey: "ENG-616",
        ticketTitle: "Merge the notification services",
        ticketUrl: "https://linear.app/acme/issue/ENG-616/some-title",
        repo: "mobile",
        kind: "code",
        part: null,
        startedAt: at(5),
        // Its worker runs, so its events are read: none have come yet.
        phase: 0,
        doing: null,
        command: null,
        filesChanged: 0,
      },
    ]);
    const gate = home.gates.find((each) => each.ticketKey === "ENG-310")!;
    expect(home.cards?.[gate.id]).toEqual({ line: "Checks passed · Codex approved both", questions: [] });
    expect(home.shippedWeek).toBe(2);
    expect(home.canStop).toBe(canStop());
  });

  it("keeps a Done feature with a part still open on a card that says which part is left", async () => {
    // Linear marked the ticket Done when the backend part merged. The web part is still open.
    const { deps } = world(
      { board: [{ ...T310(), stateType: "completed" }], pulls: { 31: pullState(BACKEND, 31, "merged"), 48: pullState(WEB, 48) } },
      { open: { site: [openPull(WEB, 48, { comments: [codexSays("approve", "Fine.")] })] } },
    );
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    expect(home.tickets.find((row) => row.key === "ENG-310")).toMatchObject({ status: "needs_you", repo: "web" });
    const gate = home.gates.find((each) => each.ticketKey === "ENG-310")!;
    expect(gate).toMatchObject({ kind: "ready_to_merge", detail: "web part still to merge" });
    expect(home.cards?.[gate.id]).toEqual({ line: "Checks passed · Codex approved", questions: [] });
    // The sidebar counts it too.
    const shell = bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData;
    expect(shell.counts).toEqual({ development: 1 });
  });

  it("gives Claude's questions on their card, and still answers when GitHub's lists do not", async () => {
    const { deps } = world({ board: [T320(), T310()], pulls: PULLS }, { down: ["api", "site"] });
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    const asking = home.gates.find((each) => each.ticketKey === "ENG-320")!;
    expect(asking).toMatchObject({ kind: "questions", detail: "2 questions from Claude", action: { label: "Answer" } });
    expect(home.cards?.[asking.id]).toEqual({ line: null, questions: ["Which columns?", "Cancelled orders too?"] });
    const merge = home.gates.find((each) => each.ticketKey === "ENG-310")!;
    expect(home.cards?.[merge.id]?.line).toBe("Not fully known: GitHub gave 0 of 2 pull requests just now");
  });

  it("gives the questions of a run that stopped because nobody answered in time, as questions", async () => {
    const LATE_RUN = "dddddddddddd";
    // The worker's words when the wait ran out and Claude Code did not finish as told.
    const late = ticket("ENG-321", "[BE] Export invoices", [
      note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-321-x", runId: LATE_RUN, taskId: TASK_ID }), 30),
      note(
        say.resultComment(claims(LATE_RUN, BACKEND, "ENG-321"), {
          status: "blocked",
          summary: "Nobody answered Claude Code in the time Autopilot waits for a person, so the run stopped with its questions.",
          details: ["Which currency?", "Paid invoices only?"],
        }),
        25,
      ),
    ]);
    const { deps } = world({ board: [late], pulls: PULLS }, {}, [issueOf(late)]);
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    const asking = home.gates.find((each) => each.ticketKey === "ENG-321")!;
    expect(asking).toMatchObject({ kind: "questions", detail: "2 questions from Claude", action: { label: "Answer" } });
    expect(home.cards?.[asking.id]?.questions).toEqual(["Which currency?", "Paid invoices only?"]);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-321"), deps)) as FeatureDetail;
    expect(detail.questions).toEqual(["Which currency?", "Paid invoices only?"]);
    expect(detail.can.answer).toBe(true);
  });

  it("never lets one pull request's state stand for the feature's", async () => {
    const lists = { "api": [openPull(BACKEND, 31, { comments: [codexSays("approve", "Fine.")] })], site: [openPull(WEB, 48, { comments: [codexSays("approve", "Fine.")] })] };
    const { deps, hub, later } = world({ board: [T310()], pulls: PULLS }, { open: lists, down: ["site"] });
    const lineOf = async () => {
      deps.webMemory.home = undefined;
      const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
      return home.cards?.[home.gates.find((each) => each.ticketKey === "ENG-310")!.id]?.line;
    };
    expect(await lineOf()).toBe("Not fully known: GitHub gave 1 of 2 pull requests just now");
    hub.down = [];
    later(31_000);
    expect(await lineOf()).toBe("Checks passed · Codex approved both");
    // A list GitHub did not give again is from before: it does not count as known now.
    hub.down = ["site"];
    later(31_000);
    expect(await lineOf()).toBe("Not fully known: GitHub gave 1 of 2 pull requests just now");
    // Nor do checks it did not give again, in a list that is new.
    hub.down = [];
    hub.checksDown = ["site"];
    later(2 * 60_000 + 1);
    expect(await lineOf()).toBe("Not fully known: GitHub gave 1 of 2 pull requests just now");
  });

  it("gives the sidebar the count of Autopilot's pull requests that wait to be merged", async () => {
    const { deps } = world({ board: [T310(), T616()], pulls: PULLS });
    const shell = bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData;
    expect(shell.counts).toEqual({ development: 2 });
    const quiet = world({ board: [T616()] });
    expect((bodyOf(await http(asApp("GET", "/api/shell"), quiet.deps)) as ShellData).counts).toEqual({});
  });
});

describe("Home's search", () => {
  const find = async (deps: Parameters<typeof http>[1], q: string) => {
    const response = await http(asApp("GET", `/api/search?q=${encodeURIComponent(q)}`), deps);
    expect(response.statusCode, q).toBe(200);
    return (bodyOf(response) as SearchResults).hits.map((hit) => [hit.kind, hit.label, hit.path]);
  };

  it("finds Autopilot's tickets by key or title, and opens them as features", async () => {
    const { deps } = world({ board: [T310(), T616()], pulls: PULLS });
    expect(await find(deps, "eng-310")).toEqual([["ticket", "ENG-310", "/features/ENG-310"]]);
    expect(await find(deps, "notification")).toEqual([["ticket", "ENG-616", "/features/ENG-616"]]);
  });

  it("finds a pull request by number, and a commit by the start of its sha", async () => {
    const { deps } = world(
      { board: [T310()], pulls: PULLS },
      {
        open: { "api": [openPull(BACKEND, 31)] },
        commits: { site: [commit("abcdef0123456789abcdef0123456789abcdef01", "Fix a typo", 5)] },
      },
    );
    expect(await find(deps, "#31")).toEqual([["pull", "#31", "/features/ENG-310"]]);
    expect(await find(deps, "abcdef0")).toEqual([["commit", "abcdef0", null]]);
  });

  it("asks GitHub about a sha once in a few minutes for each repository, a failure included", async () => {
    const { deps, calls, later } = world(
      { board: [T310()], pulls: PULLS },
      { commits: { site: [commit("abcdef0123456789abcdef0123456789abcdef01", "Fix a typo", 5)] }, down: ["app"] },
    );
    const asked = () => calls.filter((call) => call.startsWith("commit abcdef0")).length;
    const [one, two] = await Promise.all([find(deps, "abcdef0"), find(deps, "abcdef0")]);
    expect(one).toEqual([["commit", "abcdef0", null]]);
    expect(two).toEqual(one);
    expect(asked()).toBe(3);
    await find(deps, "abcdef0");
    expect(asked()).toBe(3);
    later(3 * 60_000);
    await find(deps, "abcdef0");
    expect(asked()).toBe(6);
  });

  it("keeps the newest answers about shas, 500 at most, letting the oldest go first", () => {
    expect(SHA_KEPT).toBe(500);
    const kept = new Map<string, number>();
    for (const key of ["a", "b", "c"]) keepNewest(kept, key, 1, 3);
    // Asked again, it is the newest.
    keepNewest(kept, "a", 2, 3);
    keepNewest(kept, "d", 1, 3);
    expect([...kept]).toEqual([["c", 1], ["a", 2], ["d", 1]]);
  });

  it("looks up a few new shas a minute for each person, and past that says to try again shortly", async () => {
    const { deps, calls, later } = world({ web: WEB_FOR_TWO, board: [T310()], pulls: PULLS });
    const lookups = () => calls.filter((call) => call.startsWith("commit ")).length;
    const shaOf = (n: number) => n.toString(16).padStart(7, "a");
    for (let n = 0; n < SHA_LOOKUPS_PER_MINUTE; n++) await find(deps, shaOf(n));
    expect(lookups()).toBe(3 * SHA_LOOKUPS_PER_MINUTE);
    const refused = await http(asApp("GET", `/api/search?q=${shaOf(99)}`), deps);
    expect(refused.statusCode).toBe(429);
    expect(bodyOf(refused)).toEqual({ error: "try again shortly" });
    expect(lookups()).toBe(3 * SHA_LOOKUPS_PER_MINUTE);
    // A sha asked about lately is answered from what was kept, and counts for nothing.
    await find(deps, shaOf(1));
    // Another person has their own few.
    const theirs = await http(
      httpEvent("GET", `/api/search?q=${shaOf(99)}`, "", { origin: ORIGIN, authorization: `Bearer ${OTHER_SESSION}` }),
      deps,
    );
    expect(theirs.statusCode).toBe(200);
    expect(lookups()).toBe(3 * SHA_LOOKUPS_PER_MINUTE + 3);
    later(60_000);
    await find(deps, shaOf(100));
    expect(lookups()).toBe(3 * SHA_LOOKUPS_PER_MINUTE + 6);
  });

  it("asks Linear only for a key it holds nowhere else", async () => {
    // The made-up Linear has ENG-42, which carries no note: it is not one of Autopilot's. It
    // opens on its own page in Autopilot, where it can be sent, and not in Linear.
    const { deps, asked } = world({ board: [T310()], pulls: PULLS });
    expect(await find(deps, "ENG-42")).toEqual([["ticket", "ENG-42", "/run/ENG-42"]]);
    expect(await find(deps, "sections")).toEqual([["ticket", "ENG-310", "/features/ENG-310"]]);
    expect(asked.filter((what) => what.startsWith("linear board"))).toHaveLength(1);
  });

  it("refuses too little or too much to look for", async () => {
    const { deps } = world();
    for (const q of ["", "a", "x".repeat(81)]) {
      const response = await http(asApp("GET", `/api/search?q=${q}`), deps);
      expect(response.statusCode).toBe(400);
      expect(bodyOf(response)).toEqual({ error: "say what to look for" });
    }
  });
});

// --- The fix, explained -----------------------------------------------------------------------

/** What #31 and #48 change, for an explanation: #31 adds a handler and routes to it. */
const EXPLAIN_DIFFS = {
  31: [
    "diff --git a/api/sections.go b/api/sections.go",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/api/sections.go",
    "@@ -0,0 +1,2 @@",
    "+package api",
    "+// Sections.",
    "diff --git a/api/routes.go b/api/routes.go",
    "index 1..2 100644",
    "--- a/api/routes.go",
    "+++ b/api/routes.go",
    "@@ -1,1 +1,1 @@",
    '-r.Get("/old", Old)',
    '+r.Get("/sections", Sections)',
    "",
  ].join("\n"),
  48: [
    "diff --git a/src/home.tsx b/src/home.tsx",
    "index 1..2 100644",
    "--- a/src/home.tsx",
    "+++ b/src/home.tsx",
    "@@ -3,1 +3,1 @@",
    "-  const sections = FIXED;",
    "+  const sections = useSections();",
    "",
  ].join("\n"),
};

const EXPLANATIONS = "/api/features/ENG-310/explanations";
/** Where #31's explanation is kept. */
const KEY_31 = explainKey({ owner: "acme", name: "api" }, 31);
const TICKET_310 = { key: "ENG-310", title: "Dashboard sections", description: "Load the sections from the API." };

/** ENG-310 with #31 and #48 open, each with what it changes. */
const explainWorld = (change: Partial<World> = {}, issue: FeatureIssue = issueOf(T310())) =>
  world({ diffs: EXPLAIN_DIFFS, ...change }, { details: fullPulls() }, [issue]);

/** A person asks Claude to explain a pull request of ENG-310: #31 unless the body says otherwise. */
const askToExplain = (body: unknown = { repo: BACKEND, number: 31 }) => asApp("POST", EXPLANATIONS, body);

/** #31's explanation, as the bucket keeps it. */
const kept31 = (bucket: ReturnType<typeof fakeBucket>) => bucket.kept.get(KEY_31)?.value as ExplainRecord | undefined;

type Launched = { environment: Record<string, string | undefined> };

/** The calls of the task a launch started, with its own token. */
const taskOf =
  (launch: Launched, deps: Parameters<typeof http>[1]) =>
  (route: string, body?: unknown) =>
    http(
      httpEvent("POST", route, body === undefined ? "" : JSON.stringify(body), {
        authorization: `Bearer ${launch.environment.AUTOPILOT_RUN_TOKEN}`,
      }),
      deps,
    );

/** What Claude wrote about #31, as the worker reports it. */
const WRITTEN_31 = {
  status: "ready",
  explanation: {
    problem: "The dashboard showed sections fixed in the app.",
    fix: "A new route gives the sections, and the old one is gone.",
    files: [
      { path: "api/sections.go", note: "The handler that gives the sections." },
      { path: "api/routes.go", note: "Routes /sections to it." },
    ],
    check: ["The order is the API's: check the app does not sort them again."],
  },
};

const shown31 = (change: Partial<PullExplanation> = {}): PullExplanation => ({
  repo: "backend",
  pull: { repo: BACKEND, number: 31, url: pullUrl(BACKEND, 31), state: "open" },
  headSha: sha(31),
  state: "none",
  explanation: null,
  error: null,
  startedAt: null,
  ...change,
});

describe("Feature detail's The fix, explained", () => {
  it("says where each pull request's explanation stands, in the rows' order, and starts nothing", async () => {
    const { deps, launches } = explainWorld();
    const response = await http(asApp("GET", EXPLANATIONS), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      key: "ENG-310",
      pulls: [
        shown31(),
        {
          repo: "web",
          pull: { repo: WEB, number: 48, url: pullUrl(WEB, 48), state: "open" },
          headSha: sha(48),
          state: "none",
          explanation: null,
          error: null,
          startedAt: null,
        },
      ],
      canExplain: true,
      generatedAt: iso(NOW),
    } satisfies FeatureExplanations);
    expect(launches).toEqual([]);

    // With no bucket there is nowhere to keep one, and nothing can be asked for.
    deps.ui.development.writes = null;
    const none = bodyOf(await http(asApp("GET", EXPLANATIONS), deps)) as FeatureExplanations;
    expect([none.canExplain, none.pulls.map((pull) => pull.state)]).toEqual([false, ["none", "none"]]);
    const refused = await http(askToExplain(), deps);
    expect([refused.statusCode, bodyOf(refused)]).toEqual([409, { error: EXPLAIN_NO_BUCKET }]);
    expect(launches).toEqual([]);
  });

  it("starts a task for the pull request named, with a token for it alone, and keeps the ask", async () => {
    const { deps, launches, bucket } = explainWorld();
    const response = await http(askToExplain({ repo: "Acme/API", number: 31 }), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual(shown31({ state: "explaining", startedAt: iso(NOW) }));

    expect(launches).toHaveLength(1);
    const env = launches[0]!.environment;
    expect(env).toMatchObject({ AUTOPILOT_TASK_KIND: "explain", AUTOPILOT_CONTROL_URL: BASE, AUTOPILOT_DEADLINE_MINUTES: "10" });
    const runId = env.AUTOPILOT_RUN_ID;
    expect(runId).toMatch(/^[0-9a-f]{12}$/);
    expect(verifyTaskToken(env.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000)).toEqual({
      v: 1,
      kind: "explain",
      runId,
      repo: BACKEND,
      pull: 31,
      exp: NOW / 1000 + 40 * 60,
    });
    expect(kept31(bucket)).toEqual({
      v: 1,
      repo: BACKEND,
      pull: 31,
      state: "explaining",
      runId,
      by: "octo-cat",
      headSha: sha(31),
      startedAt: NOW,
      taskArn: taskArn(1),
      ticket: TICKET_310,
    });
    expect(noted(deps)).toContain("POST /api/features/:key/explanations | octo-cat asked Claude to explain acme/api#31");

    const page = bodyOf(await http(asApp("GET", EXPLANATIONS), deps)) as FeatureExplanations;
    expect(page.pulls.map((pull) => pull.state)).toEqual(["explaining", "none"]);
  });

  it("starts nothing more while one is under way, nor once the one written is of the head commit", async () => {
    const { deps, launches, bucket, later } = explainWorld();
    const first = bodyOf(await http(askToExplain(), deps));
    later(60_000);
    const second = await http(askToExplain(), deps);
    expect([second.statusCode, bodyOf(second)]).toEqual([200, first]);
    expect(launches).toHaveLength(1);

    const task = taskOf(launches[0]!, deps);
    expect((await task("/runs/input")).statusCode).toBe(200);
    expect(bodyOf(await task("/runs/result", WRITTEN_31))).toEqual({ ok: true });
    const written = await http(askToExplain(), deps);
    expect(written.statusCode).toBe(200);
    expect(bodyOf(written)).toMatchObject({ state: "ready", explanation: { headSha: sha(31) } });
    expect(launches).toHaveLength(1);
    expect(kept31(bucket)!.state).toBe("ready");
  });

  it("starts one task for two presses made at the same moment, and follows another's ask kept meanwhile", async () => {
    const pressed = explainWorld();
    const presses = await Promise.all([http(askToExplain(), pressed.deps), http(askToExplain(), pressed.deps)]);
    expect(presses.map((answer) => [answer.statusCode, (bodyOf(answer) as PullExplanation).state])).toEqual([
      [200, "explaining"],
      [200, "explaining"],
    ]);
    expect(pressed.launches).toHaveLength(1);
    expect(kept31(pressed.bucket)!.runId).toBe(pressed.launches[0]!.environment.AUTOPILOT_RUN_ID);

    // Another's ask is kept between this one's read and its write: this one follows it.
    const late = explainWorld();
    const others: ExplainRecord = {
      v: 1,
      repo: BACKEND,
      pull: 31,
      state: "explaining",
      runId: "abcdefabcdef",
      by: "hubber",
      headSha: sha(31),
      startedAt: NOW - 1_000,
      ticket: TICKET_310,
    };
    late.bucket.hooks.beforePut = (key) => {
      if (key === KEY_31 && !late.bucket.kept.has(KEY_31)) late.bucket.kept.set(KEY_31, { value: others, etag: '"theirs"' });
    };
    const followed = await http(askToExplain(), late.deps);
    expect([followed.statusCode, bodyOf(followed)]).toEqual([200, shown31({ state: "explaining", startedAt: iso(NOW - 1_000) })]);
    expect(late.launches).toEqual([]);
    expect(kept31(late.bucket)).toEqual(others);
  });

  it("starts nothing for a page from before that still asks by itself: the page's read does that now", async () => {
    const { deps, launches, bucket } = explainWorld();
    const answer = await http(askToExplain({ repo: BACKEND, number: 31, byItself: true }), deps);
    expect([answer.statusCode, bodyOf(answer)]).toEqual([200, shown31()]);
    expect(launches).toEqual([]);
    expect(kept31(bucket)).toBeUndefined();
    // Yes or no, and nothing else: read as a press, it could start what only a person may.
    for (const said of ["yes", 1, null]) {
      const refused = await http(askToExplain({ repo: BACKEND, number: 31, byItself: said }), deps);
      expect([refused.statusCode, bodyOf(refused)], String(said)).toEqual([400, { error: "name a pull request" }]);
    }
    expect(launches).toEqual([]);
  });

  it("explains it again once the pull request has new commits, keeping the older one in view meanwhile", async () => {
    const { deps, launches, hub } = explainWorld();
    await http(askToExplain(), deps);
    const task = taskOf(launches[0]!, deps);
    await task("/runs/input");
    await task("/runs/result", WRITTEN_31);

    hub.details["api#31"] = { ...hub.details["api#31"]!, headSha: sha(310) };
    forgetPull(deps, "acme", "api", 31);
    // The page tells it is out of date from the two commits.
    const page = bodyOf(await http(asApp("GET", EXPLANATIONS), deps)) as FeatureExplanations;
    expect(page.pulls[0]).toMatchObject({ headSha: sha(310), state: "ready", explanation: { headSha: sha(31) } });

    const again = await http(askToExplain(), deps);
    expect(again.statusCode).toBe(200);
    expect(bodyOf(again)).toMatchObject({
      headSha: sha(310),
      state: "explaining",
      explanation: { headSha: sha(31), problem: WRITTEN_31.explanation.problem },
    });
    expect(launches).toHaveLength(2);
    expect(launches[1]!.environment.AUTOPILOT_RUN_ID).not.toBe(launches[0]!.environment.AUTOPILOT_RUN_ID);
  });

  it("writes a current one afresh only when a person asks again, never for the page's own ask", async () => {
    const { deps, launches } = explainWorld();
    await http(askToExplain(), deps);
    const task = taskOf(launches[0]!, deps);
    await task("/runs/input");
    await task("/runs/result", WRITTEN_31);

    // A plain click, and the page's own ask, find it written of the head commit: nothing starts.
    expect(bodyOf(await http(askToExplain(), deps))).toMatchObject({ state: "ready" });
    expect(bodyOf(await http(askToExplain({ repo: BACKEND, number: 31, byItself: true, again: true }), deps))).toMatchObject({
      state: "ready",
    });
    expect(launches).toHaveLength(1);

    // Explain again: a new one is asked for, and the one written stays in view meanwhile.
    const again = await http(askToExplain({ repo: BACKEND, number: 31, again: true }), deps);
    expect(bodyOf(again)).toMatchObject({ state: "explaining", explanation: { problem: WRITTEN_31.explanation.problem } });
    expect(launches).toHaveLength(2);
    const refused = await http(askToExplain({ repo: BACKEND, number: 31, again: "yes" }), deps);
    expect([refused.statusCode, bodyOf(refused)]).toEqual([400, { error: "name a pull request" }]);
  });

  it("says why when no agent slot is free, and starts it on a later click", async () => {
    const { deps, launches, bucket, world: made } = explainWorld({ running: 2 });
    const busy = await http(askToExplain(), deps);
    expect([busy.statusCode, bodyOf(busy)]).toEqual([409, { error: "busy", running: 2, limit: 2 }]);
    expect(launches).toEqual([]);
    expect(kept31(bucket)).toMatchObject({ state: "failed", error: "Every agent slot was in use: 2 of 2.", endedAt: NOW });
    const page = bodyOf(await http(asApp("GET", EXPLANATIONS), deps)) as FeatureExplanations;
    expect(page.pulls[0]).toMatchObject({ state: "failed", error: "Every agent slot was in use: 2 of 2." });

    made.running = 1;
    const started = await http(askToExplain(), deps);
    expect([started.statusCode, (bodyOf(started) as PullExplanation).state]).toEqual([200, "explaining"]);
    expect(launches).toHaveLength(1);
  });

  it("names AWS when ECS does not start the task, and the page says so", async () => {
    const { deps, bucket } = explainWorld({ launchError: new Error("ECS is down") });
    const response = await http(askToExplain(), deps);
    expect([response.statusCode, bodyOf(response)]).toEqual([502, { error: "upstream", connector: "AWS" }]);
    expect(kept31(bucket)).toMatchObject({ state: "failed", error: "The task could not be started: AWS did not answer." });
  });

  it("counts a task that stopped without a word as failed, and a click starts another", async () => {
    const { deps, launches, world: made } = explainWorld();
    await http(askToExplain(), deps);
    made.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    const page = bodyOf(await http(asApp("GET", EXPLANATIONS), deps)) as FeatureExplanations;
    expect(page.pulls[0]).toMatchObject({
      state: "failed",
      error: "The task stopped without an explanation: Essential container in task exited",
    });
    const again = await http(askToExplain(), deps);
    expect([again.statusCode, (bodyOf(again) as PullExplanation).state]).toEqual([200, "explaining"]);
    expect(launches).toHaveLength(2);

    // ECS says it runs, but it is long past its time.
    const late = explainWorld();
    await http(askToExplain(), late.deps);
    late.later(EXPLAIN_GIVE_UP_MS + 1);
    const over = bodyOf(await http(asApp("GET", EXPLANATIONS), late.deps)) as FeatureExplanations;
    expect(over.pulls[0]).toMatchObject({ state: "failed", error: "The task stopped without an explanation." });

    // Left by a request that stopped before ECS was asked.
    const lost = explainWorld();
    await lost.bucket.writes.putJsonIf(
      KEY_31,
      {
        v: 1,
        repo: BACKEND,
        pull: 31,
        state: "explaining",
        runId: "abcdefabcdef",
        by: "octo-cat",
        headSha: sha(31),
        startedAt: NOW - 2 * 60_000,
        ticket: TICKET_310,
      } satisfies ExplainRecord,
      { ifNoneMatch: "*" },
    );
    const unstarted = bodyOf(await http(asApp("GET", EXPLANATIONS), lost.deps)) as FeatureExplanations;
    expect(unstarted.pulls[0]).toMatchObject({ state: "failed", error: "The task did not start.", startedAt: iso(NOW - 2 * 60_000) });
  });

  it("refuses what names no pull request of the ticket", async () => {
    const { deps, launches } = explainWorld();
    for (const body of [{}, { repo: "someone/else", number: 31 }, { repo: BACKEND, number: 0 }, { repo: BACKEND, number: "31" }]) {
      const response = await http(askToExplain(body), deps);
      expect([response.statusCode, bodyOf(response)], JSON.stringify(body)).toEqual([400, { error: "name a pull request" }]);
    }
    for (const body of [{ repo: BACKEND, number: 48 }, { repo: MOBILE, number: 31 }]) {
      const response = await http(askToExplain(body), deps);
      expect([response.statusCode, bodyOf(response)], JSON.stringify(body)).toEqual([404, { error: "the ticket has no such pull request" }]);
    }
    const ticket = await http(asApp("POST", "/api/features/ENG-999/explanations", { repo: BACKEND, number: 31 }), deps);
    expect([ticket.statusCode, bodyOf(ticket)]).toEqual([404, { error: "no such ticket" }]);
    const page = await http(asApp("GET", "/api/features/ENG-999/explanations"), deps);
    expect([page.statusCode, bodyOf(page)]).toEqual([404, { error: "no such ticket" }]);
    expect(launches).toEqual([]);
  });

  it("keeps a credential pasted into the ticket from the task", async () => {
    const issue = issueOf(T310(), [], { description: `Load them. Use ghp_${"a".repeat(30)} to read.` });
    const { deps, bucket } = explainWorld({}, issue);
    await http(askToExplain(), deps);
    expect(kept31(bucket)!.ticket.description).toBe("Load them. Use [redacted] to read.");
  });

  it("names AWS when the bucket cannot be read", async () => {
    const { deps, bucket } = explainWorld();
    bucket.writes.getJsonTagged = async () => {
      throw new Error("S3 is down");
    };
    const page = await http(asApp("GET", EXPLANATIONS), deps);
    expect([page.statusCode, bodyOf(page)]).toEqual([502, { error: "upstream", connector: "AWS" }]);
    const ask = await http(askToExplain(), deps);
    expect([ask.statusCode, bodyOf(ask)]).toEqual([502, { error: "upstream", connector: "AWS" }]);
  });

  it("is only for people signed in to the web app", async () => {
    const { deps, launches } = explainWorld();
    expect((await http(httpEvent("GET", EXPLANATIONS, "", { origin: ORIGIN }), deps)).statusCode).toBe(401);
    const post = httpEvent("POST", EXPLANATIONS, JSON.stringify({ repo: BACKEND, number: 31 }), { origin: ORIGIN, "content-type": "application/json" });
    expect((await http(post, deps)).statusCode).toBe(401);
    expect(launches).toEqual([]);
  });
});

describe("The fix, explained, started by the ticket page's own read", () => {
  const PAGE = "/api/features/ENG-310";
  const readPage = async (deps: Parameters<typeof http>[1]) => {
    const response = await http(asApp("GET", PAGE), deps);
    expect(response.statusCode).toBe(200);
    return bodyOf(response) as FeatureDetail;
  };
  const states = (detail: FeatureDetail) => detail.explanations!.pulls.map((pull) => [pull.pull.number, pull.state, pull.waits ?? null]);
  const KEY_48 = explainKey({ owner: "acme", name: "site" }, 48);
  const WRITTEN_48 = {
    status: "ready",
    explanation: { problem: "Home showed fixed sections.", fix: "It reads them.", files: [{ path: "src/home.tsx", note: "Reads them." }], check: [] },
  };

  it("starts the explanation of each pull request that has none, says it is being written, and never waits for it", async () => {
    const { deps, launches, bucket } = explainWorld();
    const stamp = stampStore();
    deps.ui.objects = stamp.objects;
    const detail = await readPage(deps);
    expect(states(detail)).toEqual([
      [31, "explaining", null],
      [48, "explaining", null],
    ]);
    expect(detail.explanations).toMatchObject({ key: "ENG-310", canExplain: true });
    expect(launches.map((each) => each.environment.AUTOPILOT_TASK_KIND)).toEqual(["explain", "explain"]);
    expect(kept31(bucket)).toMatchObject({ state: "explaining", by: AUTO_BY, auto: 1, headSha: sha(31), ticket: TICKET_310, taskArn: taskArn(1) });
    expect(noted(deps)).toContain("GET /api/features/:key | the ticket's page started Claude's explanation of acme/api#31, try 1");
    // Other open pages learn of it.
    expect(stamp.moves()).toBe(1);

    // Read again, by this page or another: the ones under way, and nothing more.
    const again = await readPage(deps);
    expect(states(again)).toEqual(states(detail));
    expect(launches).toHaveLength(2);
    expect(stamp.moves()).toBe(1);
  });

  it("writes each once: once kept, no read writes it again, even when the pull request moves on", async () => {
    const { deps, launches, bucket, hub, later } = explainWorld();
    await readPage(deps);
    for (const [index, written] of [WRITTEN_31, WRITTEN_48].entries()) {
      const task = taskOf(launches[index]!, deps);
      expect((await task("/runs/input")).statusCode).toBe(200);
      expect((await task("/runs/result", written)).statusCode).toBe(200);
    }
    const kept = structuredClone(kept31(bucket));
    later(AUTO_RETRY_MS * 2);
    expect(states(await readPage(deps))).toEqual([
      [31, "ready", null],
      [48, "ready", null],
    ]);

    // A new commit: the page marks the explanation as of an older commit, and nothing starts.
    hub.details["api#31"] = { ...hub.details["api#31"]!, headSha: sha(310) };
    forgetPull(deps, "acme", "api", 31);
    const moved = await readPage(deps);
    expect(moved.explanations!.pulls[0]).toMatchObject({ headSha: sha(310), state: "ready", explanation: { headSha: sha(31) } });
    expect(launches).toHaveLength(2);
    expect(kept31(bucket)).toEqual(kept);

    // A coding run's own, of an older commit, kept before any read: not written again either.
    const ran = explainWorld();
    const own: ExplainRecord = {
      v: 1,
      repo: BACKEND,
      pull: 31,
      state: "ready",
      runId: "abcdefabcdef",
      by: "run abcdefabcdef",
      headSha: sha(3),
      startedAt: NOW - 60_000,
      ticket: TICKET_310,
      explanation: { headSha: sha(3), at: iso(NOW - 60_000), problem: "Before.", fix: "After.", files: [], check: [] },
    };
    ran.bucket.kept.set(KEY_31, { value: own, etag: '"own"' });
    await readPage(ran.deps);
    expect(ran.launches.map((each) => verifyTaskToken(each.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000))).toMatchObject([{ pull: 48 }]);
    expect(kept31(ran.bucket)).toEqual(own);
  });

  it("starts one task for each pull request when two pages read at once, on one copy of the function or two", async () => {
    const one = explainWorld();
    await Promise.all([readPage(one.deps), readPage(one.deps)]);
    expect(one.launches).toHaveLength(2);

    // Another copy: its own memory, the same bucket and ECS.
    const two = explainWorld();
    const other = { ...two.deps, webMemory: emptyWebMemory() };
    const [first, second] = await Promise.all([readPage(two.deps), readPage(other)]);
    expect(two.launches).toHaveLength(2);
    expect(states(first).map(([, state]) => state)).toEqual(["explaining", "explaining"]);
    expect(states(second).map(([, state]) => state)).toEqual(["explaining", "explaining"]);
    const ids = two.launches.map((each) => each.environment.AUTOPILOT_RUN_ID);
    expect([kept31(two.bucket)!.runId, (two.bucket.kept.get(KEY_48)!.value as ExplainRecord).runId].sort()).toEqual([...ids].sort());
  });

  it("explains a merged pull request too, and not one closed without a merge", async () => {
    const { deps, launches, hub } = explainWorld();
    hub.details["api#31"] = { ...hub.details["api#31"]!, state: "merged", mergedAt: at(5), mergedBy: "octo-cat" };
    hub.details["site#48"] = { ...hub.details["site#48"]!, state: "closed", closedAt: at(5) };
    const detail = await readPage(deps);
    expect(states(detail)).toEqual([
      [31, "explaining", null],
      [48, "none", null],
    ]);
    expect(launches.map((each) => verifyTaskToken(each.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000))).toMatchObject([{ pull: 31 }]);
    // A person may still ask for the closed one.
    const pressed = await http(askToExplain({ repo: WEB, number: 48 }), deps);
    expect((bodyOf(pressed) as PullExplanation).state).toBe("explaining");
  });

  it("tries once more after a wait when a try fails, then leaves it to a person's press", async () => {
    const { deps, launches, bucket, later, world: made } = explainWorld();
    await readPage(deps);
    // #48's is written; #31's task stops without a word.
    const web = taskOf(launches[1]!, deps);
    await web("/runs/input");
    await web("/runs/result", WRITTEN_48);
    made.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    const failed = await readPage(deps);
    expect(failed.explanations!.pulls[0]).toMatchObject({
      state: "failed",
      error: "The task stopped without an explanation: Essential container in task exited",
      retryAt: iso(NOW + AUTO_RETRY_MS),
    });
    // Not on every read.
    later(AUTO_RETRY_MS - 1);
    await readPage(deps);
    expect(launches).toHaveLength(2);

    // Once more, after the wait.
    later(AUTO_RETRY_MS + 1);
    const retried = await readPage(deps);
    expect(retried.explanations!.pulls[0]).toMatchObject({ state: "explaining" });
    expect(launches).toHaveLength(3);
    expect(kept31(bucket)).toMatchObject({ auto: 2, by: AUTO_BY });

    // It fails too: never again by itself, however long after.
    const task = taskOf(launches[2]!, deps);
    await task("/runs/input");
    await task("/runs/result", { status: "failed", summary: "Claude Code ran out of time." });
    later(AUTO_RETRY_MS);
    const over = await readPage(deps);
    expect(over.explanations!.pulls[0]).toMatchObject({ state: "failed", error: "Claude Code ran out of time." });
    expect(over.explanations!.pulls[0]!.retryAt).toBeUndefined();
    expect(launches).toHaveLength(3);
    const pressed = await http(askToExplain(), deps);
    expect((bodyOf(pressed) as PullExplanation).state).toBe("explaining");
    expect(launches).toHaveLength(4);

    // A person's ask that failed waits for a person too.
    const theirs = explainWorld({ launchError: new Error("ECS is down") });
    await http(askToExplain(), theirs.deps);
    theirs.world.launchError = undefined;
    theirs.later(AUTO_RETRY_MS * 2);
    await readPage(theirs.deps);
    expect(theirs.launches.map((each) => verifyTaskToken(each.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, (NOW + AUTO_RETRY_MS * 2) / 1000))).toMatchObject([
      { pull: 48 },
    ]);
  });

  it("starts nothing while Autopilot is paused, nor past the agent slots, and the rest follow in turn", async () => {
    const paused = explainWorld();
    paused.config.saved.pause = { paused: true, by: "octo-cat", at: iso(NOW) };
    expect(states(await readPage(paused.deps))).toEqual([
      [31, "none", WAITS_PAUSED],
      [48, "none", WAITS_PAUSED],
    ]);
    expect(paused.launches).toEqual([]);
    expect(paused.bucket.kept.has(KEY_31)).toBe(false);
    paused.config.saved.pause = { paused: false, by: "octo-cat", at: iso(NOW) };
    expect(states(await readPage(paused.deps)).map(([, state]) => state)).toEqual(["explaining", "explaining"]);

    // Every slot in use: nothing is claimed, so nothing counts as a try.
    const full = explainWorld({ running: 2 });
    expect(states(await readPage(full.deps))).toEqual([
      [31, "none", WAITS_BUSY],
      [48, "none", WAITS_BUSY],
    ]);
    expect(full.launches).toEqual([]);
    expect(full.bucket.kept.size).toBe(0);

    // One slot free: the first in the rows' order, then the next once it is written.
    const one = explainWorld({ running: 1 });
    expect(states(await readPage(one.deps))).toEqual([
      [31, "explaining", null],
      [48, "none", WAITS_TURN],
    ]);
    expect(one.launches).toHaveLength(1);
    const task = taskOf(one.launches[0]!, one.deps);
    await task("/runs/input");
    await task("/runs/result", WRITTEN_31);
    expect(states(await readPage(one.deps))).toEqual([
      [31, "ready", null],
      [48, "explaining", null],
    ]);
    expect(one.launches).toHaveLength(2);
  });

  it("starts at most two of a ticket's at once", async () => {
    const { deps, launches, bucket } = explainWorld();
    // One a person asked for is under way: one more may start.
    await http(askToExplain(), deps);
    bucket.kept.delete(KEY_48);
    expect(launches).toHaveLength(1);
    expect(EXPLAIN_AT_ONCE).toBe(2);
    expect(states(await readPage(deps))).toEqual([
      [31, "explaining", null],
      [48, "explaining", null],
    ]);
    expect(launches).toHaveLength(2);
  });

  it("starts none for a ticket's earlier pull requests, sent again: only the ones its rows show", async () => {
    // ENG-634 opened #110 first, which was merged; sent again, it opened #120 on a new branch.
    const notes = [
      note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-634-old", runId: "a1a1a1a1a1a1", taskId: TASK_ID }), 400),
      note(say.resultComment(claims("a1a1a1a1a1a1", BACKEND, "ENG-634"), { status: "pr_opened", summary: "Done.", prUrl: pullUrl(BACKEND, 110), prNumber: 110 }), 300),
      ...upToPull634(),
    ];
    const made = world(
      { diffs: EXPLAIN_DIFFS, pulls: { 110: { ...pullState(BACKEND, 110, "merged"), endedAt: at(200) } } },
      {
        details: {
          "api#110": detailOf(openPull(BACKEND, 110, { branch: "autopilot/eng-634-old" }), { state: "merged", mergedAt: at(200) }),
          "api#120": detailOf(openPull(BACKEND, 120, { branch: BRANCH_634 })),
        },
      },
      [issueOf(T634(notes))],
    );
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-634"), made.deps)) as FeatureDetail;
    expect(detail.repos.map((row) => [row.pull?.number, (row.earlier ?? []).map((pull) => pull.number)])).toEqual([[120, [110]]]);
    expect(detail.explanations!.pulls.map((pull) => [pull.pull.number, pull.state])).toEqual([[120, "explaining"]]);
    expect(made.launches.map((each) => verifyTaskToken(each.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000))).toMatchObject([{ pull: 120 }]);
    // Read again: still nothing for #110.
    await http(asApp("GET", "/api/features/ENG-634"), made.deps);
    expect(made.launches).toHaveLength(1);
  });

  it("starts nothing from any other read: Home, Development's lists, the explanations, the files", async () => {
    const { deps, launches, bucket } = explainWorld();
    for (const path of [
      "/api/home",
      "/api/development/features",
      "/api/development/pulls",
      "/api/development/tickets",
      "/api/development/commits",
      EXPLANATIONS,
      "/api/features/ENG-310/files",
      "/api/features/ENG-310/conflicts",
    ]) {
      await http(asApp("GET", path), deps);
      expect(launches, path).toEqual([]);
    }
    expect(bucket.kept.has(KEY_31)).toBe(false);
  });

  it("serves the page without them when the bucket cannot be read, and says so", async () => {
    const { deps, bucket, launches } = explainWorld();
    bucket.writes.getJsonTagged = async () => {
      throw new Error("S3 is down");
    };
    const detail = await readPage(deps);
    expect(detail.explanations).toBeNull();
    expect(launches).toEqual([]);
    expect(noted(deps).some((line) => line.includes("the explanations could not be read"))).toBe(true);
  });
});

describe("an explain task's calls", () => {
  /** #31's explanation asked for, and the calls of the task it started. */
  async function asked(change: Partial<World> = {}) {
    const made = explainWorld(change);
    expect((await http(askToExplain(), made.deps)).statusCode).toBe(200);
    const launch = made.launches.at(-1)!;
    return { ...made, task: taskOf(launch, made.deps), runId: launch.environment.AUTOPILOT_RUN_ID! };
  }

  it("hands over the ticket, the pull request and its diff, with a token that reads its one repository", async () => {
    const { task, runId, bucket, writeTokens } = await asked();
    const response = await task("/runs/input");
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      repositories: TEST_REPOS,
      kind: "explain",
      runId,
      ticket: TICKET_310,
      repo: { key: "backend", owner: "acme", name: "api", cloneUrl: "https://github.com/acme/api.git" },
      pull: {
        number: 31,
        title: `ENG-310 in ${BACKEND}`,
        body: expect.stringContaining("A new endpoint returns the sections."),
        headSha: sha(31),
        diff: EXPLAIN_DIFFS[31],
        diffCut: false,
        paths: ["api/sections.go", "api/routes.go"],
      },
      github: { token: "token-read", expiresAt: "2030-01-01T00:00:00Z" },
    } satisfies ExplainInput & { repositories: unknown });
    expect(writeTokens()).toEqual([]);
    expect(kept31(bucket)).toMatchObject({ state: "explaining", headSha: sha(31), paths: ["api/sections.go", "api/routes.go"] });
  });

  it("cuts a long diff, keeping every file it changes, and says so when GitHub will not make one", async () => {
    const big = ["diff --git a/api/big.sql b/api/big.sql", "--- a/api/big.sql", "+++ b/api/big.sql", "@@ -1,1 +1,1 @@", "-x", `+${"y".repeat(MAX_EXPLAIN_DIFF)}`].join("\n");
    const long = await asked({ diffs: { ...EXPLAIN_DIFFS, 31: `${big}\n${EXPLAIN_DIFFS[31]}` } });
    const cut = (bodyOf(await long.task("/runs/input")) as ExplainInput).pull;
    expect([cut.diff.length, cut.diffCut, cut.paths]).toEqual([MAX_EXPLAIN_DIFF, true, ["api/big.sql", "api/sections.go", "api/routes.go"]]);

    const huge = await asked();
    huge.world.diffError = new HttpError("GitHub", 406, "Sorry, the diff exceeded the maximum number of lines (20000)");
    const none = (bodyOf(await huge.task("/runs/input")) as ExplainInput).pull;
    expect([none.diff, none.diffCut, none.paths]).toEqual(["", true, []]);
  });

  /** GitHub's stand-in, where a push lands on #31 while its diff is read: its head moves to `to` and its diff to `diff`, `times` times. */
  function pushWhileDiffRead(made: Awaited<ReturnType<typeof asked>>, times: number) {
    const repo = made.deps.repo;
    let pushes = 0;
    made.deps.repo = (token, owner, name) => {
      const real = repo(token, owner, name);
      return {
        ...real,
        pullDiff: async (number) => {
          const diff = await real.pullDiff(number);
          if (number === 31 && pushes < times) {
            pushes += 1;
            const head = sha(310 + pushes);
            made.hub.details["api#31"] = { ...made.hub.details["api#31"]!, headSha: head };
            // A copy: the shared diffs stay as other tests read them.
            made.world.diffs = { ...made.world.diffs, 31: ["diff --git a/api/pushed.go b/api/pushed.go", "--- a/api/pushed.go", "+++ b/api/pushed.go", "@@ -1 +1 @@", "-a", `+${head}`, ""].join("\n") };
          }
          return diff;
        },
      };
    };
  }

  it("hands over one commit's head, paths and diff when a push lands between the reads, and never a mix", async () => {
    const once = await asked();
    pushWhileDiffRead(once, 1);
    const input = bodyOf(await once.task("/runs/input")) as ExplainInput;
    expect(input.pull.headSha).toBe(sha(311));
    expect(input.pull.paths).toEqual(["api/pushed.go"]);
    expect(input.pull.diff).toContain(sha(311));
    expect(kept31(once.bucket)).toMatchObject({ headSha: sha(311), paths: ["api/pushed.go"] });

    // Pushed to on every read: the worker is told to try again, and nothing is kept of it.
    const busy = await asked();
    const before = kept31(busy.bucket);
    pushWhileDiffRead(busy, 100);
    const moving = await busy.task("/runs/input");
    expect([moving.statusCode, bodyOf(moving)]).toEqual([502, { error: "GitHub could not be asked" }]);
    expect(kept31(busy.bucket)).toEqual(before);
  });

  it("keeps what Claude wrote, of the commit it read, naming only the diff's files, once", async () => {
    const { deps, task, bucket, later } = await asked();
    await task("/runs/input");
    later(4 * 60_000);
    const result = {
      status: "ready",
      explanation: {
        problem: `The dashboard showed fixed sections. A token ghp_${"a".repeat(30)} was in the code.`,
        fix: "A new route gives the sections.\r\n\r\nThe app reads them.",
        files: [
          { path: "api/routes.go", note: "Routes /sections\nto it." },
          { path: "api/routes.go", note: "Named twice." },
          { path: "api/elsewhere.go", note: "Not in the diff." },
          { path: "api/sections.go", note: "   " },
          { path: 7, note: "Not a path." },
        ],
        check: ["One", " ", "Two", "Three", "Four", "Five", 6],
      },
    };
    const first = await task("/runs/result", result);
    expect([first.statusCode, bodyOf(first)]).toEqual([200, { ok: true }]);
    const record = kept31(bucket)!;
    expect(record).toMatchObject({ state: "ready", endedAt: NOW + 4 * 60_000 });
    expect(record.paths).toBeUndefined();
    expect(record.explanation).toEqual({
      headSha: sha(31),
      at: iso(NOW + 4 * 60_000),
      problem: "The dashboard showed fixed sections. A token [redacted] was in the code.",
      fix: "A new route gives the sections.\n\nThe app reads them.",
      files: [{ path: "api/routes.go", note: "Routes /sections to it." }],
      check: ["One", "Two", "Three"],
    });
    const page = bodyOf(await http(asApp("GET", EXPLANATIONS), deps)) as FeatureExplanations;
    expect(page.pulls[0]).toEqual(shown31({ state: "ready", explanation: record.explanation!, startedAt: iso(NOW) }));

    // Told again after a lost answer: nothing changes.
    later(60_000);
    const again = await task("/runs/result", { ...result, explanation: { ...result.explanation, problem: "Something else." } });
    expect([again.statusCode, bodyOf(again)]).toEqual([200, { ok: true, repeated: true }]);
    expect(kept31(bucket)!.explanation!.problem).toBe(record.explanation!.problem);
  });

  it("keeps the plain shape: one line, before, what it does now and how it flows, each cleaned", async () => {
    const { task, bucket, later } = await asked();
    await task("/runs/input");
    later(4 * 60_000);
    const answer = await task("/runs/result", {
      status: "ready",
      explanation: {
        summary: "Members see\ntheir own sections.",
        problem: "The dashboard showed the same sections to everyone.",
        now: ["Each member sees their sections.", " ", "The old list is gone.", "Three.", "Four.", "Five.", "Six."],
        flow: `open Home → ask for sections\n\n→ show them ghp_${"a".repeat(30)}\u0007`,
        fix: "Ignored: the plain shape has no paragraph.",
        files: [{ path: "api/routes.go", note: "Routes it." }],
        check: [],
      },
    });
    expect([answer.statusCode, bodyOf(answer)]).toEqual([200, { ok: true }]);
    expect(kept31(bucket)!.explanation).toEqual({
      headSha: sha(31),
      at: iso(NOW + 4 * 60_000),
      summary: "Members see their own sections.",
      problem: "The dashboard showed the same sections to everyone.",
      now: ["Each member sees their sections.", "The old list is gone.", "Three.", "Four.", "Five."],
      flow: "open Home → ask for sections\n→ show them [redacted]",
      files: [{ path: "api/routes.go", note: "Routes it." }],
      check: [],
    });
  });

  it("says why when Claude did not explain it, or what came back cannot be used", async () => {
    const { deps, task, bucket, launches } = await asked();
    await task("/runs/input");
    expect(bodyOf(await task("/runs/result", { status: "failed", summary: "Claude Code ran out of time." }))).toEqual({ ok: true });
    expect(kept31(bucket)).toMatchObject({ state: "failed", error: "Claude Code ran out of time." });

    const shapes: [unknown, string][] = [
      [{ status: "ready" }, "it is not an explanation"],
      [{ status: "ready", explanation: { problem: " ", fix: "A fix.", files: [] } }, "it says not what the change does, or what was wrong"],
      [{ status: "ready", explanation: { problem: "A problem.", fix: "A fix." } }, "it has no list of files"],
    ];
    for (const [body, why] of shapes) {
      expect((await http(askToExplain(), deps)).statusCode).toBe(200);
      const next = taskOf(launches.at(-1)!, deps);
      await next("/runs/input");
      const refused = await next("/runs/result", body);
      expect([refused.statusCode, bodyOf(refused)], why).toEqual([400, { error: why }]);
      expect(kept31(bucket)).toMatchObject({ state: "failed", error: `The explanation came back in a shape that cannot be used: ${why}.` });
    }
  });

  it("changes nothing for a task asked for before the last ask", async () => {
    const { deps, task, bucket, launches, world: made } = await asked();
    made.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    expect((await http(askToExplain(), deps)).statusCode).toBe(200);
    expect(launches).toHaveLength(2);
    const newer = launches[1]!.environment.AUTOPILOT_RUN_ID;

    const input = await task("/runs/input");
    expect([input.statusCode, bodyOf(input)]).toEqual([409, { error: "the explanation is over" }]);
    const result = await task("/runs/result", WRITTEN_31);
    expect([result.statusCode, bodyOf(result)]).toEqual([409, { error: "another explanation was asked for since" }]);
    expect(kept31(bucket)).toMatchObject({ state: "explaining", runId: newer });
  });

  it("says at once when GitHub has no such pull request, and lets the worker try again when GitHub fails", async () => {
    const { task, bucket, hub } = await asked();
    hub.down.push("api");
    const down = await task("/runs/input");
    expect([down.statusCode, bodyOf(down)]).toEqual([502, { error: "GitHub could not be asked" }]);
    expect(kept31(bucket)!.state).toBe("explaining");

    hub.down.length = 0;
    delete hub.details["api#31"];
    const gone = await task("/runs/input");
    expect([gone.statusCode, bodyOf(gone)]).toEqual([409, { error: "GitHub has no such pull request" }]);
    expect(kept31(bucket)).toMatchObject({ state: "failed", error: "The pull request could not be read: GitHub has no such pull request." });
  });

  it("reads the diff with the token for the pull request and its code, and fails at once, saying why, when GitHub refuses it", async () => {
    const { task, bucket, asked: questions, world: made, deps } = await asked();
    // GitHub's own failure may not happen again: the worker tries again, and the explanation stands.
    made.diffError = new HttpError("GitHub", 503, "Service Unavailable");
    const failing = await task("/runs/input");
    expect([failing.statusCode, bodyOf(failing)]).toEqual([502, { error: "GitHub could not be asked" }]);
    expect(kept31(bucket)!.state).toBe("explaining");
    // A refusal is the same the next time. As on 2026-12-11, when the diff was asked for with the
    // token for pull requests alone: the task tried for a minute, then said only "GitHub could not be asked".
    made.diffError = new HttpError("GitHub", 403, '{"message":"Resource not accessible by integration","status":"403"}');
    const refused = await task("/runs/input");
    expect([refused.statusCode, bodyOf(refused)]).toEqual([409, { error: "GitHub refused to give it (403)" }]);
    expect(kept31(bucket)).toMatchObject({ state: "failed", error: "The pull request could not be read: GitHub refused to give it (403)." });
    expect(noted(deps)).toContain(
      'explain input | GitHub refused: GitHub answered 403: {"message":"Resource not accessible by integration","status":"403"}',
    );
    // The pull request itself is read with the token for pull requests, as the page's rows are: only its diff needs the code.
    expect(questions.filter((what) => what.startsWith("github diff"))).toEqual([
      "github diff api#31 with token-review",
      "github diff api#31 with token-review",
    ]);
  });

  it("pushes nothing and keeps no transcript", async () => {
    const { task, bucket } = await asked();
    const token = await task("/runs/token");
    expect([token.statusCode, bodyOf(token)]).toEqual([403, { error: "an explanation pushes nothing" }]);
    const upload = await task("/runs/upload");
    expect([upload.statusCode, bodyOf(upload)]).toEqual([404, { error: "an explanation keeps no transcript" }]);
    expect(kept31(bucket)!.state).toBe("explaining");
  });
});

describe("a coding run's own explanation", () => {
  const RUN = "abab12121212";
  /** The run's call, with its own token: a coding run on ENG-310 in the backend, which opened #31. */
  const asRun = (deps: Parameters<typeof http>[1], body: unknown, change: Partial<RunClaims> = {}) =>
    http(
      httpEvent("POST", "/runs/explanation", typeof body === "string" ? body : JSON.stringify(body), {
        authorization: `Bearer ${signRunToken({ ...claims(RUN, BACKEND, "ENG-310"), ...change } as RunClaims, RUN_KEY)}`,
      }),
      deps,
    );
  /** What the run hands in for #31, at the commit it pushed. */
  const handedIn = (change: Record<string, unknown> = {}) => ({ pull: 31, headSha: sha(31), ...WRITTEN_31, ...change });

  it("keeps what the run wrote, for the commit it pushed, and the page finds it written", async () => {
    const { deps, bucket, launches, calls, tokens, hub, world: made } = explainWorld();
    // GitHub is not asked: neither for the pull request nor for its diff.
    hub.down.push("api");
    made.diffError = new Error("GitHub does not give the diff");
    const response = await asRun(deps, handedIn());
    expect([response.statusCode, bodyOf(response)]).toEqual([200, { ok: true }]);
    expect([calls, tokens, launches]).toEqual([[], [], []]);
    expect(kept31(bucket)).toEqual({
      v: 1,
      repo: BACKEND,
      pull: 31,
      state: "ready",
      runId: RUN,
      by: `run ${RUN}`,
      headSha: sha(31),
      startedAt: NOW,
      endedAt: NOW,
      ticket: { key: "ENG-310", title: "", description: "" },
      explanation: { headSha: sha(31), at: iso(NOW), ...WRITTEN_31.explanation },
    } satisfies ExplainRecord);
    expect(noted(deps)).toContain(
      `POST /runs/explanation | ${BACKEND}#31 at ${sha(31).slice(0, 7)}, by run ${RUN}: the run's explanation is kept, 2 files`,
    );

    // The page reads it as it reads one a person asked for, and a click on it starts nothing.
    hub.down.length = 0;
    made.diffError = undefined;
    const page = bodyOf(await http(asApp("GET", EXPLANATIONS), deps)) as FeatureExplanations;
    expect(page.pulls[0]).toEqual(
      shown31({ state: "ready", explanation: { headSha: sha(31), at: iso(NOW), ...WRITTEN_31.explanation }, startedAt: iso(NOW) }),
    );
    const click = await http(askToExplain(), deps);
    expect([click.statusCode, (bodyOf(click) as PullExplanation).state]).toEqual([200, "ready"]);
    expect(launches).toEqual([]);
  });

  it("cleans and cuts it as an explain task's, and keeps a file once, by a name the page can show", async () => {
    const { deps, bucket } = explainWorld();
    const response = await asRun(
      deps,
      handedIn({
        explanation: {
          problem: `The dashboard showed fixed sections. A token ghp_${"a".repeat(30)} was in the code.`,
          fix: `A new route gives the sections.\r\n\r\nThe app reads them. ${"word ".repeat(400)}`,
          files: [
            { path: "api/routes.go", note: "Routes /sections\nto it." },
            { path: "api/routes.go", note: "Named twice." },
            { path: "api/sections.go", note: "   " },
            { path: "api/odd\nname.go", note: "A name with a line break." },
            { path: `api/${"p".repeat(1_000)}.go`, note: "A name too long to show." },
            { path: 7, note: "Not a path." },
            { path: "web/new file.tsx", note: "The runner's git said the pull request changes it." },
          ],
          check: ["One", " ", "Two", "Three", "Four", "Five", 6],
        },
      }),
    );
    expect(response.statusCode).toBe(200);
    const { explanation } = kept31(bucket)!;
    expect(explanation).toEqual({
      headSha: sha(31),
      at: iso(NOW),
      problem: "The dashboard showed fixed sections. A token [redacted] was in the code.",
      fix: expect.stringMatching(/^A new route gives the sections\.\n\nThe app reads them\. (word )+word…$/),
      files: [
        { path: "api/routes.go", note: "Routes /sections to it." },
        { path: "web/new file.tsx", note: "The runner's git said the pull request changes it." },
      ],
      check: ["One", "Two", "Three"],
    });
    expect(explanation!.fix!.length).toBeLessThanOrEqual(1_500);
  });

  it("says why when the run wrote none: the page says so, keeps an older one in view, and its button starts a task", async () => {
    const { deps, bucket, launches } = explainWorld();
    // An older run's explanation, of an older commit.
    expect((await asRun(deps, handedIn({ headSha: sha(30) }), { runId: "cdcd34343434" })).statusCode).toBe(200);
    const older = kept31(bucket)!.explanation!;

    const response = await asRun(deps, {
      pull: 31,
      headSha: sha(31),
      status: "failed",
      summary: "Claude Code was still working after 10.0 minutes.",
    });
    expect([response.statusCode, bodyOf(response)]).toEqual([200, { ok: true }]);
    expect(kept31(bucket)).toMatchObject({
      state: "failed",
      runId: RUN,
      headSha: sha(31),
      error: "The run did not explain its fix. Claude Code was still working after 10.0 minutes.",
      explanation: older,
    });
    const page = bodyOf(await http(asApp("GET", EXPLANATIONS), deps)) as FeatureExplanations;
    expect(page.pulls[0]).toMatchObject({
      state: "failed",
      error: "The run did not explain its fix. Claude Code was still working after 10.0 minutes.",
      explanation: older,
    });

    // The button, as before: a person asks, and a task explains it.
    const click = await http(askToExplain(), deps);
    expect([click.statusCode, (bodyOf(click) as PullExplanation).state]).toEqual([200, "explaining"]);
    expect(launches).toHaveLength(1);

    // What cannot be used is said the same way, and the run is told.
    const shapeless = await asRun(deps, handedIn({ explanation: { problem: " ", fix: "A fix.", files: [] } }));
    expect([shapeless.statusCode, bodyOf(shapeless)]).toEqual([400, { error: "it says not what the change does, or what was wrong" }]);
    expect(kept31(bucket)).toMatchObject({
      state: "failed",
      error: "The run's explanation came back in a shape that cannot be used: it says not what the change does, or what was wrong.",
      explanation: older,
    });
  });

  it("takes the place of one a person asked for meanwhile, whose task then finds its ask over", async () => {
    const { deps, bucket, launches } = explainWorld();
    expect((await http(askToExplain(), deps)).statusCode).toBe(200);
    const task = taskOf(launches[0]!, deps);
    expect(kept31(bucket)).toMatchObject({ state: "explaining", ticket: TICKET_310 });

    expect((await asRun(deps, handedIn())).statusCode).toBe(200);
    // The ticket's words the ask recorded stay with the record.
    expect(kept31(bucket)).toMatchObject({ state: "ready", runId: RUN, ticket: TICKET_310 });
    const input = await task("/runs/input");
    expect([input.statusCode, bodyOf(input)]).toEqual([409, { error: "the explanation is over" }]);
    const late = await task("/runs/result", { ...WRITTEN_31, explanation: { ...WRITTEN_31.explanation, problem: "The task's own." } });
    expect([late.statusCode, bodyOf(late)]).toEqual([409, { error: "another explanation was asked for since" }]);
    expect(kept31(bucket)!.explanation!.problem).toBe(WRITTEN_31.explanation.problem);

    // Told again after a lost answer, or after a fix moved the pull request on: the newest stands.
    expect((await asRun(deps, handedIn({ headSha: sha(32) }))).statusCode).toBe(200);
    expect(kept31(bucket)).toMatchObject({ state: "ready", headSha: sha(32), explanation: { headSha: sha(32) } });
  });

  it("is a coding run's alone, about the pull request it adds to, and needs somewhere to keep it", async () => {
    const { deps, bucket, launches } = explainWorld();
    const unread: [unknown, string][] = [
      ["{", "the body is not JSON"],
      [[], "the explanation must be an object"],
      [handedIn({ pull: 0 }), "name the pull request"],
      [handedIn({ pull: "31" }), "name the pull request"],
      [handedIn({ headSha: "abc1234" }), "name the commit that was pushed"],
    ];
    for (const [body, why] of unread) {
      const refused = await asRun(deps, body);
      expect([refused.statusCode, bodyOf(refused)], why).toEqual([400, { error: why }]);
    }
    expect(kept31(bucket)).toBeUndefined();

    // A run that adds to a pull request speaks of that one alone.
    const other = await asRun(deps, handedIn({ pull: 32 }), { continues: 31 });
    expect([other.statusCode, bodyOf(other)]).toEqual([403, { error: "this run adds to another pull request" }]);
    expect((await asRun(deps, handedIn(), { continues: 31 })).statusCode).toBe(200);

    // Not a planning run's, and not a task's.
    const plan = signRunToken({ v: 1, kind: "plan", runId: RUN, issueId: "issue-ENG-310", issueKey: "ENG-310", exp: NOW / 1000 + 600 }, RUN_KEY);
    const planned = await http(httpEvent("POST", "/runs/explanation", JSON.stringify(handedIn()), { authorization: `Bearer ${plan}` }), deps);
    expect([planned.statusCode, bodyOf(planned)]).toEqual([403, { error: "only a coding run explains its own fix" }]);
    bucket.kept.delete(KEY_31);
    expect((await http(askToExplain(), deps)).statusCode).toBe(200);
    const asTask = await taskOf(launches.at(-1)!, deps)("/runs/explanation", handedIn());
    expect([asTask.statusCode, bodyOf(asTask)]).toEqual([403, { error: "only a coding run explains its own fix" }]);
    expect((await http(httpEvent("POST", "/runs/explanation", JSON.stringify(handedIn())), deps)).statusCode).toBe(401);

    // With no bucket there is nowhere to keep it; a bucket that fails is the worker's to try again.
    bucket.hooks.beforePut = () => {
      throw new Error("S3 is down");
    };
    const down = await asRun(deps, handedIn());
    expect([down.statusCode, bodyOf(down)]).toEqual([502, { error: "the explanation could not be kept" }]);
    deps.ui.development.writes = null;
    const none = await asRun(deps, handedIn());
    expect([none.statusCode, bodyOf(none)]).toEqual([409, { error: EXPLAIN_NO_BUCKET }]);
  });

  it("moves the change stamp once it is kept, so the ticket's open page shows it without a reload", async () => {
    const { deps } = explainWorld();
    const stamp = stampStore();
    deps.ui.objects = stamp.objects;
    expect((await asRun(deps, handedIn())).statusCode).toBe(200);
    expect(stamp.moves()).toBe(1);
    // One that is refused changed nothing.
    expect((await asRun(deps, "not json")).statusCode).toBe(400);
    expect((await asRun(deps, handedIn({ pull: 32 }), { continues: 31 })).statusCode).toBe(403);
    expect(stamp.moves()).toBe(1);
  });

  it("takes nothing from a run whose ticket says it has ended", async () => {
    const { deps, bucket } = explainWorld();
    await (await deps.linear()).createComment(
      "issue-ENG-310",
      say.resultComment(claims(RUN, BACKEND, "ENG-310"), { status: "pr_opened", summary: "Done.", prUrl: pullUrl(BACKEND, 31), prNumber: 31 }),
    );
    const late = await asRun(deps, handedIn());
    expect([late.statusCode, bodyOf(late)]).toEqual([409, { error: "this run has ended" }]);
    expect(kept31(bucket)).toBeUndefined();
  });
});

// --- A pull request's merge conflicts ---------------------------------------------------------

const CONFLICTS = "/api/features/ENG-310/conflicts";
/** Where the fix of #31's conflicts is kept. */
const KEY_FIX_31 = conflictKey({ owner: "acme", name: "api" }, 31);
const SONNET = { model: "claude-sonnet-5-5", effort: "high" } as const;
const BOTH = { pulls: [{ repo: BACKEND, number: 31, sha: sha(31) }, { repo: WEB, number: 48, sha: sha(48) }] };
const FIX_31 = { repo: BACKEND, number: 31 };
const REST_48 = { repo: WEB, number: 48 };
/** The merge commit a fix pushes to #31's branch. */
const FIX_SHA = sha(3100);

/** ENG-310 ready to merge but for #31, which conflicts with main. */
function conflictPulls(change: Record<string, Partial<PullDetail>> = {}): Record<string, PullDetail> {
  const pulls = readyPulls({ "api#31": { mergeable: false, base: "main" }, "site#48": { base: "main" } });
  for (const [key, more] of Object.entries(change)) pulls[key] = { ...pulls[key]!, ...more };
  return pulls;
}

const conflictWorld = (change: Partial<World> = {}, pulls: Record<string, PullDetail> = conflictPulls(), issue: FeatureIssue = issueOf(T310())) =>
  world(change, { details: pulls }, [issue]);

type Made = ReturnType<typeof conflictWorld>;

/** The fix of #31's conflicts, as the bucket keeps it, and the fixes a merge waits on. */
const keptFix = (bucket: Made["bucket"]) => bucket.kept.get(KEY_FIX_31)?.value as ConflictRecord | undefined;
const waitingOn = (bucket: Made["bucket"]) => (bucket.kept.get(MERGING_KEY)?.value as { waiting?: unknown[] } | undefined)?.waiting ?? [];

/** A person asks for #31's conflicts to be fixed, and nothing more; or presses Merge. */
const askToFix = (body: unknown = { repo: BACKEND, number: 31, sha: sha(31) }) => asApp("POST", CONFLICTS, body);
const pressMerge = (deps: Made["deps"], body: unknown = BOTH) => http(asApp("POST", "/api/features/ENG-310/merge", body), deps);
const conflictsOf = async (deps: Made["deps"]) => bodyOf(await http(asApp("GET", CONFLICTS), deps)) as FeatureConflicts;

/** What the worker reports once its merge commit is on the branch. */
const FIXED_31 = {
  status: "fixed",
  headSha: FIX_SHA,
  baseSha: sha(9),
  summary: "main renamed the handler, and the pull request routed to it. The route now uses the new name.",
  files: [
    { path: "api/routes.go", conflicted: true, note: "Routes /sections to the renamed handler." },
    { path: "api/sections_test.go", conflicted: false, note: "Calls the handler by its new name." },
  ],
  checks: [
    { command: "go build ./...", outcome: "passed", note: "" },
    { command: "go test ./api/...", outcome: "passed", note: "42 tests." },
  ],
};

/** GitHub once the fix is pushed: #31's head is the merge commit, and it no longer conflicts. */
function landed(made: Pick<Made, "hub" | "deps">, change: Partial<PullDetail> = {}): void {
  made.hub.details["api#31"] = { ...made.hub.details["api#31"]!, headSha: FIX_SHA, mergeable: true, ...change };
  forgetPull(made.deps, "acme", "api", 31);
}

const conflict31 = (change: Partial<PullConflict> = {}): PullConflict => ({
  repo: "backend",
  pull: { repo: BACKEND, number: 31, url: pullUrl(BACKEND, 31), state: "open" },
  headSha: sha(31),
  base: "main",
  conflicting: true,
  blocked: null,
  fix: null,
  ...change,
});

const fixing31 = (change: Partial<ConflictFix> = {}): ConflictFix => ({
  state: "fixing",
  by: "octo-cat",
  ...SONNET,
  startedAt: iso(NOW),
  endedAt: null,
  log: "agent-0123abcd",
  fromSha: sha(31),
  result: null,
  error: null,
  merge: null,
  ...change,
});

describe("a pull request's merge conflicts, on Feature detail", () => {
  it("says which pull request conflicts with its base branch, in the rows' order, and starts nothing", async () => {
    const { deps, launches } = conflictWorld();
    const response = await http(asApp("GET", CONFLICTS), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      key: "ENG-310",
      pulls: [
        conflict31(),
        {
          repo: "web",
          pull: { repo: WEB, number: 48, url: pullUrl(WEB, 48), state: "open" },
          headSha: sha(48),
          base: "main",
          conflicting: false,
          blocked: null,
          fix: null,
        },
      ],
      canFix: true,
      generatedAt: iso(NOW),
    } satisfies FeatureConflicts);
    expect(launches).toEqual([]);

    // With no bucket there is nowhere to keep a fix, and none can be asked for.
    deps.ui.development.writes = null;
    const none = await conflictsOf(deps);
    expect([none.canFix, none.pulls.map((pull) => pull.conflicting)]).toEqual([false, [true, false]]);
    const refused = await http(askToFix(), deps);
    expect([refused.statusCode, bodyOf(refused)]).toEqual([409, { error: CONFLICTS_NO_BUCKET }]);
    expect((await http(asApp("GET", "/api/features/ENG-999/conflicts"), deps)).statusCode).toBe(404);
  });

  it("says nothing of a conflict GitHub has not worked out, and why one is not Autopilot's to fix", async () => {
    const pulls = conflictPulls({
      "api#31": { author: { login: "sample-teammate", bot: false } },
      "site#48": { mergeable: null },
    });
    const { deps } = conflictWorld({}, pulls);
    const page = await conflictsOf(deps);
    expect(page.pulls.map((pull) => [pull.conflicting, pull.blocked])).toEqual([
      [true, "Autopilot did not open it: fix its conflicts on GitHub."],
      [null, null],
    ]);
    expect(bodyOf(await http(askToFix(), deps))).toMatchObject({ fix: null, refused: "Autopilot did not open it: fix its conflicts on GitHub." });
  });

  it("starts a task for the pull request named, on Sonnet at high effort unless picked, and keeps the ask", async () => {
    const { deps, launches, bucket } = conflictWorld();
    const response = await http(askToFix({ repo: "Acme/API", number: 31, sha: sha(31) }), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ ...conflict31({ fix: fixing31() }), refused: null });

    expect(launches).toHaveLength(1);
    const env = launches[0]!.environment;
    expect(env).toMatchObject({
      AUTOPILOT_TASK_KIND: "conflicts",
      AUTOPILOT_CONTROL_URL: BASE,
      AUTOPILOT_DEADLINE_MINUTES: "45",
      AUTOPILOT_CLAUDE_MODEL: "claude-sonnet-5-5",
      AUTOPILOT_CLAUDE_EFFORT: "high",
    });
    const runId = env.AUTOPILOT_RUN_ID;
    expect(runId).toMatch(/^[0-9a-f]{12}$/);
    expect(verifyTaskToken(env.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000)).toEqual({
      v: 1,
      kind: "conflicts",
      runId,
      repo: BACKEND,
      pull: 31,
      exp: NOW / 1000 + 75 * 60,
    });
    expect(keptFix(bucket)).toEqual({
      v: 1,
      repo: BACKEND,
      pull: 31,
      state: "fixing",
      runId,
      by: "octo-cat",
      claude: SONNET,
      headSha: sha(31),
      startedAt: NOW,
      taskArn: taskArn(1),
      ticket: TICKET_310,
    });
    // A fix asked for alone has no merge waiting on it.
    expect(waitingOn(bucket)).toEqual([]);
    expect(noted(deps)).toContain("fix conflicts | octo-cat asked Claude to fix the conflicts of acme/api#31");
    expect((await conflictsOf(deps)).pulls[0]).toEqual(conflict31({ fix: fixing31() }));

    // The person's pick goes to the task.
    const picked = conflictWorld();
    await http(askToFix({ repo: BACKEND, number: 31, sha: sha(31), model: "claude-opus-5-5", effort: "max" }), picked.deps);
    expect(picked.launches[0]!.environment).toMatchObject({ AUTOPILOT_CLAUDE_MODEL: "claude-opus-5-5", AUTOPILOT_CLAUDE_EFFORT: "max" });
    expect(keptFix(picked.bucket)!.claude).toEqual({ model: "claude-opus-5-5", effort: "max" });
  });

  it("joins the fix under way on a second press, and starts another once that one stopped", async () => {
    const { deps, launches, bucket, later, world: made } = conflictWorld();
    const first = bodyOf(await http(askToFix(), deps));
    later(60_000);
    const second = await http(askToFix(), deps);
    expect([second.statusCode, bodyOf(second)]).toEqual([200, first]);
    expect(launches).toHaveLength(1);

    // Its task stopped without a word: the page says so, and a press starts afresh.
    made.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    expect((await conflictsOf(deps)).pulls[0]!.fix).toMatchObject({
      state: "failed",
      error: "The task stopped without reporting: Essential container in task exited",
    });
    expect(bodyOf(await http(askToFix(), deps))).toMatchObject({ fix: { state: "fixing" }, refused: null });
    expect(launches).toHaveLength(2);
    expect(keptFix(bucket)!.runId).toBe(launches[1]!.environment.AUTOPILOT_RUN_ID);
  });

  it("starts nothing for a pull request that moved, has no conflict, or whose ticket does not wait on a merge; nor while paused", async () => {
    const { deps, launches, config, hub } = conflictWorld();
    const refusedWith = async (body: unknown) => (bodyOf(await http(askToFix(body), deps)) as { refused: string | null }).refused;
    expect(await refusedWith({ repo: BACKEND, number: 31, sha: sha(7) })).toBe("It changed since this page read it. Look again first.");
    expect(await refusedWith({ repo: WEB, number: 48, sha: sha(48) })).toBe("GitHub says it has no conflicts with its base branch.");
    config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    expect(await refusedWith({ repo: BACKEND, number: 31, sha: sha(31) })).toBe("Autopilot is paused. Resume it to start new work.");
    delete config.saved.pause;

    for (const body of [{}, { repo: BACKEND, number: 31 }, { repo: BACKEND, number: 31, sha: "abc" }, { repo: "example/elsewhere", number: 31, sha: sha(31) }]) {
      const response = await http(askToFix(body), deps);
      expect([response.statusCode, bodyOf(response)]).toEqual([400, { error: "name a pull request" }]);
    }
    const unpicked = await http(askToFix({ repo: BACKEND, number: 31, sha: sha(31), model: "gpt-9" }), deps);
    expect([unpicked.statusCode, bodyOf(unpicked)]).toEqual([400, { error: "pick a model and an effort from the list" }]);
    const elsewhere = await http(askToFix({ repo: BACKEND, number: 99, sha: sha(99) }), deps);
    expect([elsewhere.statusCode, bodyOf(elsewhere)]).toEqual([404, { error: "the ticket has no such pull request" }]);

    // A part closed without merging: the feature cannot be merged here, so nothing is fixed for it either.
    hub.details["site#48"] = { ...hub.details["site#48"]!, state: "closed", closedAt: at(1) };
    forgetPull(deps, "acme", "site", 48);
    expect(await refusedWith({ repo: BACKEND, number: 31, sha: sha(31) })).toBe(
      "web #48 was closed without merging, so the feature cannot be merged here as a whole.",
    );
    expect(launches).toEqual([]);
  });

  it("says why when no agent slot is free, and lets the person try again", async () => {
    const { deps, launches, bucket, world: made } = conflictWorld({ running: 2 });
    const busy = bodyOf(await http(askToFix(), deps)) as { fix: ConflictFix; refused: string };
    expect(busy.refused).toBe("Every agent slot is in use: 2 of 2. Try again when a run ends.");
    expect(busy.fix).toMatchObject({ state: "failed", error: busy.refused, log: null });
    expect(launches).toEqual([]);
    made.running = 0;
    expect(bodyOf(await http(askToFix(), deps))).toMatchObject({ fix: { state: "fixing" }, refused: null });
    expect(launches).toHaveLength(1);
    expect(keptFix(bucket)!.state).toBe("fixing");
  });
});

describe("a conflicts task's calls", () => {
  /** A fix of #31's conflicts asked for, and the calls of the task it started. */
  async function asked(change: Partial<World> = {}, pulls: Record<string, PullDetail> = conflictPulls()) {
    const made = conflictWorld(change, pulls);
    expect(bodyOf(await http(askToFix(), made.deps))).toMatchObject({ refused: null });
    const launch = made.launches.at(-1)!;
    return { ...made, task: taskOf(launch, made.deps), runId: launch.environment.AUTOPILOT_RUN_ID! };
  }

  it("hands over the ticket, the pull request and both branches, with a token that only reads", async () => {
    const { task, runId, bucket, writeTokens } = await asked();
    const response = await task("/runs/input");
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      repositories: TEST_REPOS,
      kind: "conflicts",
      runId,
      ticket: TICKET_310,
      repo: { key: "backend", owner: "acme", name: "api", cloneUrl: "https://github.com/acme/api.git" },
      pull: {
        number: 31,
        title: `ENG-310 in ${BACKEND}`,
        body: expect.stringContaining("A new endpoint returns the sections."),
        branch: "autopilot/eng-310-x",
        base: "main",
        headSha: sha(31),
      },
      github: { token: "token-read", expiresAt: "2030-01-01T00:00:00Z" },
      author: { name: "autopilot[bot]", email: "999+autopilot[bot]@users.noreply.github.com" },
    } satisfies ConflictsInput & { repositories: unknown });
    expect(writeTokens()).toEqual([]);
    expect(keptFix(bucket)).toMatchObject({ state: "fixing", base: "main" });
  });

  it("gives the token that pushes only to the fix asked for last, for that one repository, while it is under way", async () => {
    const { deps, task, tokensFor, launches, world: made } = await asked();
    await task("/runs/input");
    const token = await task("/runs/token");
    expect([token.statusCode, bodyOf(token)]).toEqual([200, { token: "token-write", expiresAt: "2030-01-01T00:00:00Z" }]);
    expect(tokensFor("api").filter((kind) => kind === "write")).toEqual(["write"]);
    expect(tokensFor("site")).not.toContain("write");

    // Once it reported, it gets no more.
    expect(bodyOf(await task("/runs/result", FIXED_31))).toEqual({ ok: true });
    const after = await task("/runs/token");
    expect([after.statusCode, bodyOf(after)]).toEqual([409, { error: "the fix is over" }]);

    // And a task whose ask was replaced gets none at all.
    const replaced = await asked();
    replaced.world.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    expect(bodyOf(await http(askToFix(), replaced.deps))).toMatchObject({ refused: null });
    expect(replaced.launches).toHaveLength(2);
    for (const route of ["/runs/input", "/runs/token"]) {
      const late = await replaced.task(route);
      expect([late.statusCode, bodyOf(late)], route).toEqual([409, { error: "the fix is over" }]);
    }
    const lateResult = await replaced.task("/runs/result", FIXED_31);
    expect([lateResult.statusCode, bodyOf(lateResult)]).toEqual([409, { error: "another fix was asked for since" }]);
    expect(keptFix(replaced.bucket)).toMatchObject({ state: "fixing", runId: replaced.launches[1]!.environment.AUTOPILOT_RUN_ID });
    expect(replaced.writeTokens()).toEqual([]);
    expect([deps, launches, made].length).toBe(3);
  });

  it("keeps what the fix did, cleaned and cut, for the pull request's new head, once", async () => {
    const { deps, task, bucket, later, hub } = await asked();
    await task("/runs/input");
    later(9 * 60_000);
    landed({ hub, deps });
    const report = {
      ...FIXED_31,
      summary: `main renamed the handler.\r\n\r\nA token ghp_${"a".repeat(30)} was in the code.`,
      files: [
        { path: "api/routes.go", conflicted: true, note: "Routes /sections\nto the renamed handler.", took: "branch" },
        { path: "api/routes.go", conflicted: true, note: "Named twice." },
        { path: "api/sections_test.go", conflicted: false, note: "Calls it by its new name.", took: "base" },
        { path: "odd\nname.go", conflicted: true, note: "A name with a line break." },
        { path: 7, conflicted: true, note: "Not a path." },
        { path: "api/old.go", conflicted: true, note: "", took: "removed" },
      ],
      checks: [
        { command: "go build ./...", outcome: "passed", note: "" },
        { command: "go test ./...", outcome: "skipped", note: "Not an outcome." },
        { command: "  ", outcome: "passed", note: "No command." },
        { command: "make e2e", outcome: "not_run", note: "It needs\na device." },
      ],
    };
    const first = await task("/runs/result", report);
    expect([first.statusCode, bodyOf(first)]).toEqual([200, { ok: true }]);
    const record = keptFix(bucket)!;
    expect(record).toMatchObject({ state: "fixed", endedAt: NOW + 9 * 60_000 });
    expect(record.result).toEqual({
      headSha: FIX_SHA,
      base: "main",
      baseSha: sha(9),
      at: iso(NOW + 9 * 60_000),
      summary: "main renamed the handler.\n\nA token [redacted] was in the code.",
      // Those that conflicted first; what git found of a file is kept only for one that conflicted.
      files: [
        { path: "api/routes.go", conflicted: true, note: "Routes /sections to the renamed handler.", took: "branch" },
        { path: "api/old.go", conflicted: true, note: "", took: "removed" },
        { path: "api/sections_test.go", conflicted: false, note: "Calls it by its new name." },
      ],
      checks: [
        { command: "go build ./...", outcome: "passed", note: "" },
        { command: "make e2e", outcome: "not_run", note: "It needs a device." },
      ],
    });
    // The page shows it for the new head, read from GitHub again.
    const page = await conflictsOf(deps);
    expect(page.pulls[0]).toEqual(
      conflict31({
        headSha: FIX_SHA,
        conflicting: false,
        fix: fixing31({ state: "fixed", endedAt: iso(NOW + 9 * 60_000), result: record.result! }),
      }),
    );

    // Told again after a lost answer: nothing changes.
    later(60_000);
    const again = await task("/runs/result", { ...report, summary: "Something else." });
    expect([again.statusCode, bodyOf(again)]).toEqual([200, { ok: true, repeated: true }]);
    expect(keptFix(bucket)!.result!.summary).toBe(record.result!.summary);
  });

  it("says why when nothing was pushed, or when what came back cannot be used", async () => {
    const { deps, task, bucket, launches } = await asked();
    await task("/runs/input");
    expect(bodyOf(await task("/runs/result", { status: "failed", summary: "Conflict markers are still in 1 file: api/routes.go. Nothing was pushed." }))).toEqual({ ok: true });
    expect(keptFix(bucket)).toMatchObject({ state: "failed", error: "Conflict markers are still in 1 file: api/routes.go. Nothing was pushed." });
    expect((await conflictsOf(deps)).pulls[0]!.fix).toMatchObject({ state: "failed", result: null, merge: null });

    const shapes: [unknown, string][] = [
      [{ status: "fixed" }, "it names no commit"],
      [{ status: "done" }, "it is not a fix"],
      [{ ...FIXED_31, baseSha: "main" }, "it names no base commit"],
      [{ ...FIXED_31, files: "api/routes.go" }, "it has no list of files or checks"],
    ];
    for (const [body, why] of shapes) {
      expect(bodyOf(await http(askToFix(), deps))).toMatchObject({ refused: null });
      const next = taskOf(launches.at(-1)!, deps);
      await next("/runs/input");
      const refused = await next("/runs/result", body);
      expect([refused.statusCode, bodyOf(refused)], why).toEqual([400, { error: why }]);
      expect(keptFix(bucket), why).toMatchObject({ state: "failed" });
      expect(keptFix(bucket)!.error, why).toContain(`The fix reported in a shape that cannot be used: ${why}.`);
    }
  });

  it("refuses a pull request that moved, closed or lost its base, and lets the worker try again when GitHub fails", async () => {
    const down = await asked();
    down.hub.down.push("api");
    const failed = await down.task("/runs/input");
    expect([failed.statusCode, bodyOf(failed)]).toEqual([502, { error: "GitHub could not be asked" }]);
    expect(keptFix(down.bucket)!.state).toBe("fixing");

    const cases: [Partial<PullDetail>, string][] = [
      [{ headSha: sha(310) }, "The pull request has new commits since the fix was asked for."],
      [{ state: "closed", closedAt: at(0) }, "It is closed."],
      [{ state: "merged", mergedAt: at(0) }, "It is merged already."],
      [{ base: undefined }, "GitHub did not say which branch the pull request merges into."],
      [{ branch: "feature/by-hand" }, "Its branch is not one of Autopilot's: fix its conflicts on GitHub."],
    ];
    for (const [change, why] of cases) {
      const made = await asked();
      made.hub.details["api#31"] = { ...made.hub.details["api#31"]!, ...change };
      const refused = await made.task("/runs/input");
      expect([refused.statusCode, bodyOf(refused)], why).toEqual([409, { error: why }]);
      expect(keptFix(made.bucket), why).toMatchObject({ state: "failed", error: `Nothing was pushed. ${why}` });
      expect(made.writeTokens(), why).toEqual([]);
    }
  });

  it("keeps no transcript, and is no other task's to call", async () => {
    const { deps, task, launches } = await asked();
    const upload = await task("/runs/upload");
    expect([upload.statusCode, bodyOf(upload)]).toEqual([404, { error: "a fix of conflicts keeps no transcript" }]);
    // An explain task of the same pull request reaches its own record, never the fix's token.
    expect((await http(askToExplain(), deps)).statusCode).toBe(200);
    const explain = taskOf(launches.at(-1)!, deps);
    const token = await explain("/runs/token");
    expect([token.statusCode, bodyOf(token)]).toEqual([403, { error: "an explanation pushes nothing" }]);
  });
});

describe("pressing Merge on a pull request that conflicts", () => {
  const fixingFirst = { merged: [], failed: null, untried: [REST_48], refused: null, fixing: [FIX_31] };

  it("starts the fix with the merge to follow, and merges nothing now", async () => {
    const { deps, launches, bucket, log, writeTokens } = conflictWorld();
    const response = await pressMerge(deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual(fixingFirst);
    expect(log).toEqual([]);
    expect(writeTokens()).toEqual([]);
    expect(launches).toHaveLength(1);
    expect(launches[0]!.environment).toMatchObject({
      AUTOPILOT_TASK_KIND: "conflicts",
      AUTOPILOT_CONTROL_URL: BASE,
      AUTOPILOT_CLAUDE_MODEL: "claude-sonnet-5-5",
      AUTOPILOT_CLAUDE_EFFORT: "high",
    });
    // What the press named is kept with the fix, and the tick knows a merge waits on it.
    expect(keptFix(bucket)).toMatchObject({
      state: "fixing",
      by: "octo-cat",
      headSha: sha(31),
      ticket: TICKET_310,
      merge: { state: "waiting", by: "octo-cat", pulls: BOTH.pulls },
    });
    expect(waitingOn(bucket)).toEqual([{ repo: BACKEND, pull: 31 }]);
    expect((await conflictsOf(deps)).pulls[0]!.fix).toEqual(
      fixing31({ merge: { state: "waiting", note: "Autopilot merges once the conflicts are fixed.", at: null } }),
    );
    expect(noted(deps)).toContain(
      "POST /api/features/ENG-310/merge | octo-cat merged nothing; fixing the conflicts of acme/api#31 first",
    );

    // A second press joins it.
    expect(bodyOf(await pressMerge(deps))).toEqual(fixingFirst);
    expect(launches).toHaveLength(1);
  });

  it("takes the model picked with the press, and makes a fix asked for alone carry the merge", async () => {
    const picked = conflictWorld();
    expect(bodyOf(await pressMerge(picked.deps, { ...BOTH, model: "claude-opus-5-5", effort: "xhigh" }))).toEqual(fixingFirst);
    expect(picked.launches[0]!.environment).toMatchObject({ AUTOPILOT_CLAUDE_MODEL: "claude-opus-5-5", AUTOPILOT_CLAUDE_EFFORT: "xhigh" });
    const unpicked = await pressMerge(picked.deps, { ...BOTH, effort: "extreme" });
    expect([unpicked.statusCode, bodyOf(unpicked)]).toEqual([400, { error: "pick a model and an effort from the list" }]);

    const { deps, launches, bucket } = conflictWorld();
    expect(bodyOf(await http(askToFix(), deps))).toMatchObject({ refused: null });
    expect(keptFix(bucket)!.merge).toBeUndefined();
    expect(bodyOf(await pressMerge(deps))).toEqual(fixingFirst);
    expect(launches).toHaveLength(1);
    expect(keptFix(bucket)).toMatchObject({ state: "fixing", merge: { state: "waiting", by: "octo-cat" } });
    expect(waitingOn(bucket)).toEqual([{ repo: BACKEND, pull: 31 }]);
  });

  it("fixes nothing when another part may not be merged, or when no fix can start", async () => {
    // #48's checks still run: that is said, as before, and nothing is started.
    const running = conflictWorld({}, conflictPulls({ "site#48": { checks: "running", checkList: checkList("running") } }));
    expect(bodyOf(await pressMerge(running.deps))).toEqual({
      merged: [],
      failed: { ...REST_48, reason: "Checks are still running: build." },
      untried: [FIX_31],
      refused: null,
    });
    expect(running.launches).toEqual([]);
    expect(keptFix(running.bucket)).toBeUndefined();

    // Paused: the conflict is said, with why it is not being fixed.
    const paused = conflictWorld();
    paused.config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    expect(bodyOf(await pressMerge(paused.deps))).toEqual({
      merged: [],
      failed: {
        ...FIX_31,
        reason: "It has merge conflicts with its base branch. Autopilot could not start fixing them: Autopilot is paused. Resume it to start new work.",
        conflict: true,
      },
      untried: [REST_48],
      refused: null,
    });
    expect(paused.launches).toEqual([]);
    expect(waitingOn(paused.bucket)).toEqual([]);
  });

  it("starts the fix when GitHub finds the conflict only at the merge itself", async () => {
    // GitHub had not worked out whether #48 merges; #31 is merged, then #48 is refused for its conflicts.
    const pulls = conflictPulls({ "api#31": { mergeable: true }, "site#48": { mergeable: null } });
    const { deps, hub, launches, bucket, log } = conflictWorld({}, pulls);
    hub.outcomes["site#48"] = { merged: false, why: "not_mergeable", message: "Pull Request has merge conflicts" };
    expect(bodyOf(await pressMerge(deps))).toEqual({ merged: [FIX_31], failed: null, untried: [], refused: null, fixing: [REST_48] });
    expect(log).toEqual([`merge api#31 at ${sha(31)} with token-write`, `merge site#48 at ${sha(48)} with token-write`]);
    expect(launches).toHaveLength(1);
    expect(launches[0]!.environment.AUTOPILOT_TASK_KIND).toBe("conflicts");
    const kept = bucket.kept.get(conflictKey({ owner: "acme", name: "site" }, 48))?.value as ConflictRecord;
    expect(kept).toMatchObject({ state: "fixing", repo: WEB, pull: 48, headSha: sha(48), merge: { state: "waiting" } });
    expect(waitingOn(bucket)).toEqual([{ repo: WEB, pull: 48 }]);
  });

  it("only says the conflict, and fixes nothing, for a merge that is not a person's press", async () => {
    const { deps, launches, log } = conflictWorld();
    const response = await mergeFeature("ENG-310", BOTH, "the tick", deps);
    expect(bodyOf(response)).toEqual({
      merged: [],
      failed: { ...FIX_31, reason: "It has merge conflicts with its base branch.", conflict: true },
      untried: [REST_48],
      refused: null,
    });
    expect(launches).toEqual([]);
    expect(log).toEqual([]);
  });
});

describe("pressing Merge while a fix asked for alone is at work", () => {
  const joined = { merged: [], failed: null, untried: [REST_48], refused: null, fixing: [FIX_31] };
  const detailOf = async (deps: Made["deps"]) => bodyOf(await http(asApp("GET", "/api/features/ENG-310"), deps)) as FeatureDetail;
  /** "Fix conflicts" pressed on #31, and its task started: no merge follows it yet. */
  async function fixingAlone(pulls: Record<string, PullDetail> = conflictPulls()) {
    const made = conflictWorld({}, pulls);
    expect(bodyOf(await http(askToFix(), made.deps))).toMatchObject({ fix: { state: "fixing" }, refused: null });
    expect(keptFix(made.bucket)!.merge).toBeUndefined();
    return made;
  }
  const followed = (made: Made) => {
    // The fix's task alone: the ticket's page also starts the explanation of each pull request.
    expect(made.launches.filter((each) => each.environment.AUTOPILOT_TASK_KIND !== "explain")).toHaveLength(1);
    expect(made.log).toEqual([]);
    expect(keptFix(made.bucket)).toMatchObject({ state: "fixing", merge: { state: "waiting", by: "octo-cat" } });
    expect(waitingOn(made.bucket)).toEqual([{ repo: BACKEND, pull: 31 }]);
  };

  it("joins it at the commit the page read, GitHub saying it conflicts there, a few seconds on", async () => {
    const made = await fixingAlone();
    made.later(20_000);
    expect(bodyOf(await pressMerge(made.deps))).toEqual(joined);
    followed(made);
  });

  it("joins it once the fix has pushed its commit but has not reported yet, whichever commit the page read", async () => {
    const made = await fixingAlone();
    landed(made, { checks: "running", checkList: checkList("running") });
    // The page still lists #31, at the commit it reads now, so a press can be made.
    const merge = (await detailOf(made.deps)).can.merge;
    expect(merge.map((pull) => [pull.number, pull.sha])).toEqual([
      [31, FIX_SHA],
      [48, sha(48)],
    ]);
    expect(bodyOf(await pressMerge(made.deps))).toEqual(joined);
    followed(made);

    const again = await fixingAlone();
    landed(again);
    const fresh = { pulls: [{ repo: BACKEND, number: 31, sha: FIX_SHA }, { repo: WEB, number: 48, sha: sha(48) }] };
    expect(bodyOf(await pressMerge(again.deps, fresh))).toEqual(joined);
    followed(again);
  });

  it("joins it while GitHub has not worked out whether the pull request merges", async () => {
    const made = await fixingAlone();
    made.hub.details["api#31"] = { ...made.hub.details["api#31"]!, mergeable: null };
    forgetPull(made.deps, "acme", "api", 31);
    expect(bodyOf(await pressMerge(made.deps))).toEqual(joined);
    followed(made);
  });

  it("keeps the pull request on offer to merge the whole time the fix is at work, without the checks of the commit it replaces", async () => {
    const made = await fixingAlone(
      conflictPulls({ "api#31": { mergeable: false, base: "main", checks: "failed", checkList: checkList("failed") } }),
    );
    const before = (await detailOf(made.deps)).can;
    expect(before.mergeWait).toBeNull();
    expect(before.merge[0]).toMatchObject({ repo: BACKEND, number: 31, sha: sha(31) });
    expect(before.merge[0]!.failedChecks).toBeUndefined();
    // Pushed, its checks to come: still on offer.
    landed(made, { checks: "none", checkList: [] });
    const after = (await detailOf(made.deps)).can;
    expect(after.mergeWait).toBeNull();
    expect(after.merge[0]).toMatchObject({ repo: BACKEND, number: 31, sha: FIX_SHA });
  });

  it("is still refused for a pull request that changed, when no fix is at work", async () => {
    const { deps, launches } = conflictWorld();
    const moved = { pulls: [{ repo: BACKEND, number: 31, sha: sha(7) }, { repo: WEB, number: 48, sha: sha(48) }] };
    expect(bodyOf(await pressMerge(deps, moved))).toEqual({
      merged: [],
      failed: { ...FIX_31, reason: "It changed since this page read it. Look again before merging." },
      untried: [REST_48],
      refused: null,
    });
    expect(launches).toEqual([]);
  });
});

describe("the merge that follows a fix, on the minute's tick", () => {
  /** Merge pressed on ENG-310 while #31 conflicts, and the calls of the fix's task. */
  async function pressed(change: Partial<World> = {}, pulls: Record<string, PullDetail> = conflictPulls()) {
    const made = conflictWorld(change, pulls);
    expect(bodyOf(await pressMerge(made.deps))).toMatchObject({ fixing: [FIX_31] });
    return { ...made, task: taskOf(made.launches.at(-1)!, made.deps) };
  }
  /** The same, with the fix pushed and reported. */
  async function fixed(report: unknown = FIXED_31, github: Partial<PullDetail> = {}) {
    const made = await pressed();
    await made.task("/runs/input");
    await made.task("/runs/token");
    landed(made, github);
    expect(bodyOf(await made.task("/runs/result", report))).toEqual({ ok: true });
    made.log.length = 0;
    return made;
  }
  const MERGES = [`merge api#31 at ${FIX_SHA} with token-write`, `merge site#48 at ${sha(48)} with token-write`];

  it("merges every part once the fix is on the branch and its checks have passed, with nobody looking", async () => {
    const made = await pressed();
    // While Claude works there is nothing to merge.
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(made.log).toEqual([]);
    await made.task("/runs/input");
    await made.task("/runs/token");
    landed(made);
    await made.task("/runs/result", FIXED_31);
    made.deps.webMemory.home = { at: NOW, data: {} as HomeScreen };

    expect(await tick(made.deps)).toEqual({ outcome: "tick: merged api#31 after its conflicts were fixed" });
    // The fix's commit for #31, and #48 as the press named it: through the same checks as a press.
    expect(made.log).toEqual(MERGES);
    expect(keptFix(made.bucket)!.merge).toMatchObject({ state: "merged", by: "octo-cat", at: NOW });
    expect(waitingOn(made.bucket)).toEqual([]);
    expect(made.deps.webMemory.home).toBeUndefined();
    expect(noted(made.deps)).toContain("merge after a fix | merged api#31 after its conflicts were fixed");
    expect((await conflictsOf(made.deps)).pulls[0]!.fix!.merge).toEqual({ state: "merged", note: null, at: iso(NOW) });

    // Nothing is left for the next minute.
    made.log.length = 0;
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(made.log).toEqual([]);
  });

  it("finds a fix's task by its run when the task's id was not kept, and does not take it for one that never started", async () => {
    const made = conflictWorld();
    let refused = false;
    made.bucket.hooks.beforePut = (key, value) => {
      if (refused || key !== KEY_FIX_31 || (value as ConflictRecord).taskArn === undefined) return;
      refused = true;
      throw new Error("S3 answered 503: Slow Down");
    };
    expect(bodyOf(await http(askToFix(), made.deps))).toMatchObject({ fix: { state: "fixing" }, refused: null });
    expect(refused).toBe(true);
    const runId = keptFix(made.bucket)!.runId;
    expect(keptFix(made.bucket)!.taskArn).toBeUndefined();
    made.later(2 * 60_000);
    made.world.recentTasks = [{ taskId: "0123abcd0123abcd0123abcd0123abcd", startedBy: "autopilot/task-conflicts", lastStatus: "RUNNING", runId }];
    await tick(made.deps);
    expect(keptFix(made.bucket)).toMatchObject({ state: "fixing" });
    // Once it stopped without a word, it is said so.
    made.world.recentTasks = [{ ...made.world.recentTasks[0]!, lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" }];
    await tick(made.deps);
    expect(keptFix(made.bucket)).toMatchObject({ state: "failed", error: "The task stopped without reporting: Essential container in task exited" });
  });

  it("names the merge again once its fix is kept, though a tick took the name off before the fix was there", async () => {
    const made = conflictWorld();
    let dropped = false;
    made.bucket.hooks.beforePut = (key, value) => {
      // The fix is about to be kept: a tick read the list just before, found no fix behind the
      // name, and took it off.
      if (dropped || key !== KEY_FIX_31 || (value as ConflictRecord).merge?.state !== "waiting") return;
      dropped = true;
      made.bucket.kept.delete(MERGING_KEY);
    };
    expect(bodyOf(await pressMerge(made.deps))).toMatchObject({ fixing: [FIX_31] });
    expect(keptFix(made.bucket)!.merge).toMatchObject({ state: "waiting" });
    expect(waitingOn(made.bucket)).toEqual([{ repo: BACKEND, pull: 31 }]);
  });

  it("puts a waiting merge back on the list when naming it again failed, and merges without a press", async () => {
    const made = conflictWorld();
    let dropped = false;
    let refused = 0;
    made.bucket.hooks.beforePut = (key, value) => {
      // As in the test above, a tick took the name off just before the fix was kept; and then
      // the bucket would not take the name again, nor on the first tick after.
      if (!dropped && key === KEY_FIX_31 && (value as ConflictRecord).merge?.state === "waiting") {
        dropped = true;
        made.bucket.kept.delete(MERGING_KEY);
        return;
      }
      if (dropped && key === MERGING_KEY && refused < 2) {
        refused++;
        throw new Error("S3 answered 503: Slow Down");
      }
    };
    expect(bodyOf(await pressMerge(made.deps))).toMatchObject({ fixing: [FIX_31] });
    expect(waitingOn(made.bucket)).toEqual([]);
    const task = taskOf(made.launches.at(-1)!, made.deps);
    await task("/runs/input");
    await task("/runs/token");
    landed(made);
    await task("/runs/result", FIXED_31);
    expect(keptFix(made.bucket)!.merge).toMatchObject({ state: "waiting" });

    // The first tick cannot write the name either; the next puts it back, and the one after merges.
    await tick(made.deps);
    expect(refused).toBe(2);
    await tick(made.deps);
    expect(waitingOn(made.bucket)).toEqual([{ repo: BACKEND, pull: 31 }]);
    expect((await tick(made.deps)).outcome).toBe("tick: merged api#31 after its conflicts were fixed");
    expect(keptFix(made.bucket)!.merge).toMatchObject({ state: "merged" });
  });

  it("keeps the name of a merge pressed again while the tick took the one before off its list", async () => {
    const made = await pressed();
    await made.task("/runs/input");
    await made.task("/runs/token");
    landed(made);
    await made.task("/runs/result", FIXED_31);
    // As the tick takes the merged fix off its list, Merge is pressed on #31 again: its new fix,
    // whose merge waits, is kept, under the name already on the list.
    let pressedAgain = false;
    made.bucket.hooks.beforePut = (key) => {
      if (key !== MERGING_KEY || pressedAgain) return;
      pressedAgain = true;
      const now = keptFix(made.bucket)!;
      made.bucket.kept.set(KEY_FIX_31, {
        value: { ...now, runId: "0123456789ab", state: "fixing", result: undefined, merge: { state: "waiting", by: "octo-cat", pulls: BOTH.pulls } },
        etag: '"again"',
      });
    };
    expect((await tick(made.deps)).outcome).toBe("tick: merged api#31 after its conflicts were fixed");
    expect(pressedAgain).toBe(true);
    expect(waitingOn(made.bucket)).toEqual([{ repo: BACKEND, pull: 31 }]);
  });

  it("waits while the fix's commit has checks still to come, and merges when they have passed", async () => {
    const made = await fixed(FIXED_31, { checks: "running", checkList: checkList("running") });
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(made.log).toEqual([]);
    expect(keptFix(made.bucket)!.merge).toMatchObject({
      state: "waiting",
      note: "api #31, on the fix's commit: Checks are still running: build.",
    });
    expect(waitingOn(made.bucket)).toEqual([{ repo: BACKEND, pull: 31 }]);
    expect((await conflictsOf(made.deps)).pulls[0]!.fix!.merge).toEqual({
      state: "waiting",
      note: "api #31, on the fix's commit: Checks are still running: build.",
      at: null,
    });

    // A commit this new may have checks that have not started: it waits too.
    landed(made, { checks: "passed", checkList: checkList("passed") });
    made.hub.committed[FIX_SHA] = at(1);
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(keptFix(made.bucket)!.merge!.note).toBe(
      "api #31: Its checks may still be starting: the last commit is under 2 minutes old.",
    );
    expect(made.log).toEqual([]);

    made.hub.committed[FIX_SHA] = at(5);
    expect(await tick(made.deps)).toEqual({ outcome: "tick: merged api#31 after its conflicts were fixed" });
    expect(made.log).toEqual(MERGES);
  });

  it("waits while GitHub does not show the fix's commit, while it does not answer, and while Autopilot is paused", async () => {
    const made = await fixed();
    // GitHub answers from before the push.
    made.hub.details["api#31"] = { ...made.hub.details["api#31"]!, headSha: sha(31), mergeable: false };
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(keptFix(made.bucket)!.merge!.note).toBe("api #31: GitHub does not show the fix's commit yet.");
    // The page does not take that old answer for a conflict that came back.
    expect((await conflictsOf(made.deps)).pulls[0]).toMatchObject({ headSha: sha(31), conflicting: null, fix: { state: "fixed" } });

    landed(made);
    made.hub.down.push("api");
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(keptFix(made.bucket)!.merge).toMatchObject({ state: "waiting", note: "GitHub could not be asked about every part just now." });
    made.hub.down.length = 0;

    made.config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(keptFix(made.bucket)!.merge).toMatchObject({ state: "waiting", note: "Autopilot is paused." });
    expect(made.log).toEqual([]);

    delete made.config.saved.pause;
    expect((await tick(made.deps)).outcome).toBe("tick: merged api#31 after its conflicts were fixed");
  });

  it("stops, merging nothing, when a check fails on the fix's commit or the fix's own checks did not pass", async () => {
    const red = await fixed(FIXED_31, { checks: "failed", checkList: checkList("failed") });
    const why = "api #31, on the fix's commit: A check failed: test.";
    expect(await tick(red.deps)).toEqual({ outcome: `tick: api#31 was not merged after its fix: ${why}` });
    expect(red.log).toEqual([]);
    expect(keptFix(red.bucket)!.merge).toMatchObject({ state: "stopped", note: why, at: NOW });
    expect(waitingOn(red.bucket)).toEqual([]);
    expect((await conflictsOf(red.deps)).pulls[0]!.fix).toMatchObject({ state: "fixed", merge: { state: "stopped", note: why } });
    // It is not looked at again.
    expect(await tick(red.deps)).toEqual({ outcome: "tick" });

    const broke = await fixed({ ...FIXED_31, checks: [{ command: "go test ./...", outcome: "failed", note: "2 tests fail." }, FIXED_31.checks[0]] });
    await tick(broke.deps);
    expect(keptFix(broke.bucket)!.merge).toMatchObject({
      state: "stopped",
      note: "A check the fix ran did not pass (go test ./...). Look at the fix, then press Merge.",
    });

    const untested = await fixed({ ...FIXED_31, checks: [{ command: "go test ./...", outcome: "not_run", note: "No database here." }] });
    await tick(untested.deps);
    expect(keptFix(untested.bucket)!.merge).toMatchObject({
      state: "stopped",
      note: "The conflicts are fixed, but nothing could be built or tested after. Look at the fix, then press Merge.",
    });
    expect([...broke.log, ...untested.log]).toEqual([]);
  });

  it("stops when the pull request moved on, conflicts again, or the ticket no longer waits on a merge", async () => {
    const moved = await fixed();
    landed(moved, { headSha: sha(3200) });
    await tick(moved.deps);
    expect(keptFix(moved.bucket)!.merge).toMatchObject({
      state: "stopped",
      note: "api #31 has new commits since its conflicts were fixed. Look again, then press Merge.",
    });

    const again = await fixed();
    landed(again, { mergeable: false });
    await tick(again.deps);
    expect(keptFix(again.bucket)!.merge).toMatchObject({
      state: "stopped",
      note: "api #31 conflicts with its base branch again: the branch moved on while the fix was checked. Press Merge to fix it again.",
    });
    // A conflict that came back is not fixed again without a press.
    expect(again.launches).toHaveLength(1);

    const closed = await fixed();
    closed.hub.details["site#48"] = { ...closed.hub.details["site#48"]!, state: "closed", closedAt: at(0) };
    await tick(closed.deps);
    expect(keptFix(closed.bucket)!.merge).toMatchObject({
      state: "stopped",
      note: "web #48 was closed without merging, so the feature cannot be merged here as a whole.",
    });
    expect([...moved.log, ...again.log, ...closed.log]).toEqual([]);
  });

  it("stops when the fix pushed nothing, whether its task said so or stopped without a word", async () => {
    const said = await pressed();
    await said.task("/runs/input");
    await said.task("/runs/result", { status: "failed", summary: "Claude could not put the two sides together, so nothing was pushed." });
    expect(keptFix(said.bucket)).toMatchObject({
      state: "failed",
      merge: { state: "stopped", note: "The conflicts were not fixed, so nothing was merged." },
    });
    expect(await tick(said.deps)).toEqual({ outcome: "tick" });
    expect(waitingOn(said.bucket)).toEqual([]);

    const silent = await pressed();
    silent.world.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    expect((await conflictsOf(silent.deps)).pulls[0]!.fix).toMatchObject({
      state: "failed",
      merge: { state: "stopped", note: "The conflicts were not fixed, so nothing was merged." },
    });
    expect(await tick(silent.deps)).toEqual({ outcome: "tick: the fix of api#31 stopped, so nothing was merged" });
    expect(keptFix(silent.bucket)).toMatchObject({
      state: "failed",
      error: "The task stopped without reporting: Essential container in task exited",
      merge: { state: "stopped" },
    });
    expect(waitingOn(silent.bucket)).toEqual([]);
    expect([...said.log, ...silent.log]).toEqual([]);
  });

  it("gives up an hour after the fix when the checks never come, and says what it waited on", async () => {
    const made = await fixed(FIXED_31, { checks: "running", checkList: checkList("running") });
    await tick(made.deps);
    made.later(MERGE_GIVE_UP_MS + 60_000);
    await tick(made.deps);
    expect(keptFix(made.bucket)!.merge).toMatchObject({
      state: "stopped",
      note: "It was not merged within an hour of the fix. api #31, on the fix's commit: Checks are still running: build.",
    });
    expect(waitingOn(made.bucket)).toEqual([]);
    expect(made.log).toEqual([]);
  });

  it("merges what is left when another part was merged by hand meanwhile, and says so when this one was", async () => {
    const other = await fixed();
    other.hub.details["site#48"] = { ...other.hub.details["site#48"]!, state: "merged", mergedAt: at(0), mergedBy: "octo-cat" };
    expect((await tick(other.deps)).outcome).toBe("tick: merged api#31 after its conflicts were fixed");
    expect(other.log).toEqual([MERGES[0]]);

    const mine = await fixed();
    mine.hub.details["api#31"] = { ...mine.hub.details["api#31"]!, state: "merged", mergedAt: at(0), mergedBy: "octo-cat" };
    await tick(mine.deps);
    expect(keptFix(mine.bucket)!.merge).toMatchObject({ state: "merged", note: "It was merged meanwhile." });
    expect(mine.log).toEqual([]);
  });

  it("moves the change stamp at each step a screen shows, and not while the merge waits with nothing new to say", async () => {
    // The steps happen with nobody pressing anything: an open page learns of them by the stamp.
    const made = await pressed();
    const stamp = stampStore();
    made.deps.ui.objects = stamp.objects;
    // Claude is still at work: the tick changes nothing.
    await tick(made.deps);
    expect(stamp.moves()).toBe(0);
    // The fix's task is up, then says it is done: the card's steps move on.
    await made.task("/runs/input");
    expect(stamp.moves()).toBe(1);
    await made.task("/runs/token");
    expect(stamp.moves()).toBe(1);
    landed(made, { checks: "running", checkList: checkList("running") });
    await made.task("/runs/result", FIXED_31);
    expect(stamp.moves()).toBe(2);
    // Its checks still run: the merge waits, and the card says what on, once.
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(keptFix(made.bucket)!.merge!.note).toMatch(/Checks are still running/);
    expect(stamp.moves()).toBe(3);
    // While nothing new is said, no screen has anything new to show.
    expect(await tick(made.deps)).toEqual({ outcome: "tick" });
    expect(stamp.moves()).toBe(3);
    // They passed: the tick merges, and says so.
    landed(made, { checks: "passed", checkList: checkList("passed") });
    expect((await tick(made.deps)).outcome).toBe("tick: merged api#31 after its conflicts were fixed");
    expect(stamp.moves()).toBe(4);
    // Nothing waits any more.
    await tick(made.deps);
    expect(stamp.moves()).toBe(4);

    // A merge that stops is said too.
    const red = await fixed(FIXED_31, { checks: "failed", checkList: checkList("failed") });
    const told = stampStore();
    red.deps.ui.objects = told.objects;
    expect((await tick(red.deps)).outcome).toMatch(/^tick: api#31 was not merged after its fix: /);
    expect(told.moves()).toBe(1);
  });

  it("moves the change stamp when a fix ends however it ends, so Home shows it within seconds", async () => {
    // Started by the press: the person's action moves it, once.
    const made = await pressed();
    const stamp = stampStore();
    made.deps.ui.objects = stamp.objects;
    // A report the function cannot use ends the fix all the same, though the worker is refused.
    await made.task("/runs/input");
    const before = stamp.moves();
    const bad = await made.task("/runs/result", { status: "fixed" });
    expect(bad.statusCode).toBe(400);
    expect(keptFix(made.bucket)!.state).toBe("failed");
    expect(stamp.moves()).toBe(before + 1);

    // A task that stopped without a word: the tick says the fix failed, with nobody looking.
    const silent = await pressed();
    const ticked = stampStore();
    silent.deps.ui.objects = ticked.objects;
    silent.world.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    expect((await tick(silent.deps)).outcome).toBe("tick: the fix of api#31 stopped, so nothing was merged");
    expect(ticked.moves()).toBe(1);

    // A page's read finds it failed before the tick, and writes nothing: no move until the tick's.
    const read = await pressed();
    const looked = stampStore();
    read.deps.ui.objects = looked.objects;
    read.world.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    expect((await conflictsOf(read.deps)).pulls[0]!.fix).toMatchObject({ state: "failed" });
    expect(looked.moves()).toBe(0);
  });

  it("never fails nor holds up the fix's report when the stamp cannot be moved", async () => {
    const made = await pressed();
    made.deps.ui.objects = {
      ...stampStore().objects,
      putJson: async () => {
        throw new Error("S3 is down");
      },
    };
    await made.task("/runs/input");
    landed(made);
    expect(bodyOf(await made.task("/runs/result", FIXED_31))).toEqual({ ok: true });
    expect(keptFix(made.bucket)!.state).toBe("fixed");
  });
});

describe("a ticket whose pull request's merge conflicts are being fixed, wherever its status shows", () => {
  /** ENG-310 on Home, on Development and on its page: #31 conflicts, #48 is ready. */
  function fixWorld() {
    const states: Record<number, PullState> = { 31: pullState(BACKEND, 31), 48: pullState(WEB, 48) };
    const made = world(
      { board: [T310()], pulls: states },
      { open: { "api": [openPull(BACKEND, 31)], site: [openPull(WEB, 48)] }, details: conflictPulls() },
      [issueOf(T310())],
    );
    // Every read of the bucket a Home answer makes.
    const reads: string[] = [];
    const get = made.bucket.writes.getJsonTagged;
    made.bucket.writes.getJsonTagged = async (key, options) => {
      reads.push(key);
      return await get(key, options);
    };
    // The fix's task: the ticket's page also starts the explanation of each pull request.
    return { ...made, states, reads, task: () => taskOf(made.launches.filter((each) => each.environment.AUTOPILOT_TASK_KIND === "conflicts").at(-1)!, made.deps) };
  }
  type Fix = ReturnType<typeof fixWorld>;

  /** Home as the person sees it: the ticket's row, its card, the counts, and what Home read of the bucket. */
  async function seen(made: Fix) {
    made.deps.webMemory.home = undefined;
    made.reads.length = 0;
    const home = bodyOf(await http(asApp("GET", "/api/home"), made.deps)) as HomeScreen;
    const reads = [...made.reads];
    const shell = bodyOf(await http(asApp("GET", "/api/shell"), made.deps)) as ShellData;
    const features = bodyOf(await http(asApp("GET", "/api/development/features"), made.deps)) as FeaturesPage;
    const feature = features.features.find((row) => row.key === "ENG-310")!;
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-310"), made.deps)) as FeatureDetail;
    return {
      row: home.tickets.find((row) => row.key === "ENG-310")!,
      gates: home.gates.map((gate) => `${gate.kind}: ${gate.detail}`),
      working: home.pipeline.find((each) => each.status === "agent_working")!.count,
      needsYou: shell.needsYou,
      counts: shell.counts,
      reads,
      feature: { status: feature.status, parts: feature.parts.map((part) => `${part.repo}: ${part.stage}`), next: feature.next, line: feature.conflicts?.line },
      detail: { status: detail.status, line: detail.conflicts?.line, stages: detail.repos.map((each) => each.stage) },
    };
  }
  const FIXING = "Fixing merge conflicts in api #31";
  const READY = "ready_to_merge: Pull request #31 in api is open: 1 of 2 for this ticket. Merge them in this order.";

  it("takes the ticket out of Needs you while Claude fixes it and while its merge waits, and Merged once it is in", async () => {
    const made = fixWorld();
    const before = await seen(made);
    expect(before).toMatchObject({ gates: [READY], needsYou: 1, counts: { development: 2 }, working: 0 });
    // No fix under way: one read of the bucket, the list of fixes; and the day's first Home reads
    // Insights' daily lines once, to keep its numbers (insights-days.ts), and its ticket rows
    // once in five minutes, for tickets over without a merge (insights-rows.ts); and once a
    // minute who sent the unassigned tickets, whose they are by the one rule (team/mine.ts).
    expect(before.reads).toEqual([FIXES_KEY, INSIGHTS_DAYS_KEY, INSIGHTS_TICKETS_KEY, INSIGHTS_TICKETS_KEY]);

    expect(bodyOf(await pressMerge(made.deps))).toMatchObject({ fixing: [FIX_31] });
    const fixing = await seen(made);
    expect(fixing).toMatchObject({
      row: { status: "agent_working", actor: "agent", conflicts: { state: "fixing", repo: BACKEND, number: 31, line: FIXING, at: iso(NOW) } },
      gates: [],
      working: 1,
      needsYou: 0,
      counts: {},
      feature: { status: "agent_working", parts: ["backend: fixing_conflicts", "web: ready_to_merge"], next: { kind: "open", label: "Follow the fix" }, line: FIXING },
      detail: { status: "agent_working", line: FIXING, stages: ["fixing_conflicts", "ready_to_merge"] },
    });
    // The list, and the fix it names as under way.
    expect(fixing.reads).toEqual([FIXES_KEY, KEY_FIX_31]);

    const task = made.task();
    await task("/runs/input");
    await task("/runs/token");
    landed(made, { checks: "running", checkList: checkList("running") });
    await task("/runs/result", FIXED_31);
    expect(await seen(made)).toMatchObject({
      row: { status: "agent_working", conflicts: { state: "merging", line: "Merging api #31 once its checks pass" } },
      gates: [],
      needsYou: 0,
      feature: { parts: ["backend: merging", "web: ready_to_merge"] },
      detail: { status: "agent_working", line: "Merging api #31 once its checks pass" },
    });

    landed(made, { checks: "passed", checkList: checkList("passed") });
    expect((await tick(made.deps)).outcome).toBe("tick: merged api#31 after its conflicts were fixed");
    made.states[31] = pullState(BACKEND, 31, "merged");
    made.states[48] = pullState(WEB, 48, "merged");
    const merged = await seen(made);
    expect(merged.row).toMatchObject({ status: "merged" });
    expect(merged.row.conflicts).toBeUndefined();
    expect(merged).toMatchObject({ gates: [], needsYou: 0, working: 0 });
    // Over: one read again.
    expect(merged.reads).toEqual([FIXES_KEY]);
  });

  it("gives the ticket back to the person once a fix asked for alone is pushed", async () => {
    const made = fixWorld();
    expect(bodyOf(await http(askToFix(), made.deps))).toMatchObject({ refused: null });
    expect(await seen(made)).toMatchObject({ row: { status: "agent_working", conflicts: { line: FIXING } }, gates: [], needsYou: 0 });

    const task = made.task();
    await task("/runs/input");
    await task("/runs/token");
    landed(made);
    await task("/runs/result", FIXED_31);
    const fixed = await seen(made);
    const line = "Conflicts fixed in api #31. Review and merge.";
    expect(fixed).toMatchObject({
      row: { status: "needs_you", conflicts: { state: "fixed", line } },
      gates: [`ready_to_merge: ${line}`],
      needsYou: 1,
      feature: { status: "needs_you", line },
      detail: { status: "needs_you", line },
    });
    expect(fixed.reads).toEqual([FIXES_KEY]);
  });

  it("gives it back with the reason when the fix failed, was refused, or its task was lost", async () => {
    const said = fixWorld();
    await pressMerge(said.deps);
    await said.task()("/runs/input");
    await said.task()("/runs/result", { status: "failed", summary: "Claude could not put the two sides together, so nothing was pushed." });
    expect(await seen(said)).toMatchObject({
      row: { status: "needs_you", conflicts: { state: "failed", line: "The conflicts in api #31 were not fixed. Claude could not put the two sides together, so nothing was pushed." } },
      gates: ["ready_to_merge: The conflicts in api #31 were not fixed. Claude could not put the two sides together, so nothing was pushed."],
      needsYou: 1,
    });

    // Refused by the function: GitHub does not say what it merges into.
    const refused = fixWorld();
    refused.hub.details["api#31"] = { ...refused.hub.details["api#31"]!, base: undefined } as PullDetail;
    await http(askToFix(), refused.deps);
    await refused.task()("/runs/input");
    expect((await seen(refused)).row).toMatchObject({
      status: "needs_you",
      conflicts: { state: "failed", line: "The conflicts in api #31 were not fixed. Nothing was pushed. GitHub did not say which branch the pull request merges into." },
    });

    // The task stopped without a word: not working for ever. The page's own rule says it failed,
    // before anything writes it down, and the tick then does.
    const lost = fixWorld();
    await http(askToFix(), lost.deps);
    lost.world.taskStates[taskArn(1)] = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    const why = "The conflicts in api #31 were not fixed. The task stopped without reporting: Essential container in task exited.";
    expect(await seen(lost)).toMatchObject({ row: { status: "needs_you", conflicts: { state: "failed", line: why } }, needsYou: 1 });
    expect((await tick(lost.deps)).outcome).toBe("tick: the fix of api#31 stopped without reporting");
    expect(keptFix(lost.bucket)).toMatchObject({ state: "failed", error: "The task stopped without reporting: Essential container in task exited" });
    const settled = await seen(lost);
    expect(settled).toMatchObject({ row: { status: "needs_you", conflicts: { line: why } }, gates: [`ready_to_merge: ${why}`] });
    expect(settled.reads).toEqual([FIXES_KEY]);
  });

  it("gives it back with the reason when the merge after the fix stopped", async () => {
    const made = fixWorld();
    await pressMerge(made.deps);
    const task = made.task();
    await task("/runs/input");
    await task("/runs/token");
    landed(made, { checks: "failed", checkList: checkList("failed") });
    await task("/runs/result", FIXED_31);
    await tick(made.deps);
    const line = "api #31 was not merged after its conflicts were fixed. api #31, on the fix's commit: A check failed: test.";
    expect(await seen(made)).toMatchObject({
      row: { status: "needs_you", conflicts: { state: "stopped", line } },
      gates: [`ready_to_merge: ${line}`],
      needsYou: 1,
      feature: { status: "needs_you", next: { kind: "merge" } },
    });
  });

  it("is working while any one of its pull requests is being fixed, and lets an old fix's word go once the ticket moved on", async () => {
    const made = fixWorld();
    // #48's fix, under way: its task runs.
    const target = { owner: "acme", name: "site" };
    const record: ConflictRecord = {
      v: 1,
      repo: WEB,
      pull: 48,
      state: "fixing",
      runId: "0a0b0c0d0e0f",
      by: "octo-cat",
      claude: SONNET,
      headSha: sha(48),
      startedAt: NOW,
      taskArn: taskArn(9),
      ticket: TICKET_310,
    };
    made.bucket.kept.set(conflictKey(target, 48), { value: record, etag: '"w1"' });
    made.bucket.kept.set(FIXES_KEY, {
      value: { v: 1, fixes: [{ repo: WEB, pull: 48, ticket: "ENG-310", runId: record.runId, state: "fixing", startedAt: NOW }] },
      etag: '"w2"',
    });
    const shown = await seen(made);
    expect(shown).toMatchObject({
      row: { status: "agent_working", conflicts: { repo: WEB, number: 48, line: "Fixing merge conflicts in site #48" } },
      gates: [],
      needsYou: 0,
      feature: { parts: ["backend: ready_to_merge", "web: fixing_conflicts"] },
    });

    // A fix that ended before the ticket last moved is not its word any more.
    made.bucket.kept.set(FIXES_KEY, {
      value: { v: 1, fixes: [{ repo: WEB, pull: 48, ticket: "ENG-310", runId: record.runId, state: "fixed", startedAt: NOW - 3 * 3_600_000, endedAt: NOW - 2 * 3_600_000 }] },
      etag: '"w3"',
    });
    const old = await seen(made);
    expect(old.row.conflicts).toBeUndefined();
    expect(old).toMatchObject({ gates: [READY], needsYou: 1 });
  });
});

describe("a ticket held for the tickets that block it", () => {
  /** ENG-640: sent half an hour ago, no run yet, held for ENG-633 (held.ts). */
  const T640 = (): BoardIssue => ({ ...ticket("ENG-640", "[BE] Export orders to CSV", []), updatedAt: at(30) });
  const heldFor640 = (change: Record<string, unknown> = {}) => ({
    v: 1,
    tickets: [
      {
        issueId: "issue-ENG-640",
        key: "ENG-640",
        title: "[BE] Export orders to CSV",
        url: "https://linear.app/acme/issue/ENG-640/some-title",
        since: at(30),
        start: { kind: "start", baseUrl: BASE },
        blockers: [
          { id: "issue-ENG-633", key: "ENG-633", title: "[BE] Add the orders tables", url: "https://linear.app/acme/issue/ENG-633/x", waits: "merge" },
        ],
        turn: null,
        ...change,
      },
    ],
  });
  const WORD = {
    blockers: [{ key: "ENG-633", title: "[BE] Add the orders tables", url: "https://linear.app/acme/issue/ENG-633/x", waits: "merge" }],
    circle: null,
    turn: null,
    since: at(30),
  };
  const holding = (deps: Parameters<typeof http>[1], record: unknown = heldFor640()) => {
    (deps.ui.ops.writes as unknown as { saved: Map<string, unknown> }).saved.set(HELD_KEY, record);
  };

  it("shows on Home as held with what it waits for, and asks nobody anything", async () => {
    const without = world({ board: [T640()] });
    const before = bodyOf(await http(asApp("GET", "/api/home"), without.deps)) as HomeScreen;
    // Without the hold, a ticket nothing started on after half an hour waits on a person.
    expect(before.gates.map((gate) => gate.ticketKey)).toEqual(["ENG-640"]);

    const { deps } = world({ board: [T640()] });
    holding(deps);
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    expect(home.tickets.find((row) => row.key === "ENG-640")).toMatchObject({ status: "queued", actor: "agent", held: WORD });
    expect(home.gates).toEqual([]);
    expect((bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData).counts).toEqual({});
  });

  it("is listed in Development as held, leading to its page", async () => {
    const { deps } = world({ board: [T640()] });
    holding(deps);
    const page = bodyOf(await http(asApp("GET", "/api/development/features"), deps)) as FeaturesPage;
    expect(page.features.find((row) => row.key === "ENG-640")).toMatchObject({
      status: "queued",
      next: { kind: "open", label: "See what it waits for" },
      held: WORD,
    });
  });

  it("says on its page what it waits for, offers no Try again, and shows a circle", async () => {
    const { deps } = world({ board: [T640()] }, {}, [issueOf(T640())]);
    holding(deps);
    const detail = bodyOf(await http(asApp("GET", "/api/features/ENG-640"), deps)) as FeatureDetail;
    expect(detail).toMatchObject({ status: "queued", held: WORD, stopped: null });
    expect(detail.can).toMatchObject({ retry: false });
    // Its repository's row says Held, as the rest of the page does.
    expect(detail.repos.map((repo) => repo.stage)).toEqual(detail.repos.map(() => "held"));
    expect(detail.repos.length).toBeGreaterThan(0);

    // ENG-633 waits for ENG-640 in turn: neither starts by itself, and the page says so.
    const circle = heldFor640();
    circle.tickets.push({
      ...circle.tickets[0]!,
      issueId: "issue-ENG-633",
      key: "ENG-633",
      blockers: [{ id: "issue-ENG-640", key: "ENG-640", title: "x", url: "https://linear.app/acme/issue/ENG-640/x", waits: "merge" }],
    });
    holding(deps, circle);
    const again = bodyOf(await http(asApp("GET", "/api/features/ENG-640"), deps)) as FeatureDetail;
    expect(again.held?.circle).toEqual(["ENG-640", "ENG-633"]);
  });

  it("is not held once it was let go", async () => {
    const { deps } = world({ board: [T640()] });
    holding(deps, heldFor640({ released: { at: at(1), why: "ENG-633 merged", by: null, claim: "c" } }));
    const home = bodyOf(await http(asApp("GET", "/api/home"), deps)) as HomeScreen;
    expect(home.tickets.find((row) => row.key === "ENG-640")?.held).toBeUndefined();
  });
});
