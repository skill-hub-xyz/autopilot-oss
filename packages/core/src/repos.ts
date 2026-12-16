import type { RepoKey } from "./web";

export interface RepoTarget {
  /** Title prefix that selects this repository, for example "[API]". Null: none. */
  prefix: string | null;
  owner: string;
  name: string;
  /** What the web app calls it: a short name of the admin's choosing, such as "api". */
  key: RepoKey;
  kind: RepoKind;
  /** A few words on what lives there. The planning agent is told. */
  what: string;
  /** Every test the repository has, as Autopilot runs them before each pull request. */
  tests?: TestSuite;
  /**
   * What a run must never change here, besides what no run changes anywhere (guardrails.ts):
   * what builds, releases or deploys it, hooks that run on a developer's machine, guides
   * written for coding agents. Patterns as guardrails.ts reads them.
   */
  protected: readonly string[];
}

/**
 * How a repository runs all of its tests, as the repository itself means "all tests". Autopilot
 * runs the whole suite itself once Claude Code is done, before the pull request (the worker's
 * steps/tests.ts): what the change broke goes back to Claude Code, and what fails on the base
 * branch as well is said apart.
 */
export type TestSuite = JestSuite | GoSuite;

interface SuiteBase {
  /**
   * The most one run of the whole suite may take, the install and the database included, in
   * minutes. A run keeps this much of its time for the tests once Claude Code is done.
   */
  minutes: number;
  /**
   * The suite needs Postgres: TEST_DATABASE_URL names a fresh database with these migrations
   * applied in order (the folder's `*.up.sql` files, as the repository's developers apply them).
   * Under Go, each package's tests get a copy of it of their own.
   */
  database?: { migrations: string };
}

/** Jest, run through the repository's own npm script. Its results come from Jest's JSON report. */
export interface JestSuite extends SuiteBase {
  runner: "jest";
  /** The command, as the repository runs it. Jest's own options for its report go after it. */
  command: string;
  /** Installs the dependencies from the lockfile. Run first when they are not all installed. */
  install: string;
}

/**
 * `go test` over every package of every module in the go.work workspace: a bare `go test ./...`
 * at the workspace's root reaches the root module only.
 */
export interface GoSuite extends SuiteBase {
  runner: "go";
  /** go test's own flags, before the packages. */
  flags: string;
}

/** Every package of every module of the workspace, as go test takes them. */
export const GO_WORKSPACE_PACKAGES = "$(go list -m -f '{{.Path}}/...')";

/** The suite's command as a person would type it, from the repository's root. */
export function suiteCommand(suite: TestSuite): string {
  return suite.runner === "jest" ? suite.command : `go test ${suite.flags} ${GO_WORKSPACE_PACKAGES}`;
}

/**
 * What sort of code a repository holds. It decides what a run can do there (a web app's pages
 * can be seen in the worker's browser; a mobile app cannot be run), whether a design link is
 * expected, and which part of Releases and Environments the repository is.
 */
export type RepoKind = "backend" | "mobile" | "web" | "other";

export const REPO_KINDS: readonly RepoKind[] = ["backend", "mobile", "web", "other"];

/** The most repositories Autopilot works on at once. A plan has at most one part in each. */
export const MAX_REPOSITORIES = 20;

/**
 * The repositories Autopilot works on, as an admin set them in Settings, Repositories (none
 * until then). The control function reads the setting from the bucket as a call comes in, and
 * hands it to each worker with its input (apps/api/src/web/settings/repositories.ts): both then
 * call setRepositories, and every reader here goes by it.
 *
 * Product doc: the ticket title's prefix says which repository the change belongs to. Since
 * 2026-12-04 a prefix is no longer needed: a ticket without one is planned first, by an agent
 * that reads them all (see plan.ts). A prefix still pins a ticket to its repository.
 */
let current: readonly RepoTarget[] = [];

/** The repositories Autopilot works on now, in the order Settings lists them. */
export function repositories(): readonly RepoTarget[] {
  return current;
}

/** Puts the repositories in force for this process: the control function's copy, or one worker. */
export function setRepositories(list: readonly RepoTarget[]): void {
  current = list;
}

/** The full test suite of the repository with this name, if Autopilot knows one. */
export function suiteOf(repoName: string): TestSuite | null {
  return current.find((target) => target.name === repoName)?.tests ?? null;
}

export function repoByKey(key: unknown): RepoTarget | undefined {
  return current.find((target) => target.key === key);
}

/** The first repository of a kind, for the parts of Releases and Environments that are about one. */
export function repoOfKind(kind: RepoKind): RepoTarget | undefined {
  return current.find((target) => target.kind === kind);
}

/**
 * A repository's short name as the pages and Home's words say it: "api" gives "Api", and so
 * "backend", "mobile" and "web" give "Backend", "Mobile" and "Web".
 */
export function repoWord(key: RepoKey): string {
  return key.charAt(0).toUpperCase() + key.slice(1);
}

/** A ticket title for a repository: its prefix first, when it has one. */
export function titleFor(target: Pick<RepoTarget, "prefix">, title: string): string {
  return target.prefix ? `${target.prefix} ${title}` : title;
}

export interface MappedTitle {
  target: RepoTarget;
  /** The title without its prefix. */
  rest: string;
}

export function mapTitleToRepo(title: string): MappedTitle | null {
  const trimmed = title.trim();
  const lower = trimmed.toLowerCase();
  for (const target of current) {
    if (target.prefix && lower.startsWith(target.prefix.toLowerCase())) {
      return { target, rest: trimmed.slice(target.prefix.length).trim() };
    }
  }
  return null;
}

export function repoFullName(target: Pick<RepoTarget, "owner" | "name">): string {
  return `${target.owner}/${target.name}`;
}

/**
 * A title without the tags it begins with: "[Feature] Phone invites" gives "Phone invites".
 * A title that is nothing but tags is kept as it is.
 */
export function withoutLeadingTags(title: string): string {
  const rest = title.trim().replace(/^(?:\[[^\]\n]{1,24}\]\s*)+/, "");
  return rest || title.trim();
}
