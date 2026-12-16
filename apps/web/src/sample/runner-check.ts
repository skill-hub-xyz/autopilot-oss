import { RUNNER_CHECK_NAMES, type RunnerCheckStep, type RunnerCheckStepId, type RunnerCheckView } from "@autopilot/core/screens";
import type { SampleRoute } from "./registry";

/**
 * Runners' Test the runner (GET and POST /api/runners/check), made up. `?sample=` picks a case:
 * - none: a test that passed four minutes ago, with Claude's token not saved yet (a note);
 * - `runner-none`: no test yet;
 * - `runner-running`: a test under way, two steps done;
 * - `runner-failed`: the saves disk is not mounted;
 * - `runner-aws`: a test that passed, of workers on ECS;
 * - `runner-kubernetes`: a test that passed, of workers as Kubernetes jobs, on an install without saves (a note).
 */

const MINUTE = 60_000;

const step = (id: RunnerCheckStepId, state: RunnerCheckStep["state"], detail = ""): RunnerCheckStep => ({ id, name: RUNNER_CHECK_NAMES[id], state, detail });

export function sampleRunnerCheck(scenario: string | null, now = Date.now()): RunnerCheckView {
  const runtime = scenario === "runner-aws" ? "aws" : scenario === "runner-kubernetes" ? "kubernetes" : "docker";
  if (scenario === "runner-none") return { state: "none", by: null, at: null, steps: [], runtime };
  const at = new Date(now - (scenario === "runner-running" ? 0.3 : 4) * MINUTE).toISOString();
  const by = "jordan";
  if (scenario === "runner-running") {
    return {
      state: "running",
      by,
      at,
      runtime,
      steps: [
        step("started", "done"),
        step("reached", "done"),
        step("saves", "waiting"),
        step("files", "waiting"),
        step("tools", "waiting"),
        step("claude", "waiting"),
        step("ended", "waiting"),
      ],
    };
  }
  const failed = scenario === "runner-failed";
  return {
    state: failed ? "failed" : "passed",
    by,
    at,
    runtime,
    steps: [
      step("started", "done"),
      step(
        "reached",
        "done",
        runtime === "docker" ? "At api:8080, on the install's network" : runtime === "kubernetes" ? "At autopilot-api:8080, in the cluster" : "At the control function's address",
      ),
      failed
        ? step("saves", "failed", "No saves disk is mounted: a run's work is lost if its worker stops.")
        : runtime === "kubernetes"
          ? step("saves", "note", "Off for this install: a run whose worker is lost starts its work again.")
          : step("saves", "done", "Writable at /mnt/autopilot"),
      step("files", "done", "An upload was taken"),
      step("tools", "done", "git, Node, Claude Code and Codex, and the users that keep them apart"),
      runtime === "docker"
        ? step("claude", "note", "Not saved yet: runs need it. Add it in Settings, Connectors.")
        : step("claude", "done", "Given to the worker, as runs get it"),
      step("ended", "done", runtime === "docker" ? "Its container was removed." : runtime === "kubernetes" ? "Its job is removed within a minute." : ""),
    ],
  };
}

export const RUNNER_CHECK_SAMPLES: readonly SampleRoute[] = [
  { method: "GET", path: "/api/runners/check", answer: ({ scenario }) => ({ status: 200, body: sampleRunnerCheck(scenario) }) },
  { method: "POST", path: "/api/runners/check", answer: () => ({ status: 200, body: { runId: "0a1b2c3d4e5f" } }) },
];
