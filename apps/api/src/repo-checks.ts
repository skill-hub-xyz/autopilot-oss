import { repositories, type RepoCheck, type RepoKey, type RepoReadiness, type RepoTarget } from "@autopilot/core";
import { parse } from "yaml";
import { safeReason } from "./errors";
import type { Deps } from "./ports";
import { keptRepoToken } from "./repo-tokens";

/**
 * How ready each repository is for pull requests written by an agent, by rules on its files:
 * whether a workflow checks pull requests, whether there are tests, whether something
 * deploys it, and whether it has instructions for agents. No model is asked.
 * The files seldom change, so the answer is reused for ten minutes.
 */

export const REPO_CHECKS_TTL_MS = 10 * 60_000;
/** After a repository could not be read, it is tried again this much later. */
const RETRY_MS = 60_000;
/** A repository with more workflows than this has its first ones read. */
export const MAX_WORKFLOWS = 30;

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
/** Folders that hold other people's code or build output, whose tests are not the repo's. */
const NOT_OURS = /(^|\/)(node_modules|vendor|Pods|\.git|build|dist)\//;
const TEST_FILE =
  /(^|\/)(__tests__|tests?|spec)\/.+\.[a-z]+$|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|dart)$|(^|\/)test_[^/]+\.py$|Tests?\.(swift|kt|java)$/i;
const PULL_REQUEST_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_target"]);
/** The events after which a workflow reports checks on a pull request's commits. */
const CHANGE_EVENTS: ReadonlySet<string> = new Set(["push", ...PULL_REQUEST_EVENTS]);

/**
 * The events of a workflow's `on:`, as a word, a list or the keys of a map. None for a file
 * that is not valid YAML: GitHub would not run it.
 */
function eventsOf(text: string): string[] {
  let workflow: unknown;
  try {
    // Warnings are not logged; an error throws.
    workflow = parse(text, { logLevel: "error" });
  } catch {
    return [];
  }
  if (typeof workflow !== "object" || workflow === null || Array.isArray(workflow)) return [];
  const root = workflow as Record<string, unknown>;
  // Under YAML 1.1 a bare `on` is read as true.
  const on = root.on ?? root.true;
  const events: unknown[] =
    typeof on === "string"
      ? [on]
      : Array.isArray(on)
        ? on
        : typeof on === "object" && on !== null
          ? Object.keys(on)
          : [];
  return events.filter((event): event is string => typeof event === "string");
}

/**
 * Whether a workflow runs on pull requests: the events of its `on:` include `pull_request` or
 * `pull_request_target`, as a word, a list or the keys of a map. A workflow that mentions pull
 * requests anywhere else does not count, and neither does a file that is not valid YAML:
 * GitHub would not run it.
 */
export function runsOnPullRequests(text: string): boolean {
  return eventsOf(text).some((event) => PULL_REQUEST_EVENTS.has(event));
}

/**
 * Whether a workflow runs when commits are pushed or a pull request changes: its `on:` includes
 * `push`, `pull_request` or `pull_request_target`, in any of its forms. Such a workflow reports
 * checks on a pull request's commits, even one meant only for a branch: a merge from the web app
 * counts it as checks still to come.
 */
export function runsOnChanges(text: string): boolean {
  return eventsOf(text).some((event) => CHANGE_EVENTS.has(event));
}

/**
 * Whether any of a repository's workflows runs on its changes. Null when that cannot be told:
 * none of those read does, and some were not read.
 */
export function judgeTriggers(
  paths: readonly string[],
  workflows: readonly { path: string; text: string | null }[],
  truncated = false,
): boolean | null {
  const read = workflows.filter((workflow): workflow is { path: string; text: string } => workflow.text !== null);
  if (read.some((workflow) => runsOnChanges(workflow.text))) return true;
  const listed = new Set([...paths.filter((path) => WORKFLOW.test(path)), ...workflows.map((workflow) => workflow.path)]);
  return truncated || listed.size > read.length ? null : false;
}
const DEPLOY_WORKFLOW = /deploy|release|publish/i;
/** Files at the top of a repository that mean a service builds and ships it. */
const DEPLOY_FILES: readonly [RegExp, string][] = [
  [/^amplify\.ya?ml$/i, "Amplify"],
  [/^codemagic\.ya?ml$/i, "Codemagic"],
];
const AGENT_NOTES = /^(CLAUDE|AGENTS)\.md$/i;

export interface RepoChecks {
  /** Until when the checks are reused, in ms. */
  until: number;
  items: RepoReadiness[];
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Said of a check that found nothing in a repository that could not be read whole. */
const TOO_BIG = "Too many files to read them all";

/**
 * The four checks, from a branch's file paths and the text of the workflows that were read.
 * `truncated`: GitHub left some paths out. A check that finds nothing then is not known
 * (`ok: null`), not failed. So is the pull request check when some workflows were not read.
 */
export function judgeRepo(
  paths: readonly string[],
  workflows: readonly { path: string; text: string }[],
  truncated = false,
): RepoCheck[] {
  const ours = paths.filter((path) => !NOT_OURS.test(path));
  const workflowPaths = [
    ...new Set([...paths.filter((path) => WORKFLOW.test(path)), ...workflows.map((w) => w.path)]),
  ];
  const unread = workflowPaths.length - workflows.length;
  const notFound = (key: RepoCheck["key"], detail: string): RepoCheck =>
    truncated ? { key, ok: null, detail: TOO_BIG } : { key, ok: false, detail };

  const onPulls = workflows.filter((workflow) => runsOnPullRequests(workflow.text));
  const prChecks: RepoCheck = onPulls[0]
    ? {
        key: "pr_checks",
        ok: true,
        detail:
          onPulls.length === 1
            ? `${fileName(onPulls[0].path)} runs on pull requests`
            : `${onPulls.length} workflows run on pull requests`,
      }
    : unread > 0
      ? {
          key: "pr_checks",
          ok: null,
          detail: `None of the first ${workflows.length} of ${workflowPaths.length} workflows`,
        }
      : notFound(
          "pr_checks",
          workflowPaths.length === 0 ? "No workflows" : "No workflow runs on pull requests",
        );

  const tests = ours.filter((path) => TEST_FILE.test(path)).length;
  const some = truncated ? "+" : "";
  const testCheck: RepoCheck =
    tests === 0
      ? notFound("tests", "No test files found")
      : {
          key: "tests",
          ok: true,
          detail: tests === 1 && !truncated ? "1 test file" : `${tests}${some} test files`,
        };

  // A deploy workflow is known by its name: every workflow's name is in the list of paths.
  const deployWorkflow = workflowPaths.find((path) => DEPLOY_WORKFLOW.test(fileName(path)));
  const deployFile = DEPLOY_FILES.find(([pattern]) => ours.some((path) => pattern.test(path)));
  const deploy: RepoCheck = deployWorkflow
    ? { key: "deploy", ok: true, detail: fileName(deployWorkflow) }
    : deployFile
      ? { key: "deploy", ok: true, detail: `${deployFile[1]} builds it` }
      : notFound("deploy", "No deploy workflow found");

  const notes = ours.find((path) => AGENT_NOTES.test(path));
  const agentNotes: RepoCheck = notes
    ? { key: "agent_notes", ok: true, detail: notes }
    : notFound("agent_notes", "No CLAUDE.md or AGENTS.md");

  return [prChecks, testCheck, deploy, agentNotes];
}

/**
 * Whether each repository's workflows run on its changes, as its last full read found, and when
 * (epoch ms), for each copy of the function. A read that fails leaves the last answer, as the
 * checks do.
 */
const triggers = new WeakMap<Deps, Map<RepoKey, { runs: boolean | null; at: number }>>();

/**
 * Whether a repository's workflows run on pushes or pull requests, as its last read found: a
 * pull request there with no checks has them still to come. Null when that is not known.
 */
export async function runsWorkflowsOnChanges(deps: Deps, repo: RepoKey): Promise<boolean | null> {
  await checkRepos(deps).catch(() => undefined);
  return triggers.get(deps)?.get(repo)?.runs ?? null;
}

/**
 * As runsWorkflowsOnChanges, only from a read of the repository's files that went through within
 * REPO_CHECKS_TTL_MS: an older answer, kept after reads that failed since, is not known (null).
 * What a merge Autopilot makes by itself goes by (auto-merge.ts).
 */
export async function runsWorkflowsNow(deps: Deps, repo: RepoKey): Promise<boolean | null> {
  await checkRepos(deps).catch(() => undefined);
  const known = triggers.get(deps)?.get(repo);
  return known !== undefined && deps.now() - known.at <= REPO_CHECKS_TTL_MS ? known.runs : null;
}

/** One repository's checks. Null when it could not be read. */
async function checkOne(
  deps: Deps,
  target: RepoTarget,
): Promise<RepoReadiness> {
  const name = `${target.owner}/${target.name}`;
  try {
    const token = await keptRepoToken(deps, target.owner, target.name, "read");
    const repo = deps.repo(token, target.owner, target.name);
    const { defaultBranch } = await repo.info();
    const { paths, truncated } = await repo.tree(defaultBranch);
    const workflows = await Promise.all(
      paths
        .filter((path) => WORKFLOW.test(path))
        .slice(0, MAX_WORKFLOWS)
        .map(async (path) => ({ path, text: await repo.fileText(path, defaultBranch) })),
    );
    let known = triggers.get(deps);
    if (!known) triggers.set(deps, (known = new Map()));
    known.set(target.key, { runs: judgeTriggers(paths, workflows, truncated), at: deps.now() });
    return {
      repo: target.key,
      name,
      checks: judgeRepo(
        paths,
        workflows.map((workflow) => ({ path: workflow.path, text: workflow.text ?? "" })),
        truncated,
      ),
      checkedAt: new Date(deps.now()).toISOString(),
    };
  } catch (error) {
    deps.recent.note("GET /api/home", `${target.name} could not be checked: ${safeReason(error)}`);
    return { repo: target.key, name, checks: null, checkedAt: null };
  }
}

/**
 * Every repository's checks, made at most every ten minutes. A repository that cannot be
 * read keeps its last checks, with their age, and is tried again a minute later.
 */
export async function checkRepos(deps: Deps): Promise<RepoReadiness[]> {
  const kept = deps.webMemory.repoChecks;
  if (kept && deps.now() < kept.until) return kept.items;
  const fresh = await Promise.all(repositories().map((target) => checkOne(deps, target)));
  const items = fresh.map((item) =>
    item.checks === null
      ? (kept?.items.find((old) => old.repo === item.repo && old.checks !== null) ?? item)
      : item,
  );
  const failed = fresh.some((item) => item.checks === null);
  deps.webMemory.repoChecks = {
    until: deps.now() + (failed ? RETRY_MS : REPO_CHECKS_TTL_MS),
    items,
  };
  return items;
}
