import { LaunchConflict, type TaskState, type TaskSummary } from "@autopilot/connectors/aws";
import type { GitHubPerson, MergedPull, PullState } from "@autopilot/connectors/github";
import { HttpError } from "@autopilot/connectors/http";
import type { BlockingIssue, BoardIssue, BoardNote, LinearIssue, OpenIssue } from "@autopilot/connectors/linear";
import type { WebSetting } from "../src/config";
import { handle } from "../src/handler";
import type { HttpResponse } from "../src/http";
import {
  emptyWebMemory,
  type Deps,
  type NextJob,
  type StartJob,
  type WatchJob,
} from "../src/ports";
import { recentDecisions } from "../src/recent";
import { memoryConfigStore, type ConfigStore } from "../src/store";
import { isBucketKey } from "@autopilot/core";
import type { SeenRepository } from "@autopilot/core/security";
import type { OpsPort, TaggedObjects } from "../src/web/ops/port";
import type { SecurityObjects, SecurityPort } from "../src/web/security/port";
import type { OwnTokenSecrets, TeamPort } from "../src/web/team/port";
import type { OrgAccess, OrgMember } from "@autopilot/connectors/github";
import type { LinearTeamPerson } from "@autopilot/connectors/linear";

/**
 * The world the control function's tests run in: a function wired to fakes of Linear,
 * GitHub, ECS and Secrets Manager, and what those fakes were asked to do.
 */

export const CLIENT_ID = "Iv23liTestClientId";
/** The stand-in's tokens that may read a pull request's diff: those for contents and pull requests both. */
const DIFF_TOKENS: readonly string[] = ["token-review", "token-write"];
export const WEBHOOK_SECRET = "linear-webhook-signing-secret";
export const RUN_KEY = "k".repeat(40);
export const HOST = "abc123xyz.lambda-url.us-east-1.on.aws";
export const BASE = `https://${HOST}`;
export const NOW = 1_800_000_000_000;
export const TASK_ARN = "arn:aws:ecs:us-east-1:111111111111:task/acme-production/0123abcd";
/** The ARN of the nth task the stand-in for ECS starts, counted from 1. */
export const taskArn = (nth: number) => (nth === 1 ? TASK_ARN : `${TASK_ARN}-${nth}`);
export const REPO = "acme/site";
export const BRANCH = "autopilot/eng-42-replace-manifest-placeholders";

export const ISSUE_ID = "issue-uuid-1";
export const ISSUE: LinearIssue = {
  id: ISSUE_ID,
  identifier: "ENG-42",
  title: "[FE-web] Replace manifest placeholders",
  description: "Change short_name and name.",
  url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
  teamKey: "ENG",
  labels: [
    { id: "label-auto", name: "Autopilot" },
    { id: "label-bug", name: "Bug" },
  ],
};

export interface World {
  issue: LinearIssue | null;
  running: number;
  tasksForIssue: string[];
  installationId: number | null;
  branchExists: boolean;
  /** How ECS describes a task. Null: it does not know the task (yet). */
  taskState: TaskState | null;
  /** How ECS describes one task in particular, by task ARN, where that differs. */
  taskStates: Record<string, TaskState | null>;
  /** Client tokens ECS refuses without naming a task: it holds them, and for no task. */
  heldForNoTask: string[];
  recentTasks: TaskSummary[];
  launchError?: Error;
  describeError?: Error;
  secretsError?: Error;
  /** Linear refuses to list the ticket's comments. */
  commentsError?: Error;
  /** The web app's settings. Off unless a test turns them on. */
  web: WebSetting;
  /** The GitHub App's client secret, once it has been stored. */
  clientSecret?: string;
  /** What Linear answers when Home asks for the labelled tickets. */
  board: BoardIssue[];
  boardError?: Error;
  /** Every note of a ticket, by the ticket's id, for a ticket that has more than the board brings. */
  allNotes: Record<string, BoardNote[]>;
  /**
   * ECS lists a task only a moment after it was started. Until this many launches have been
   * asked for, none of them is answered: so requests that overlap all get past the checks
   * that come before a launch, as they can in life.
   */
  launchesAtOnce?: number;
  /** How each pull request stands, by number. One that is not here does not exist. */
  pulls: Record<number, PullState>;
  pullError?: Error;
  /** What each pull request changes, by number. One that is not here has no diff to give. */
  diffs: Record<number, string>;
  diffError?: Error;
  /** Repositories the GitHub App is not installed on, by name. */
  notInstalledOn: string[];
  /** Branches that exist already, as "<repository name>:<branch>". */
  branches: string[];
  /** The run each task was started for, by task ARN. */
  taskRuns: Record<string, string>;
  /** Who GitHub says is signing in. Null when it does not accept the code. */
  person: GitHubPerson | null;
  /** What Linear answers when Home asks for the team's open tickets. */
  open: OpenIssue[];
  openMore?: boolean;
  openError?: Error;
  /** The team has no label named autopilot. */
  noLabel?: boolean;
  /** How many pull requests are open, by repository name. */
  openPulls: Record<string, number>;
  /** Pull requests that were merged, by repository name. */
  merged: Record<string, MergedPull[]>;
  /** GitHub refuses to list pull requests. */
  listError?: Error;
  /** GitHub has more open, or more merged, pull requests than are read. */
  pullsMore?: boolean;
  mergedMore?: boolean;
  /** GitHub left some of a repository's files out of its list. */
  truncated?: boolean;
  /** Each repository's files on its default branch, by name: the text of each, by path. */
  files: Record<string, Record<string, string>>;
  /** GitHub refuses to list a repository's files. */
  treeError?: Error;
  /** ECS refuses to answer. */
  ecsError?: Error;
  /** The tickets Linear has as blocking each ticket, by the blocked ticket's id. */
  blockedBy: Record<string, BlockingIssue[]>;
  /** Linear refuses to say what blocks a ticket. */
  blockedByError?: Error;
  /** How many times a held ticket was looked at in Linear (ticketBlocks). */
  linearCalls?: number;
  /** Tickets besides `issue`, by id: Linear gives each by its own id. */
  others: Record<string, LinearIssue>;
  /** The key's own comments on tickets besides `issue`, by id. What is posted on one is added here. */
  notesOf: Record<string, string[]>;
}

/**
 * A port no test here has faked: anything asked of it fails, naming what was asked. An area's
 * own tests put their fake in its place.
 */
export function unfaked<T extends object>(area: string): T {
  return new Proxy({} as T, {
    get: (_target, name) => {
      // Not a promise: `await deps.ui.runs` must not call `then`.
      if (name === "then") return undefined;
      return () => {
        throw new Error(`The ${area} port's ${String(name)} is not faked in this test`);
      };
    },
  });
}

/**
 * The bucket's conditional writes, in memory: a value's ETag is its JSON. As the store does, a
 * write turned down counts as done when the key holds what was written.
 */
/**
 * The real object store refuses a key that is not one of the bucket's (isBucketKey in core), so
 * the stores the tests use refuse it the same way: a key built from a branch or a repository
 * that the bucket would not take fails here, and not first in production.
 */
export function checkedKey(key: string): string {
  if (!isBucketKey(key)) throw new Error(`Not a key Autopilot uses: ${key}`);
  return key;
}

export function taggedObjects(saved: Map<string, unknown> = new Map()): TaggedObjects & { saved: Map<string, unknown> } {
  const tagOf = (value: unknown) => JSON.stringify(value);
  return {
    saved,
    getJsonTagged: async (key) => {
      checkedKey(key);
      const value = saved.get(key);
      return value === undefined ? null : { value: structuredClone(value), etag: tagOf(value) };
    },
    putJsonIf: async (key, value, condition) => {
      checkedKey(key);
      const there = saved.get(key);
      const holds = "ifNoneMatch" in condition ? there === undefined : there !== undefined && tagOf(there) === condition.ifMatch;
      if (!holds) return there !== undefined && tagOf(there) === tagOf(value) ? tagOf(there) : null;
      saved.set(key, structuredClone(value));
      return tagOf(value);
    },
  };
}

/**
 * The bucket as Security uses it, in memory, on the same map as taggedObjects: what a worker
 * uploaded is a string at its key, and every address is the key's own, so a test can tell
 * which object was signed.
 */
export function securityObjects(saved: Map<string, unknown> = new Map()): SecurityObjects & { saved: Map<string, unknown> } {
  const textOf = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
  return {
    ...taggedObjects(saved),
    getBytes: async (key, maxBytes) => {
      checkedKey(key);
      const value = saved.get(key);
      if (value === undefined) return null;
      const bytes = Buffer.from(textOf(value), "utf8");
      if (bytes.length > maxBytes) throw new Error(`${key} is larger than Autopilot reads`);
      return new Uint8Array(bytes);
    },
    sizeOf: async (key) => {
      checkedKey(key);
      const value = saved.get(key);
      return value === undefined ? null : Buffer.byteLength(textOf(value), "utf8");
    },
    putJson: async (key, value) => {
      saved.set(checkedKey(key), structuredClone(value));
    },
    uploadUrl: async (key, _contentType, seconds, exact) =>
      `https://bucket.test/${checkedKey(key)}?put=${seconds}${exact ? `&bytes=${exact.bytes}` : ""}`,
    downloadUrl: async (key, seconds) => `https://bucket.test/${checkedKey(key)}?get=${seconds}`,
  };
}

/**
 * Security's port over a bucket (or none), with a GitHub App that sees the repositories given.
 * Nothing reads GitHub's alerts or a branch's head unless a test says what they are.
 */
export function securityPortWith(
  objects: SecurityObjects | null,
  repositories: SeenRepository[] = [],
  change: Partial<SecurityPort> = {},
): SecurityPort {
  let made = 0;
  return {
    objects,
    repositories: async () => ({ repositories: structuredClone(repositories), more: false }),
    head: async () => {
      throw new Error("The security port's head is not faked in this test");
    },
    alerts: async () => {
      throw new Error("The security port's alerts is not faked in this test");
    },
    // Not random: each call gives the next of a fixed row, so a test can name what was made.
    randomHex: (bytes) => (++made).toString(16).padStart(2, "0").repeat(bytes),
    memory: {},
    ...change,
  };
}

/** The ops port with only its bucket writes faked: a stopped run's ending is claimed with them (restart.ts). */
function opsWithWrites(writes: TaggedObjects): OpsPort {
  const rest = unfaked<OpsPort>("ops");
  return new Proxy(rest, { get: (target, name) => (name === "writes" ? writes : Reflect.get(target, name)) });
}

export function setup(change: Partial<World> = {}) {
  const world: World = {
    issue: structuredClone(ISSUE),
    running: 0,
    tasksForIssue: [],
    installationId: 77,
    branchExists: false,
    taskState: { lastStatus: "RUNNING" },
    taskStates: {},
    heldForNoTask: [],
    recentTasks: [],
    web: { state: "off" },
    board: [],
    allNotes: {},
    pulls: {},
    diffs: {},
    notInstalledOn: [],
    branches: [],
    taskRuns: {},
    person: null,
    open: [],
    openPulls: {},
    merged: {},
    files: {},
    blockedBy: {},
    others: {},
    notesOf: {},
    ...change,
  };
  // The ticket's comments. What is posted can be read back, as on the real ticket. These are the
  // key's own: what Autopilot and the web app wrote. A comment a person wrote in Linear
  // (`personSays`) is never among them, as Linear's isMe filter keeps it out of commentBodies.
  // Only `comments()` returns it, in its place in time.
  const comments: string[] = [];
  /** What people wrote on the ticket themselves, each after that many of the key's own comments. */
  const fromPeople: { after: number; body: string }[] = [];
  const personSays = (body: string) => {
    fromPeople.push({ after: comments.length, body });
  };
  /**
   * Settings a person changed in the web app: the pause switch, and so on. Runs at once is set to
   * 2, as a person may set it in Settings, so that a test can fill every agent slot. With nothing
   * kept there is no limit: a test of that deletes it.
   */
  const config: ConfigStore & { saved: Record<string, unknown> } = memoryConfigStore({
    "runs-at-once": { v: 1, limit: 2, by: "octo-cat", at: new Date(NOW).toISOString() },
  });
  const jobs: (StartJob | WatchJob | NextJob)[] = [];
  /** One entry for each task that was started. A request ECS refused, or had seen, is not here. */
  const launches: Parameters<Deps["launcher"]["launch"]>[0][] =
    [];
  /** What ECS remembers: the request it took under each client token, and the task it started. */
  const started = new Map<string, { request: string; taskArn: string }>();
  const waiting: string[] = [];
  const tokens: { repo: string | readonly string[]; access: string }[] = [];
  /** One entry per read of the secret: whether a fresh read was asked for. */
  const secretReads: boolean[] = [];
  /** What the function sent GitHub to learn who is signing in. */
  const exchanges: Parameters<Deps["identifyPerson"]>[0][] = [];
  /** One entry per question put to GitHub or Linear on behalf of the web app. */
  const asked: string[] = [];
  /** The tickets a label was put on, by id. */
  const labelled: string[] = [];

  const deps: Deps = {
    env: {
      clusterArn: "arn:aws:ecs:us-east-1:111111111111:cluster/acme-production",
      taskDefinition: "autopilot-worker",
      containerName: "worker",
      subnetIds: ["subnet-a", "subnet-b"],
      securityGroupId: "sg-1",
      controlSecretId: "autopilot/control",
      teamKey: "ENG",
      functionName: "autopilot-control",
      build: "test-build",
      web: world.web,
      ui: {},
    },
    secrets: async (options) => {
      secretReads.push(options?.fresh === true);
      if (world.secretsError) throw world.secretsError;
      return {
        linearWebhookSecret: WEBHOOK_SECRET,
        linearApiKey: "linear-key",
        githubAppId: "12345",
        githubAppPrivateKey: "pem",
        runTokenKey: RUN_KEY,
        githubAppClientSecret: world.clientSecret,
      };
    },
    linear: async () => ({
      getIssue: async (id) => world.others[id] ?? Object.values(world.others).find((other) => other.identifier === id) ?? world.issue,
      sampleIssue: async () => world.issue,
      commentBodies: async (issueId) => {
        if (world.commentsError) throw world.commentsError;
        if (issueId in world.notesOf) {
          world.linearCalls = (world.linearCalls ?? 0) + 1;
          return [...world.notesOf[issueId]!];
        }
        return [...comments];
      },
      comments: async () => {
        if (world.commentsError) throw world.commentsError;
        const all: { body: string; mine: boolean }[] = [];
        for (let i = 0; i <= comments.length; i++) {
          for (const said of fromPeople) if (said.after === i) all.push({ body: said.body, mine: false });
          if (i < comments.length) all.push({ body: comments[i]!, mine: true });
        }
        return all
          .map((comment, i) => ({ ...comment, createdAt: new Date(NOW + i * 1_000).toISOString() }))
          .slice(-250);
      },
      createComment: async (issueId, body) => {
        if (issueId in world.notesOf) world.notesOf[issueId]!.push(body);
        else comments.push(body);
      },
      ticketBlocks: async (issueId) => {
        world.linearCalls = (world.linearCalls ?? 0) + 1;
        if (world.blockedByError) throw world.blockedByError;
        const issue = world.others[issueId] ?? (world.issue?.id === issueId ? world.issue : null);
        if (!issue) return null;
        return { stateType: issue.stateType ?? "started", labels: issue.labels.map((label) => label.name), blockers: structuredClone(world.blockedBy[issueId] ?? []) };
      },
      blockedBy: async (issueId) => {
        if (world.blockedByError) throw world.blockedByError;
        return structuredClone(world.blockedBy[issueId] ?? []);
      },
      viewer: async () => ({ id: "user-1", name: "Someone" }),
      board: async (input) => {
        asked.push(`linear board ${input.teamKey} ${input.label}`);
        if (world.boardError) throw world.boardError;
        return structuredClone(world.board);
      },
      notes: async (issueId) => {
        asked.push(`linear notes ${issueId}`);
        return structuredClone(world.allNotes[issueId] ?? []);
      },
      openIssues: async (input) => {
        asked.push(`linear open ${input.teamKey}`);
        if (world.openError) throw world.openError;
        return { issues: structuredClone(world.open), more: world.openMore === true };
      },
      addLabel: async (issueId, _teamKey, name) => {
        asked.push(`linear label ${issueId} ${name}`);
        if (world.noLabel) return false;
        labelled.push(issueId);
        // As in Linear: the ticket has the label from now on.
        if (world.issue?.id === issueId) world.issue.labels.push({ id: "label-autopilot", name });
        return true;
      },
    }),
    githubApp: async () => ({
      describe: async () => {
        asked.push("github app");
        return { id: 12345, slug: "autopilot", clientId: CLIENT_ID };
      },
      repoInstallationId: async (_owner, repo) =>
        world.notInstalledOn.includes(repo) ? null : world.installationId,
      createRepoToken: async (_installationId, repo, access) => {
        tokens.push({ repo, access });
        return { token: `token-${access}`, expiresAt: "2030-01-01T00:00:00Z" };
      },
    }),
    repo: (token, owner, name) => ({
      info: async () => ({
        defaultBranch: "main",
        cloneUrl: `https://github.com/${name === "site" ? REPO : `${owner}/${name}`}.git`,
      }),
      branchExists: async (branch) =>
        world.branchExists || world.branches.includes(`${name}:${branch}`),
      pull: async (number) => {
        asked.push(`github pull ${name}#${number} with ${token}`);
        if (world.pullError) throw world.pullError;
        return world.pulls[number] ?? null;
      },
      pullsOnBranch: async (branch) => {
        asked.push(`github pulls on ${name}:${branch}`);
        if (world.pullError) throw world.pullError;
        return Object.values(world.pulls)
          .filter((pull) => pull.head?.ref === branch && (pull.head.repo === null || pull.head.repo.toLowerCase().endsWith(`/${name.toLowerCase()}`)))
          .sort((a, b) => b.number - a.number);
      },
      pullDiff: async (number) => {
        asked.push(`github diff ${name}#${number} with ${token}`);
        // As GitHub does for a private repository: a pull request's diff is its code, and a token
        // that reads pull requests alone is refused it, though it reads the pull request itself.
        if (!DIFF_TOKENS.includes(token)) {
          throw new HttpError("GitHub", 403, '{"message":"Resource not accessible by integration","status":"403"}');
        }
        if (world.diffError) throw world.diffError;
        return world.diffs[number] ?? null;
      },
      openPulls: async () => {
        asked.push(`github count ${name} with ${token}`);
        if (world.listError) throw world.listError;
        return { count: world.openPulls[name] ?? 0, more: world.pullsMore === true };
      },
      mergedPulls: async (since) => {
        asked.push(`github merged ${name} with ${token}`);
        if (world.listError) throw world.listError;
        const pulls = structuredClone(world.merged[name] ?? []).filter(
          (pull) => Date.parse(pull.mergedAt) >= since,
        );
        return { pulls, more: world.mergedMore === true };
      },
      tree: async () => {
        asked.push(`github tree ${name} with ${token}`);
        if (world.treeError) throw world.treeError;
        return { paths: Object.keys(world.files[name] ?? {}), truncated: world.truncated === true };
      },
      fileText: async (path) => {
        asked.push(`github file ${name}/${path} with ${token}`);
        return world.files[name]?.[path] ?? null;
      },
    }),
    botIdentity: async (slug) => ({
      name: `${slug}[bot]`,
      email: `999+${slug}[bot]@users.noreply.github.com`,
    }),
    launcher: {
      countRunning: async () => {
        if (world.ecsError) throw world.ecsError;
        return world.running;
      },
      findForIssue: async () => world.tasksForIssue,
      // As ECS does it: one task for a client token. The very same request gets the same
      // task again, and a different request under the token is refused.
      launch: async (input) => {
        if (world.launchError) throw world.launchError;
        if (world.launchesAtOnce) {
          waiting.push(input.clientToken);
          while (waiting.length < world.launchesAtOnce) await new Promise((r) => setTimeout(r, 1));
        }
        if (world.heldForNoTask.includes(input.clientToken)) throw new LaunchConflict([]);
        const request = JSON.stringify(input.environment);
        const held = started.get(input.clientToken);
        if (held) {
          if (held.request === request) return held.taskArn;
          throw new LaunchConflict([held.taskArn]);
        }
        // Every task has an ARN of its own. The first is the one the tests know by name.
        let nth = launches.length + 1;
        while (taskArn(nth) in world.taskRuns) nth++;
        const arn = taskArn(nth);
        started.set(input.clientToken, { request, taskArn: arn });
        launches.push(input);
        world.taskRuns[arn] = input.environment.AUTOPILOT_RUN_ID ?? "";
        return arn;
      },
      describe: async (taskArn) => {
        if (world.describeError) throw world.describeError;
        const state = taskArn in world.taskStates ? world.taskStates[taskArn]! : world.taskState;
        const runId = world.taskRuns[taskArn];
        return state && runId ? { ...state, runId } : state;
      },
      recentTasks: async () => world.recentTasks,
    },
    enqueue: async (job) => {
      jobs.push(job);
    },
    now: () => NOW,
    // No test reaches OpenAI: one that reads its billing gives its own made-up OpenAI (openai-fake.ts).
    fetchOpenAI: async (url) => {
      throw new Error(`unexpected request to ${url}`);
    },
    sleep: async () => undefined,
    recent: recentDecisions(() => NOW),
    identifyPerson: async (input) => {
      exchanges.push(input);
      return world.person;
    },
    // A copy that has read the team set in Settings once, and the repositories: a cold copy is tried in connectors-config.test.ts.
    webMemory: { ...emptyWebMemory(), teamRead: true, reposRead: true },
    ui: {
      objects: null,
      store: config,
      // No bucket writes: the daily sums are kept by nothing. A test that reads them gives its own.
      development: new Proxy(unfaked<object>("development"), { get: (target, name) => (name === "writes" ? undefined : Reflect.get(target, name)) }) as never,
      runs: unfaked("runs"),
      review: unfaked("review"),
      tickets: unfaked("tickets"),
      settings: unfaked("settings"),
      connectors: unfaked("connectors"),
      ops: opsWithWrites(taggedObjects()),
      // No bucket: nothing is pushed. A test that pushes gives its own.
      alerts: {
        objects: null,
        send: async () => 201,
      },
      // No bucket: Security keeps nothing and its part of the tick does nothing. Its own tests give theirs.
      security: securityPortWith(null),
      // No bucket: only the accounts set at install come in, and no one's Linear account is kept. team.test.ts gives its own.
      team: teamPortWith(null),
    },
  };
  return {
    deps,
    config,
    world,
    comments,
    personSays,
    jobs,
    launches,
    tokens,
    secretReads,
    exchanges,
    asked,
    labelled,
  };
}

export function httpEvent(
  method: string,
  path: string,
  body = "",
  headers: Record<string, string> = {},
  host = HOST,
) {
  // As Lambda hands it over: the query apart from the path.
  const [rawPath = "", rawQueryString = ""] = path.split("?");
  return {
    version: "2.0",
    rawPath,
    rawQueryString,
    headers,
    body,
    isBase64Encoded: false,
    requestContext: { domainName: host, http: { method, path: rawPath } },
  };
}

export const http = async (event: unknown, deps: Deps) =>
  (await handle(event, deps)) as HttpResponse;

export const noted = (deps: Deps) => deps.recent.list().map((d) => `${d.what} | ${d.outcome}`);

/** What a made-up GitHub organization and Linear team answer, for the team's checks. */
export interface MadeUpOrg {
  /** The App on the organization. Null: not installed there. */
  access: OrgAccess | null;
  members: OrgMember[];
  linear: LinearTeamPerson[];
  /** Set: GitHub does not answer, with this. */
  down?: Error;
  /** Set: Linear does not answer, with this. */
  linearDown?: Error;
  /** What was asked, in order: "access", "members", "membership <login>", "linear <team>". */
  asked: string[];
}

export const madeUpOrg = (over: Partial<MadeUpOrg> = {}): MadeUpOrg => ({
  access: { installationId: 5, members: true, asksMembers: true, installationUrl: "https://github.com/organizations/example-org/settings/installations/5", permissionsUrl: "https://github.com/settings/apps/autopilot/permissions" },
  members: [],
  linear: [],
  asked: [],
  ...over,
});

/**
 * Each person's own Claude token secret, made up: what each secret holds, by name, and every call
 * in order ("describe <name>", "put <name>", "remove <name>", "read <name>"). `denied`: AWS refuses every call
 * for want of permission, as before the infrastructure change.
 */
export interface MadeUpTokenSecrets extends OwnTokenSecrets {
  held: Map<string, string>;
  calls: string[];
  denied: boolean;
}

export function madeUpTokenSecrets(prefix = "example/autopilot/people/"): MadeUpTokenSecrets {
  const refusal = () => Object.assign(new Error("User is not authorized to perform: secretsmanager:CreateSecret"), { name: "AccessDeniedException" });
  const made: MadeUpTokenSecrets = {
    prefix,
    held: new Map(),
    calls: [],
    denied: false,
    describe: async (name) => {
      made.calls.push(`describe ${name}`);
      if (made.denied) throw refusal();
      return made.held.has(name) ? { createdAt: null, changedAt: null } : null;
    },
    put: async (name, text) => {
      made.calls.push(`put ${name}`);
      if (made.denied) throw refusal();
      made.held.set(name, text);
    },
    remove: async (name) => {
      made.calls.push(`remove ${name}`);
      if (made.denied) throw refusal();
      return made.held.delete(name);
    },
    read: async (name) => {
      made.calls.push(`read ${name}`);
      if (made.denied) throw refusal();
      return made.held.get(name) ?? null;
    },
  };
  return made;
}

/** The team's port on a made-up organization. Null org: nothing outside may be asked. */
export function teamPortWith(objects: TaggedObjects | null, org: MadeUpOrg | null = null, claudeTokens: OwnTokenSecrets | null = null): TeamPort {
  const outside = (what: string) => {
    if (org === null) throw new Error(`unexpected request to ${what}`);
    org.asked.push(what);
    return org;
  };
  return {
    objects,
    orgAccess: async () => {
      const made = outside("access");
      if (made.down) throw made.down;
      return made.access;
    },
    orgMembers: async () => {
      const made = outside("members");
      if (made.down) throw made.down;
      return made.members.map((one) => ({ ...one }));
    },
    membership: async (_installation, _org, login) => {
      const made = outside(`membership ${login}`);
      if (made.down) throw made.down;
      const found = made.members.find((one) => one.login.toLowerCase() === login.toLowerCase());
      return found ? { id: found.id, owner: found.owner } : null;
    },
    linearPeople: async (team) => {
      const made = outside(`linear ${team}`);
      if (made.linearDown) throw made.linearDown;
      return made.linear.map((one) => ({ ...one }));
    },
    claudeTokens,
  };
}
