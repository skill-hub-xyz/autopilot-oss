import { hmacSha256, isRecord, safeEqual } from "./hmac";
import { MAX_PLAN_PARTS, RUN_ID } from "./plan";

/**
 * What a worker is allowed to ask the control function for. The control function keeps no
 * database in M0, so the token carries the run's scope and is signed with a key only the
 * control function holds.
 */
interface TokenBase {
  v: 1;
  runId: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

interface ClaimsBase extends TokenBase {
  /** Linear issue UUID. */
  issueId: string;
  /** Linear issue key, for example ENG-123. */
  issueKey: string;
  /**
   * Set when the run uses its person's own Claude token (Team, step 3), by GitHub's number for
   * their account: the run's token then gets that token from the control function, once, at
   * start (CLAUDE_TOKEN_ROUTE), and no other.
   */
  person?: number;
  /**
   * How many times the ticket had been started over when the run's launch read it (startOversIn
   * in the control function's messages.ts). Once the ticket has been started over more times than
   * this, the run began before its newest start over, and is over for the ticket, wherever its own
   * notes fell. Left out by a token from before it was carried: such a run goes by its notes alone.
   */
  startOvers?: number;
}

/** A commit's full name: SHA-1 or SHA-256. */
export const COMMIT_SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** A coding run: one repository, one branch. */
export interface CodeClaims extends ClaimsBase {
  /** owner/name */
  repo: string;
  branch: string;
  /** Set when the run does one part of a plan. */
  plan?: PlanScope;
  /**
   * Set when the run adds to its ticket's open pull request: its number. Checked when the run
   * was launched: open, opened by Autopilot, and on `branch` in this repository.
   */
  continues?: number;
  /**
   * Set when the run picks up the session of the ticket's run before it, by that run's id: it
   * stopped with Claude's questions, on the same repository and branch (see resume.ts).
   */
  resumes?: string;
  /**
   * Set when `branch` holds the work an earlier run of the ticket saved there as it stopped,
   * by that commit: the run starts from it, pushes on top of it and opens the pull request.
   * Never with `continues`: that branch is an open pull request's.
   */
  saved?: string;
}

/** Which part of which plan a coding run does. */
export interface PlanScope {
  /** The planning run. Its comment on the ticket holds the plan. */
  runId: string;
  /** The run that set the parts going: see partRun. */
  chain: string;
  /** Which part, counted from 0. */
  part: number;
}

/**
 * A planning run. It reads every repository Autopilot works on and may write to none, so
 * it names no repository and no branch.
 */
export interface PlanClaims extends ClaimsBase {
  kind: "plan";
}

export type RunClaims = CodeClaims | PlanClaims;

export function isPlanClaims(claims: RunClaims): claims is PlanClaims {
  return "kind" in claims;
}

/**
 * The tasks that belong to no ticket, each started by a person's click in the web app, and
 * Security's two by its schedule as well. One of them pushes: the task that fixes a pull
 * request's merge conflicts, which adds a merge commit to that pull request's own branch. A run
 * token is never one of these, and one of these is never a run token: see isRunClaims and
 * isTaskClaims.
 */

/** A ticket draft: reads the repositories named, writes nothing. Its id is the run's id. */
export interface DraftClaims extends TokenBase {
  kind: "draft";
  /** owner/name, each one Autopilot works on. */
  repos: string[];
}

/** Codex reviews one open pull request. */
export interface ReviewClaims extends TokenBase {
  kind: "review";
  /** owner/name */
  repo: string;
  pull: number;
}

/**
 * Claude explains how one pull request fixes its ticket: it reads the pull request's code at
 * its head commit and writes nothing.
 */
export interface ExplainClaims extends TokenBase {
  kind: "explain";
  /** owner/name */
  repo: string;
  pull: number;
}

/**
 * Claude fixes one open pull request's merge conflicts: it merges the base branch into the pull
 * request's branch, resolves what conflicts, and the merge commit is pushed to that branch. The
 * branch is not named here (a task's token never names one): the control function reads it from
 * the pull request when the task asks for its input.
 */
export interface ConflictsClaims extends TokenBase {
  kind: "conflicts";
  /** owner/name */
  repo: string;
  pull: number;
}

/** One MCP server, tried in a real worker. */
export interface ToolTestClaims extends TokenBase {
  kind: "mcp-test";
  /** The server's id in Autopilot's settings. */
  server: string;
}

/**
 * Claude's token and Codex's key, tried in a real worker: each is asked for one word with what ECS
 * gave the task. It names nothing else.
 */
export interface CredentialTestClaims extends TokenBase {
  kind: "connector-test";
  /**
   * A person's own Claude token is tried, by GitHub's number for their account (Settings, Your
   * account): the test is theirs, and is kept with them. Left out: Settings, Connectors' test.
   */
  person?: number;
}

/**
 * A security scan: one repository at one commit. It may be any repository the GitHub App can
 * see, so it is named by GitHub's number for it too: that is what its findings are kept under.
 * It reads the code and writes nothing.
 */
export interface ScanClaims extends TokenBase {
  kind: "scan";
  /** owner/name */
  repo: string;
  /** GitHub's own number for the repository. */
  repoId: number;
  /** The commit it reads. */
  commit: string;
}

/**
 * Gathers the vulnerability data again, and matches every repository's kept packages against
 * it. It reads no repository.
 */
export interface AdvisoriesClaims extends TokenBase {
  kind: "advisories";
}

/**
 * Codex reads a skill from outside before it may be added: one copy of its folder, named by the
 * copy's key. It reads no repository, holds no GitHub token, and runs no Claude Code.
 */
export interface SkillReadingClaims extends TokenBase {
  kind: "skill-reading";
  /** The copy's key: SHA-256, 64 hex digits. */
  copy: string;
  /**
   * Set for a newer version: the kept copy it is compared with. Codex then says what changed in
   * what the skill tells the agent, from the difference Autopilot computed, rather than read the
   * copy whole (that is a reading of its own, without `from`).
   */
  from?: string;
}

/**
 * One small Claude Code call through the relay, on the cheapest model, to read the plan's limit
 * when no run has read it lately (the Usage page's fresh read). It names nothing else.
 */
export interface PlanReadClaims extends TokenBase {
  kind: "plan-read";
  /**
   * A person's own plan is read with their own Claude token (Team, step 4), by GitHub's number for
   * their account: the worker asks for it with this token, as their runs do. Left out: the shared one.
   */
  person?: number;
}

/**
 * A test of the runner itself (Runners, Test the runner): a worker started as runs are, which
 * checks what a run needs of its machine (Autopilot's address, the saves disk, Autopilot's files,
 * the tools in the image) and reports. It reads no repository and runs neither Claude nor Codex.
 */
export interface RunnerCheckClaims extends TokenBase {
  kind: "runner-check";
}

/**
 * The check of a model an admin asked to add in Settings, Models: one small Claude Code call on
 * that model, through the sign-in the runs use. The model's id is its input, from the control
 * function. It names nothing else.
 */
export interface ModelCheckClaims extends TokenBase {
  kind: "model-check";
}

/**
 * The check of the order of tickets sent together ("Let Autopilot decide"): Claude Code reads the
 * tickets, the tickets already in flight and the code of their repositories, and answers which
 * must start after which. It reads and writes nothing else. Named by its batch (the batch's id);
 * its input comes from the control function. `person`: the sender's own Claude token is used, as
 * their runs use it, by GitHub's number for their account. Left out: the shared one.
 */
export interface QueueOrderClaims extends TokenBase {
  kind: "queue-order";
  batch: string;
  person?: number;
}

export type TaskClaims =
  | QueueOrderClaims
  | ModelCheckClaims
  | RunnerCheckClaims
  | DraftClaims
  | ReviewClaims
  | ExplainClaims
  | ConflictsClaims
  | ToolTestClaims
  | CredentialTestClaims
  | ScanClaims
  | AdvisoriesClaims
  | SkillReadingClaims
  | PlanReadClaims;
export type TaskClaimsKind = TaskClaims["kind"];
export const TASK_KINDS: readonly TaskClaimsKind[] = ["draft", "review", "explain", "conflicts", "mcp-test", "connector-test", "scan", "advisories", "skill-reading", "plan-read", "runner-check", "model-check", "queue-order"];

export const MIN_RUN_TOKEN_KEY_LENGTH = 32;

export function assertRunTokenKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length < MIN_RUN_TOKEN_KEY_LENGTH) {
    throw new Error(`RUN_TOKEN_KEY must be at least ${MIN_RUN_TOKEN_KEY_LENGTH} characters`);
  }
}

export function signRunToken(claims: RunClaims, key: string): string {
  return sign(claims, key);
}

/** A task's token: the same form and key as a run token, and never mistaken for one. */
export function signTaskToken(claims: TaskClaims, key: string): string {
  return sign(claims, key);
}

function sign(claims: RunClaims | TaskClaims, key: string): string {
  assertRunTokenKey(key);
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = hmacSha256(key, payload).toString("base64url");
  return `${payload}.${signature}`;
}

/** Returns the claims of a token that is intact and not expired, otherwise null. */
export function verifyRunToken(token: unknown, key: string, nowSeconds: number): RunClaims | null {
  const claims = signedClaims(token, key);
  if (!isRunClaims(claims)) return null;
  if (claims.exp <= nowSeconds) return null;
  return claims;
}

/** The same for a task's token. A run token is not one. */
export function verifyTaskToken(token: unknown, key: string, nowSeconds: number): TaskClaims | null {
  const claims = signedClaims(token, key);
  if (!isTaskClaims(claims)) return null;
  if (claims.exp <= nowSeconds) return null;
  return claims;
}

/** What an intact token says, not yet checked. Undefined when the token is not intact. */
function signedClaims(token: unknown, key: string): unknown {
  assertRunTokenKey(key);
  if (typeof token !== "string" || token.length > 4096) return undefined;
  const parts = token.split(".");
  if (parts.length !== 2) return undefined;
  const [payload, signature] = parts as [string, string];
  if (!payload || !signature) return undefined;

  // Compared as text: decoding would overlook stray characters, and a token must have
  // exactly one spelling.
  const expected = hmacSha256(key, payload).toString("base64url");
  if (!safeEqual(Buffer.from(expected), Buffer.from(signature))) return undefined;

  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

const filled = (value: unknown): value is string => typeof value === "string" && value !== "";

function isRunClaims(value: unknown): value is RunClaims {
  if (!isRecord(value) || value.v !== 1) return false;
  if (!filled(value.runId) || !filled(value.issueId) || !filled(value.issueKey)) return false;
  // A run is closed by the note that names it, and a note names a run by an id of this
  // shape. A token for any other id could never be closed, so it is no token.
  if (!RUN_ID.test(value.runId)) return false;
  if (typeof value.exp !== "number" || !Number.isFinite(value.exp)) return false;
  const person = value.person;
  if (person !== undefined && !(typeof person === "number" && Number.isSafeInteger(person) && person > 0)) return false;
  const overs = value.startOvers;
  if (overs !== undefined && !(typeof overs === "number" && Number.isSafeInteger(overs) && overs >= 0)) return false;

  // A token is one kind or the other, never a mix that could be read both ways.
  if ("kind" in value) {
    return (
      value.kind === "plan" &&
      !("repo" in value) &&
      !("branch" in value) &&
      !("plan" in value) &&
      !("continues" in value) &&
      !("resumes" in value) &&
      !("saved" in value)
    );
  }
  if (!filled(value.repo) || !filled(value.branch)) return false;
  const pull = value.continues;
  if (pull !== undefined && !(typeof pull === "number" && Number.isInteger(pull) && pull > 0)) {
    return false;
  }
  const resumes = value.resumes;
  if (resumes !== undefined && !(typeof resumes === "string" && RUN_ID.test(resumes) && resumes !== value.runId)) {
    return false;
  }
  const saved = value.saved;
  if (saved !== undefined && !(typeof saved === "string" && COMMIT_SHA.test(saved) && pull === undefined)) return false;
  if (value.plan === undefined) return true;
  const scope = value.plan;
  return (
    isRecord(scope) &&
    typeof scope.runId === "string" &&
    RUN_ID.test(scope.runId) &&
    typeof scope.chain === "string" &&
    RUN_ID.test(scope.chain) &&
    typeof scope.part === "number" &&
    Number.isInteger(scope.part) &&
    scope.part >= 0 &&
    scope.part < MAX_PLAN_PARTS
  );
}

/** A batch of tickets sent together: 12 hex digits, as a run's id. */
export const BATCH_ID = /^[0-9a-f]{12}$/;
const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SERVER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Keys that only a run token has. A task's token with one of them is no token at all. */
const RUN_ONLY = ["issueId", "issueKey", "branch", "plan"] as const;
/** What every task's token says. */
const EVERY_TASK = ["v", "runId", "exp", "kind"] as const;

/** Whether claims say nothing but what is named: a token with more could be read two ways. */
const saysOnly = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => (EVERY_TASK as readonly string[]).includes(key) || keys.includes(key));

function isTaskClaims(value: unknown): value is TaskClaims {
  if (!isRecord(value) || value.v !== 1) return false;
  if (typeof value.runId !== "string" || !RUN_ID.test(value.runId)) return false;
  if (typeof value.exp !== "number" || !Number.isFinite(value.exp)) return false;
  if (RUN_ONLY.some((key) => key in value)) return false;
  switch (value.kind) {
    case "draft": {
      const { repos } = value;
      return (
        Array.isArray(repos) &&
        repos.length >= 1 &&
        repos.length <= 3 &&
        repos.every((repo) => typeof repo === "string" && REPO_NAME.test(repo)) &&
        new Set(repos).size === repos.length &&
        !("repo" in value) &&
        !("pull" in value) &&
        !("server" in value)
      );
    }
    case "review":
    case "explain":
    case "conflicts":
      return (
        typeof value.repo === "string" &&
        REPO_NAME.test(value.repo) &&
        typeof value.pull === "number" &&
        Number.isInteger(value.pull) &&
        value.pull > 0 &&
        !("repos" in value) &&
        !("server" in value)
      );
    case "mcp-test":
      return (
        typeof value.server === "string" &&
        SERVER_ID.test(value.server) &&
        !("repo" in value) &&
        !("repos" in value) &&
        !("pull" in value)
      );
    case "scan":
      return (
        saysOnly(value, ["repo", "repoId", "commit"]) &&
        typeof value.repo === "string" &&
        REPO_NAME.test(value.repo) &&
        typeof value.repoId === "number" &&
        Number.isSafeInteger(value.repoId) &&
        value.repoId > 0 &&
        typeof value.commit === "string" &&
        COMMIT_SHA.test(value.commit)
      );
    case "advisories":
    case "runner-check":
    case "model-check":
      return saysOnly(value, []);
    case "queue-order":
      return (
        saysOnly(value, ["batch", "person"]) &&
        typeof value.batch === "string" &&
        BATCH_ID.test(value.batch) &&
        (value.person === undefined || (typeof value.person === "number" && Number.isSafeInteger(value.person) && value.person > 0))
      );
    case "plan-read":
      return saysOnly(value, ["person"]) && (value.person === undefined || (typeof value.person === "number" && Number.isSafeInteger(value.person) && value.person > 0));
    case "connector-test":
      return (
        !("repo" in value) &&
        !("repos" in value) &&
        !("pull" in value) &&
        !("server" in value) &&
        (value.person === undefined || (typeof value.person === "number" && Number.isSafeInteger(value.person) && value.person > 0))
      );
    case "skill-reading":
      return (
        saysOnly(value, ["copy", "from"]) &&
        typeof value.copy === "string" &&
        /^[0-9a-f]{64}$/.test(value.copy) &&
        (value.from === undefined || (typeof value.from === "string" && /^[0-9a-f]{64}$/.test(value.from) && value.from !== value.copy))
      );
    default:
      return false;
  }
}
