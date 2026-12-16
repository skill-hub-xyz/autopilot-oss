import { apiGet, apiPost } from "../../api/client";
import type {
  CheckTicketsRequest,
  CheckTicketsResult,
  FailedRunDetail,
  FlakyRequest,
  RepoKey,
  RerunRequest,
  RunnersData,
} from "../../api/types";
import { withView, type Shown } from "../mine";

/** Runners' calls to the server, and what its refusals mean in the person's words. */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isRunners(body: unknown): body is RunnersData {
  return (
    isRecord(body) &&
    Array.isArray(body.runs) &&
    Array.isArray(body.withoutChecks) &&
    Array.isArray(body.checkTickets) &&
    isRecord(body.sources) &&
    isRecord(body.names) &&
    typeof body.generatedAt === "string"
  );
}

const stringOrNull = (value: unknown) => value === null || typeof value === "string";

export function isFailedRun(body: unknown): body is FailedRunDetail {
  return (
    isRecord(body) &&
    typeof body.runnerId === "string" &&
    Array.isArray(body.jobs) &&
    typeof body.canRerun === "boolean" &&
    stringOrNull(body.rerunNote) &&
    stringOrNull(body.deploys) &&
    typeof body.generatedAt === "string"
  );
}

export const RUNNERS_PATH = "/api/runners";
export const runPath = (id: string) => `/api/runners/runs/${encodeURIComponent(id)}`;

export function getRunners(signal?: AbortSignal, everyone: Shown | boolean = null): Promise<RunnersData> {
  return apiGet(withView(RUNNERS_PATH, everyone), isRunners, signal);
}

const RUN_REFUSED: Readonly<Record<string, string>> = {
  "no such run": "That run is not there any more.",
};

export function getFailedRun(id: string, signal?: AbortSignal): Promise<FailedRunDetail> {
  return apiGet(runPath(id), isFailedRun, signal, RUN_REFUSED);
}

const RERUN_REFUSED: Readonly<Record<string, string>> = {
  ...RUN_REFUSED,
  "the run has not finished": "The run has not finished yet.",
  "no such job in this run": "That job is not part of the run's latest attempt.",
  "only a failed job can be re-run": "Only a failed job can be re-run.",
  "a newer run has run since":
    "A newer run of this workflow has run on this branch since. Only the newest run can be re-run: an older one would run old code again.",
  "a newer run has run on another branch since":
    "A newer run of this workflow has run on another branch since. A run that may deploy can be re-run only while it is the newest on every branch: an older one could put old code back in production.",
  "another run has succeeded since":
    "Another run of this workflow succeeded after this one began. Re-running this one could put its commit back in production over that one's.",
  "another run has not finished":
    "Another run of this workflow is queued or running. A run that may deploy is re-run only when none is: the two could land in either order.",
  "the run changed while it was checked": "The run changed while Autopilot checked it. Open it again to see it as it is now.",
  "the run's branch is not known": "Autopilot cannot tell which branch this run was on, so it does not re-run it.",
  "the commit it deploys is not known": "Autopilot cannot tell which commit this run would deploy, so it does not re-run it.",
  "the newest run could not be checked": "Autopilot could not check that this is the newest run of its workflow. Try again in a moment.",
  "the deploy is not confirmed": "The commit this re-run may deploy was not confirmed. Open the run again and confirm it.",
  "another re-run of this workflow is under way": "Another re-run of this workflow is under way. Try again in a moment.",
  "the checks took too long": "Checking this run took too long, so Autopilot did not re-run it. Try again.",
  "Autopilot has no bucket to hold re-runs in yet": "Jobs cannot be re-run yet: Autopilot's bucket is not set up.",
};

/**
 * Re-runs a failed job. For a run that may deploy, `deploys` is the commit the person agreed to
 * send to production, as the run's detail gave it: the server re-runs nothing else.
 */
export function rerunJob(runnerId: string, jobId: number, deploys?: string): Promise<{ status: "queued" }> {
  return apiPost(
    "/api/runners/rerun",
    { runnerId, jobId, ...(deploys === undefined ? {} : { deploys }) } satisfies RerunRequest,
    (body): body is { status: "queued" } => isRecord(body) && body.status === "queued",
    RERUN_REFUSED,
  );
}

const FLAKY_REFUSED: Readonly<Record<string, string>> = {
  ...RUN_REFUSED,
  "Autopilot has no bucket to keep the setting in yet":
    "Runs cannot be marked yet: Autopilot's settings have nowhere to be kept.",
  "the saved flaky marks cannot be read":
    "Autopilot cannot read the flaky marks saved in its bucket (config/flaky.json), so it left them as they are.",
  "the flaky marks kept changing": "The flaky marks kept changing as others marked runs, so this one was not saved. Try again.",
};

export function markFlaky(runnerId: string, flaky: boolean): Promise<{ flaky: boolean }> {
  return apiPost(
    "/api/runners/flaky",
    { runnerId, flaky } satisfies FlakyRequest,
    (body): body is { flaky: boolean } => isRecord(body) && body.flaky === flaky,
    FLAKY_REFUSED,
  );
}

const TICKETS_REFUSED: Readonly<Record<string, string>> = {
  "that repository runs checks already": "That repository runs checks on pull requests now.",
  "the checks could not be read":
    "Autopilot could not read which repositories run checks, so it made no tickets. Try again in a moment.",
};

export function createCheckTickets(repos: RepoKey[]): Promise<CheckTicketsResult> {
  return apiPost(
    "/api/runners/tickets",
    { repos } satisfies CheckTicketsRequest,
    (body): body is CheckTicketsResult => isRecord(body) && Array.isArray(body.created) && Array.isArray(body.skipped),
    TICKETS_REFUSED,
  );
}
