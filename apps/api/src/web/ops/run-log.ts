import type { CiStatus, LogJob, LogState, LogStep, RepoKey, RunLog } from "@autopilot/core";
import type { WorkflowJob, WorkflowRun } from "@autopilot/connectors/github-actions";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import type { WebCall } from "../route";
import { AGENT_ID, WORKER_JOB, agentRunLog } from "./agent-log";
import { RUNS_DAYS, actionsOf, durationsOf, jobsOf, readRuns } from "./actions";
import { splitJobLog, stepRan } from "./job-log";
import { fitSteps, stepsBytes, type StepLines } from "./log-lines";
import { statusesOf, upstream } from "./runners";
import {
  DAY_MS,
  ciStatusOf,
  isFailure,
  parseRunnerId,
  shortSha,
  targetOf,
  ticketKeysIn,
  triggerOf,
  workflowTitle,
} from "./words";

/**
 * GET /api/runners/runs/:id/log, or with `?job=<job id>`: any run of Runners, opened as a log.
 * An Actions run gives every job with its steps, and the lines of one job: the one asked for,
 * else the first that failed, else the first. GitHub gives a job's log whole once the job is
 * over, so it is read through once and split into the job's steps (job-log.ts). A finished
 * job's log never changes, so what is made of it is kept. An agent worker's run is one job of
 * its own (agent-log.ts).
 */

const WHAT = "GET /api/runners/runs/:id/log";

/** A job that never ran has no log: skipped, or over before any of its steps began. */
const neverRan = (job: WorkflowJob) =>
  job.conclusion === "skipped" || (job.status === "completed" && !job.steps.some(stepRan));

/** The job whose lines the answer holds. */
function chosenJob(jobs: readonly WorkflowJob[], asked: number | null): WorkflowJob | null | "no such job" {
  if (asked !== null) return jobs.find((job) => job.id === asked) ?? "no such job";
  return jobs.find((job) => isFailure(job.conclusion)) ?? jobs[0] ?? null;
}

/** A job's steps, in order, without lines. */
const stepsOf = (job: WorkflowJob): LogStep[] =>
  [...job.steps]
    .sort((a, b) => a.number - b.number)
    .map((step) => ({
      number: step.number,
      name: step.name,
      status: ciStatusOf(step.status, step.conclusion),
      startedAt: step.startedAt,
      completedAt: step.completedAt,
      lines: [],
      cut: 0,
    }));

/**
 * A finished job's steps with their lines, read from its log and kept. "gone" when GitHub has
 * the log no more. Throws when it could not be read.
 */
async function readJobLines(deps: Deps, repo: RepoKey, job: WorkflowJob): Promise<StepLines[] | "gone"> {
  const key = `${repo}/${job.id}`;
  const memory = deps.ui.ops.memory.jobLogs;
  const kept = memory.get(key);
  if (kept) return kept;
  const actions = await actionsOf(deps, repo);
  const pieces = await actions.jobLogPieces(job.id);
  if (pieces === null) return "gone";
  const split = await splitJobLog(pieces, job.steps);
  const failed = new Set(job.steps.filter((step) => isFailure(step.conclusion)).map((step) => step.number));
  const fitted = fitSteps(split.map((step) => ({ lines: step.lines, total: step.total, failed: failed.has(step.number) })));
  const lines = split.map((step, i) => ({ number: step.number, lines: fitted[i]!.lines, cut: fitted[i]!.cut }));
  memory.set(key, lines, stepsBytes(lines));
  return lines;
}

/** One job of the run as the answer gives it: the chosen one with its lines, the others with why not. */
async function logJob(deps: Deps, repo: RepoKey, run: WorkflowRun, job: WorkflowJob, chosen: boolean): Promise<LogJob> {
  const steps = stepsOf(job);
  let log: LogState;
  if (neverRan(job)) log = "gone";
  else if (job.status !== "completed") log = "running";
  else if (!chosen) log = "elsewhere";
  else {
    try {
      const read = await readJobLines(deps, repo, job);
      if (read === "gone") log = "gone";
      else {
        log = "read";
        const byNumber = new Map(read.map((step) => [step.number, step]));
        for (const step of steps) {
          const found = byNumber.get(step.number);
          if (found) {
            step.lines = found.lines;
            step.cut = found.cut;
          }
        }
      }
    } catch (error) {
      log = "failed";
      deps.recent.note(WHAT, `${targetOf(repo).name}: the log of job ${job.id} could not be read: ${safeReason(error)}`);
    }
  }
  return {
    id: String(job.id),
    name: job.name,
    status: ciStatusOf(job.status, job.conclusion),
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    url: job.url ?? `${run.url}/job/${job.id}`,
    steps,
    log,
  };
}

/**
 * How the run stands, as its row on Runners says: a failed run whose workflow later passed on
 * the same branch was fixed. That needs the repository's runs, so it is asked only of a failure.
 */
async function rowStatus(deps: Deps, repo: RepoKey, run: WorkflowRun): Promise<CiStatus> {
  const status = ciStatusOf(run.status, run.conclusion);
  if (status !== "failed") return status;
  const { value } = await readRuns(deps, repo, WHAT);
  if (!value) return status;
  const runs = value.runs.some((one) => one.id === run.id) ? value.runs : [...value.runs, run];
  return statusesOf(runs).get(run.id) ?? status;
}

/** An Actions run as a log. "not found": no such run, or one older than the 30 days Runners lists. */
export async function actionsRunLog(
  deps: Deps,
  repo: RepoKey,
  runId: number,
  asked: number | null,
): Promise<RunLog | "not found" | "no such job"> {
  const actions = await actionsOf(deps, repo);
  const run = await actions.run(runId);
  if (!run || Date.parse(run.createdAt) < deps.now() - RUNS_DAYS * DAY_MS) return "not found";
  const jobs = await jobsOf(deps, repo, run, WHAT);
  if (jobs === null) throw new Error(`the jobs of run ${run.id} could not be read`);
  const chosen = chosenJob(jobs, asked);
  if (chosen === "no such job") return chosen;
  const [logJobs, status, durations] = await Promise.all([
    Promise.all(jobs.map((job) => logJob(deps, repo, run, job, job === chosen))),
    rowStatus(deps, repo, run),
    durationsOf(deps, repo, [run]),
  ]);
  const target = targetOf(repo);
  const pull = run.pulls[0];
  return {
    repoName: target.name,
    runnerId: `gh-${repo}-${run.id}`,
    kind: "actions",
    title: workflowTitle(run),
    repo,
    branch: run.branch,
    commit: shortSha(run.sha),
    trigger: triggerOf(run),
    status,
    startedAt: run.startedAt,
    durationSeconds: durations.get(run.id) ?? null,
    runAttempt: run.runAttempt,
    url: run.url,
    ticketKey: ticketKeysIn([run.branch ?? "", run.title], deps.env.teamKey)[0] ?? null,
    pr: pull === undefined ? null : { number: pull, url: `https://github.com/${target.owner}/${target.name}/pull/${pull}` },
    jobs: logJobs,
    job: chosen === null ? null : String(chosen.id),
    live: run.status !== "completed",
    generatedAt: new Date(deps.now()).toISOString(),
  };
}

const JOB_ID = /^[1-9]\d{0,19}$/;

/** GET /api/runners/runs/:id/log */
export async function getRunLog(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const id = call.params.id ?? "";
  const job = call.query.get("job");
  const actionsRun = parseRunnerId(id);
  const taskId = AGENT_ID.exec(id)?.[1] ?? null;
  if (!actionsRun && !taskId) return json(400, { error: "not the id of a run" });
  if (actionsRun) {
    let asked: number | null = null;
    if (job !== null) {
      if (!JOB_ID.test(job) || !Number.isSafeInteger(Number(job))) return json(400, { error: "not the id of a job" });
      asked = Number(job);
    }
    try {
      const log = await actionsRunLog(deps, actionsRun.repo, actionsRun.runId, asked);
      if (log === "not found") return json(404, { error: "no such run" });
      if (log === "no such job") return json(404, { error: "no such job in this run" });
      return json(200, log);
    } catch (error) {
      deps.recent.note(WHAT, `GitHub could not be asked: ${safeReason(error)}`);
      return upstream("GitHub");
    }
  }
  if (job !== null && job !== WORKER_JOB) return json(400, { error: "not the id of a job" });
  try {
    const log = await agentRunLog(deps, taskId!, WHAT);
    if (log === "not found") return json(404, { error: "no such run" });
    return json(200, log);
  } catch (error) {
    deps.recent.note(WHAT, `The worker's log could not be read: ${safeReason(error)}`);
    return upstream("AWS");
  }
}
