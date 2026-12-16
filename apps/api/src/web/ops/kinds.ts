import type { Workflow, WorkflowJob, WorkflowRun } from "@autopilot/connectors/github-actions";

/**
 * What a workflow or a job does, by its name or its file. One set of words for Releases, which
 * lists the deploys, and for re-runs, which ask before anything that may deploy.
 */

/**
 * Words that say a workflow or a job deploys or delivers: to ECS or Amplify, as an OTA update,
 * to TestFlight or a store, or any release. A short word counts only as a word of its own.
 */
const SHIPS =
  /deploy|release|publish|amplify|stallion|testflight|fastlane|codepush|distribut|app ?store|play ?store|google ?play|(^|[^a-z])(ota|ecs|ecr|eas|cd|prod|production|ship|submit|beta|rollout|promote)([^a-z]|$)/i;
const IOS = /(^|[^a-z])ios([^a-z]|$)/i;
const ANDROID = /android/i;
const TESTFLIGHT_JOB = /testflight/i;
const OTA_JOB = /(^|[^a-z])ota([^a-z]|$)|stallion/i;

const fileOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const named = (pattern: RegExp) => (workflow: Pick<Workflow, "name" | "path">) =>
  pattern.test(workflow.name) || pattern.test(fileOf(workflow.path));

export const isDeployWorkflow = named(SHIPS);
export const isIosWorkflow = named(IOS);
export const isAndroidWorkflow = named(ANDROID);
export const isTestflightJob = (job: Pick<WorkflowJob, "name">) => TESTFLIGHT_JOB.test(job.name);
export const isOtaJob = (job: Pick<WorkflowJob, "name">) => OTA_JOB.test(job.name);

/**
 * Whether re-running this run may send its commit to production or to people's phones. A name
 * cannot tell for sure: a workflow called "iOS Build" or "Promote" may publish through its jobs.
 * So every run is taken to, unless it is known not to: a pull request's run, when neither its
 * workflow's name nor any of its jobs' says it deploys. GitHub re-runs a job and the jobs that
 * need it, so any job of the run counts, and a run with more jobs than were read may deploy.
 */
export function mayDeploy(
  run: Pick<WorkflowRun, "name" | "path" | "event">,
  list: { jobs: readonly Pick<WorkflowJob, "name">[]; more: boolean } = { jobs: [], more: false },
): boolean {
  if (run.event !== "pull_request" || list.more) return true;
  return isDeployWorkflow(run) || list.jobs.some((job) => SHIPS.test(job.name));
}
