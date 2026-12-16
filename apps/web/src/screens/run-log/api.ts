import { apiGet } from "../../api/client";
import type { RunLog } from "../../api/types";

/** The run log's call to the server, and what its refusals mean in the person's words. */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringOrNull = (value: unknown) => value === null || typeof value === "string";

const LOG_STATES: readonly unknown[] = ["read", "elsewhere", "running", "gone", "failed"];

/** A line the page can draw: a number and its text. The rest it copes with. */
const isLine = (line: unknown) => isRecord(line) && typeof line.n === "number" && typeof line.text === "string";

const isStep = (step: unknown) =>
  isRecord(step) &&
  typeof step.number === "number" &&
  typeof step.name === "string" &&
  typeof step.status === "string" &&
  Array.isArray(step.lines) &&
  step.lines.every(isLine);

const isJob = (job: unknown) =>
  isRecord(job) &&
  typeof job.id === "string" &&
  typeof job.name === "string" &&
  typeof job.status === "string" &&
  LOG_STATES.includes(job.log) &&
  Array.isArray(job.steps) &&
  job.steps.every(isStep);

/**
 * The outline of a run's log. Every line is checked to have its number and its text, because
 * each one is drawn: a line of another shape would break the page, not just leave a gap.
 */
export function isRunLog(body: unknown): body is RunLog {
  return (
    isRecord(body) &&
    typeof body.runnerId === "string" &&
    (body.kind === "actions" || body.kind === "agent") &&
    typeof body.title === "string" &&
    typeof body.status === "string" &&
    typeof body.startedAt === "string" &&
    stringOrNull(body.job) &&
    typeof body.live === "boolean" &&
    Array.isArray(body.jobs) &&
    body.jobs.every(isJob) &&
    typeof body.generatedAt === "string"
  );
}

/** The run's log, with the lines of `job`, or of the job the server picks when it is null. */
export function logPath(id: string, job: string | null): string {
  const path = `/api/runners/runs/${encodeURIComponent(id)}/log`;
  return job === null ? path : `${path}?job=${encodeURIComponent(job)}`;
}

/** What the page says when its address names a job the run does not have. */
export const NOT_A_JOB = "That job is not part of this run.";

const LOG_REFUSED: Readonly<Record<string, string>> = {
  "no such run": "That run is not there any more. Runs of the last 30 days are on Runners.",
  "no such job in this run": NOT_A_JOB,
  "not the id of a run": "That address is not the address of a run.",
  "not the id of a job": NOT_A_JOB,
  "not built yet": "The server cannot show run logs yet.",
};

export function getRunLog(id: string, job: string | null, signal?: AbortSignal): Promise<RunLog> {
  return apiGet(logPath(id, job), isRunLog, signal, LOG_REFUSED);
}
