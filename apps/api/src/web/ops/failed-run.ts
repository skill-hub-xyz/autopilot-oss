import type { FailedRunDetail, RepoKey, RunJob } from "@autopilot/core";
import type { WorkflowJob, WorkflowRun } from "@autopilot/connectors/github-actions";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { actionsOf, flakyIds } from "./actions";
import { fixLoopFor } from "./agents";
import { RERUN_WORDS, checkRerun } from "./rerun";
import { ciStatusOf, isFailure, logTail, parseRunnerId, runTitle } from "./words";

/**
 * A failed run, opened: its jobs, the end of the failed job's log, and what Autopilot's fix
 * loop made of it. A finished attempt never changes, so its jobs and log are kept.
 */

/** What is kept of a finished attempt. */
export interface FailureRead {
  jobs: WorkflowJob[];
  /** It has more jobs than were read. */
  moreJobs: boolean;
  failedJob: { id: number; name: string; step: string | null } | null;
  log: string | null;
}

/** The first job that failed, and its first failed step. */
export function failedJobOf(jobs: readonly WorkflowJob[]): FailureRead["failedJob"] {
  const job = jobs.find((candidate) => isFailure(candidate.conclusion));
  if (!job) return null;
  const step = job.steps.find((candidate) => isFailure(candidate.conclusion));
  return { id: job.id, name: job.name, step: step?.name ?? null };
}

async function readFailure(deps: Deps, repo: RepoKey, run: WorkflowRun, what: string): Promise<FailureRead> {
  const key = `${repo}/${run.id}/${run.runAttempt}`;
  const memory = deps.ui.ops.memory.failures;
  const kept = memory.get(key);
  if (kept) return kept;
  const actions = await actionsOf(deps, repo);
  const { jobs, more } = await actions.jobs(run.id, run.runAttempt);
  const failedJob = failedJobOf(jobs);
  let log: string | null = null;
  let logRead = true;
  if (failedJob) {
    try {
      log = logTail(await actions.jobLog(failedJob.id));
    } catch (error) {
      logRead = false;
      deps.recent.note(what, `The log of job ${failedJob.id} could not be read: ${safeReason(error)}`);
    }
  }
  const read: FailureRead = { jobs, moreJobs: more, failedJob, log };
  // Kept only once it is over and whole: a log that could not be read is asked for again.
  if (run.status === "completed" && logRead) memory.set(key, read);
  return read;
}

/**
 * GET /api/runners/runs/:id. "not found" when the id is not an Actions run of one of
 * Autopilot's repositories, or GitHub has no such run.
 */
export async function failedRunDetail(
  deps: Deps,
  runnerId: string,
  what: string,
): Promise<FailedRunDetail | "not found"> {
  const parsed = parseRunnerId(runnerId);
  if (!parsed) return "not found";
  const actions = await actionsOf(deps, parsed.repo);
  const run = await actions.run(parsed.runId);
  if (!run) return "not found";
  const read = readFailure(deps, parsed.repo, run, what);
  const [failure, fix, flaky, rerun] = await Promise.all([
    read,
    fixLoopFor(deps, { repo: parsed.repo, branch: run.branch, sha: run.sha, createdAt: run.createdAt }, what),
    flakyIds(deps, what),
    // The same rule the re-run itself follows, with the jobs' names.
    read.then((failure) => checkRerun(actions, run, { jobs: failure.jobs, more: failure.moreJobs })),
  ]);
  const refusal = rerun.refusal ?? (failure.failedJob ? null : "only a failed job can be re-run");
  const jobs: RunJob[] = failure.jobs.map((job) => ({
    id: job.id,
    name: job.name,
    status: ciStatusOf(job.status, job.conclusion),
  }));
  return {
    runnerId,
    title: runTitle(run),
    repo: parsed.repo,
    branch: run.branch,
    jobs,
    failedJob: failure.failedJob,
    log: failure.log,
    diagnosis: fix?.diagnosis ?? null,
    attempt: fix?.attempt ?? null,
    runAttempt: run.runAttempt,
    flaky: flaky.has(runnerId),
    url: failure.failedJob ? `${run.url}/job/${failure.failedJob.id}` : run.url,
    canRerun: refusal === null,
    rerunNote: refusal === null ? null : RERUN_WORDS[refusal],
    deploys: rerun.deploys,
    generatedAt: new Date(deps.now()).toISOString(),
  };
}
