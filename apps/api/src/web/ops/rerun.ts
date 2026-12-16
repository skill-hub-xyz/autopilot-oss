import { createHash, randomBytes } from "node:crypto";
import { isRecord, type RepoKey } from "@autopilot/core";
import type { JobList, WorkflowJob, WorkflowRun } from "@autopilot/connectors/github-actions";
import { mayDeploy } from "./kinds";
import type { ActionsPort, TaggedObjects } from "./port";
import { isFailure, shortSha } from "./words";

/**
 * When a job may be re-run. GitHub re-runs a job at its run's own commit, so re-running an
 * old run can put old code back over newer deploys. So a run may be re-run only once it is
 * over, only for a job of it that failed, and only while it is the newest run of its workflow,
 * by when each was made:
 *
 * - on its branch, for a run that is known to deploy nothing: a pull request's (kinds.ts);
 * - on any branch or tag, for any other, and only while no other run of the workflow is queued
 *   or running, of any age, and none has succeeded since it began. A deploy goes to the same
 *   place from whichever branch or tag it ran on: a release branch's run, re-run after main's,
 *   would put its older code back, and one running now could land after this one.
 *
 * Such a run is re-run only with the commit the person agreed to. The panel's button and the
 * re-run itself both ask here, and the re-run asks again just before it goes out.
 */

/** Why a job may not be re-run: the server's word for it. */
export type RerunRefusal =
  | "the run has not finished"
  | "the run's branch is not known"
  | "the commit it deploys is not known"
  | "a newer run has run since"
  | "a newer run has run on another branch since"
  | "another run has succeeded since"
  | "another run has not finished"
  | "the newest run could not be checked"
  | "the run changed while it was checked"
  | "only a failed job can be re-run";

/** The same, in words for the panel. */
export const RERUN_WORDS: Record<RerunRefusal, string> = {
  "the run has not finished": "The run has not finished yet.",
  "the run's branch is not known": "Autopilot cannot tell which branch this run was on, so it does not re-run it.",
  "the commit it deploys is not known": "Autopilot cannot tell which commit this run would deploy, so it does not re-run it.",
  "a newer run has run since":
    "A newer run of this workflow has run on this branch since. Only the newest run can be re-run: an older one would run old code again.",
  "a newer run has run on another branch since":
    "A newer run of this workflow has run on another branch since. A run that may deploy can be re-run only while it is the newest on every branch: an older one could put old code back in production.",
  "another run has succeeded since":
    "Another run of this workflow succeeded after this one began. Re-running this one could put its commit back in production over that one's.",
  "another run has not finished":
    "Another run of this workflow is queued or running. A run that may deploy is re-run only when none is: the two could land in either order.",
  "the newest run could not be checked": "Autopilot could not check that this is the newest run of its workflow.",
  "the run changed while it was checked": "The run changed while Autopilot checked it. Open it again to see it as it is now.",
  "only a failed job can be re-run": "Only a failed job can be re-run.",
};

/** A workflow's newest runs on any branch, looked at for one newer, or one that succeeded since. */
export const DEPLOY_RUNS_READ = 30;
/** Its newest runs on the run's branch, for a run known to deploy nothing. */
const BRANCH_RUNS_READ = 10;

/** Whether run a was made after run b: by GitHub's time of making, and by id when those are the same. */
function madeAfter(a: WorkflowRun, b: WorkflowRun): boolean {
  const at = Date.parse(a.createdAt);
  const bt = Date.parse(b.createdAt);
  if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at > bt;
  return a.id > b.id;
}

export interface RerunCheck {
  /** Null when a failed job of the run may be re-run. */
  refusal: RerunRefusal | null;
  /** The commit a re-run may send to production, as 7 hex digits. Null when it is known not to. */
  deploys: string | null;
}

/**
 * Whether a failed job of this run may be re-run. `jobs` are its latest attempt's: a job's name
 * may say it deploys. Asks GitHub for its workflow's newest runs, and for one that may deploy,
 * for those that have not finished.
 */
export async function checkRerun(actions: ActionsPort, run: WorkflowRun, jobs: JobList): Promise<RerunCheck> {
  const deploying = mayDeploy(run, jobs);
  const deploys = deploying ? shortSha(run.sha) : null;
  if (run.status !== "completed") return { refusal: "the run has not finished", deploys };
  if (!run.branch) return { refusal: "the run's branch is not known", deploys };
  if (deploying && deploys === null) return { refusal: "the commit it deploys is not known", deploys };
  let runs: WorkflowRun[];
  let unfinished: WorkflowRun[];
  try {
    [runs, unfinished] = await Promise.all([
      deploying
        ? actions.workflowRuns(run.workflowId, DEPLOY_RUNS_READ)
        : actions.workflowRuns(run.workflowId, BRANCH_RUNS_READ, run.branch),
      deploying ? actions.unfinishedRuns(run.workflowId) : [],
    ]);
  } catch {
    return { refusal: "the newest run could not be checked", deploys };
  }
  if (runs.length === 0) return { refusal: "the newest run could not be checked", deploys };
  // Newer by when each was made, whatever order GitHub gave them in.
  const newer = runs.filter((other) => other.id !== run.id && madeAfter(other, run));
  if (newer.length > 0) {
    const here = newer.some((other) => other.branch === run.branch);
    return { refusal: here ? "a newer run has run since" : "a newer run has run on another branch since", deploys };
  }
  if (!deploying) return { refusal: null, deploys };
  // One started again, however old, could deploy after this one.
  if (unfinished.some((other) => other.id !== run.id)) return { refusal: "another run has not finished", deploys };
  // An older run that someone re-ran after this one began, and that worked, may have deployed since.
  const began = Date.parse(run.createdAt);
  const succeededSince = runs.some(
    (other) => other.id !== run.id && other.conclusion === "success" && Date.parse(other.startedAt) > began,
  );
  if (succeededSince) return { refusal: "another run has succeeded since", deploys };
  return { refusal: null, deploys };
}

/** Whether this job of the run's latest attempt failed. */
export const jobFailed = (jobs: readonly WorkflowJob[], jobId: number) =>
  jobs.some((job) => job.id === jobId && isFailure(job.conclusion));

// --- One re-run at a time ----------------------------------------------------------------

/**
 * Re-runs of one workflow go one at a time, across every copy of the control function: two at
 * once could both pass the checks before either goes out. Each holds a lease while it checks
 * and re-runs, an object in the bucket saying until when. Like Settings' lease, it is only ever
 * written with one of S3's conditions: taken by creating it, or by overwriting the version read
 * once its time ran out or it was let go; let go by overwriting that version, never deleted.
 * Each names its holder, so that what one copy writes is never the same as another's: the
 * store counts a write S3 turned down as done when the key holds what was written.
 *
 * The lease covers the workflow on the run's branch, or on every branch for a run that may
 * deploy, as the checks do. One under which a re-run went out is not let go but runs out, so
 * that no second re-run goes out before GitHub shows the first. No re-run goes out once less
 * than a margin of the lease is left: the copies' clocks may differ, and a request may take a
 * while to land.
 */
export const RERUN_LEASE_MS = 30_000;
export const RERUN_MARGIN_MS = 10_000;
/** How long taking or letting go of the lease may take. */
const LEASE_WRITE_MS = 5_000;

export interface RerunLease {
  key: string;
  /** Who holds it: a name each taking makes up anew. */
  owner: string;
  /** The version of the lease this copy wrote: letting it go must find it unchanged. */
  etag: string;
  /** When it ends (epoch milliseconds). */
  until: number;
}

/** Where the lease for re-running this run is kept. */
export function rerunLeaseKey(repo: RepoKey, run: WorkflowRun, jobs: JobList): string {
  const scope = mayDeploy(run, jobs)
    ? "every-branch"
    : createHash("sha256").update(run.branch ?? "").digest("hex").slice(0, 16);
  return `config/rerun-${repo}-${run.workflowId}-${scope}.lock`;
}

const leaseFree = (value: unknown, now: number) => {
  if (!isRecord(value) || typeof value.until !== "string") return true;
  const until = Date.parse(value.until);
  return Number.isNaN(until) || until <= now;
};

/** Takes the lease. Null when another re-run holds it. */
export async function takeRerunLease(objects: TaggedObjects, key: string, now: number): Promise<RerunLease | null> {
  const owner = randomBytes(8).toString("hex");
  const until = now + RERUN_LEASE_MS;
  const signal = AbortSignal.timeout(LEASE_WRITE_MS);
  const current = await objects.getJsonTagged(key, { signal });
  if (current !== null && !leaseFree(current.value, now)) return null;
  const condition = current === null ? { ifNoneMatch: "*" as const } : { ifMatch: current.etag };
  const lease = { v: 1, owner, until: new Date(until).toISOString() };
  const etag = await objects.putJsonIf(key, lease, condition, { signal });
  return etag === null ? null : { key, owner, etag, until };
}

/** Whether this copy still holds the lease: it is the version this copy wrote, in its name. */
export async function holdsRerunLease(objects: TaggedObjects, lease: RerunLease): Promise<boolean> {
  const there = await objects
    .getJsonTagged(lease.key, { signal: AbortSignal.timeout(LEASE_WRITE_MS) })
    .catch(() => null);
  return there !== null && there.etag === lease.etag && isRecord(there.value) && there.value.owner === lease.owner;
}

/** Whether too little of the lease is left for a re-run to go out under it. */
export const leaseTooShort = (lease: RerunLease, now: number) => now > lease.until - RERUN_MARGIN_MS;

/** Lets the lease go. One another copy took over meanwhile is left alone; one not let go runs out. */
export async function releaseRerunLease(objects: TaggedObjects, lease: RerunLease, now: number): Promise<void> {
  const free = { v: 1, owner: null, until: null, letGoBy: lease.owner, letGoAt: new Date(now).toISOString() };
  await objects
    .putJsonIf(lease.key, free, { ifMatch: lease.etag }, { signal: AbortSignal.timeout(LEASE_WRITE_MS) })
    .catch(() => null);
}
