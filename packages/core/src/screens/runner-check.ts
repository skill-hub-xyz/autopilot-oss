/**
 * Runners, Test the runner: one worker started as runs are, which checks what a run needs of its
 * machine and reports (apps/api/src/web/ops/runner-check.ts). Browser-safe: types and words only.
 */

/** What the worker checks, in the order the card lists them. */
export const RUNNER_CHECK_STEPS = ["started", "reached", "saves", "files", "tools", "claude", "ended"] as const;
export type RunnerCheckStepId = (typeof RUNNER_CHECK_STEPS)[number];

/** The steps the worker itself reports: the others the control function sees for itself. */
export const RUNNER_CHECK_REPORTED = ["saves", "files", "tools", "claude"] as const;
export type RunnerCheckReportedId = (typeof RUNNER_CHECK_REPORTED)[number];

/**
 * One step as the card shows it. A note is not a failure: Claude's token not saved yet says so,
 * and the runner itself still passes.
 */
export interface RunnerCheckStep {
  id: RunnerCheckStepId;
  /** "Worker started", "Reached Autopilot". */
  name: string;
  state: "done" | "failed" | "waiting" | "note";
  /** A few words: where, or why not. Empty when there is nothing to add. */
  detail: string;
}

/** GET /api/runners/check: the latest test, admins only. */
export interface RunnerCheckView {
  state: "none" | "running" | "passed" | "failed";
  /** Who started it. Null with no test. */
  by: string | null;
  /** When it started, ISO 8601. Null with no test. */
  at: string | null;
  steps: RunnerCheckStep[];
  /** Where workers run: their own containers on this machine, Jobs in a Kubernetes namespace, or ECS tasks. */
  runtime: "docker" | "kubernetes" | "aws";
}

/** POST /api/runners/check: the test started. */
export interface RunnerCheckStarted {
  runId: string;
}

export const RUNNER_CHECK_NAMES: Readonly<Record<RunnerCheckStepId, string>> = {
  started: "Worker started",
  reached: "Reached Autopilot",
  saves: "Saves disk",
  files: "Autopilot's files",
  tools: "Tools in the image",
  claude: "Claude Code's token",
  ended: "Worker ended",
};
