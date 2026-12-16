import { useState } from "react";
import type { RunnerCheckStep, RunnerCheckView } from "../../api/types";
import { apiGet, apiPost, SignedOutError } from "../../api/client";
import { failureWords, useResource } from "../../api/resource";
import { useSignedIn } from "../../api/signed-in";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import type { Tone } from "../../lib/labels";

/**
 * Runners' Test the runner (admins only): one worker started as a run's is, which checks what a
 * run needs of its machine and reports, then ends (apps/api/src/web/ops/runner-check.ts). The
 * steps fill in as they happen; while one goes, the card reads again every few seconds.
 */

export const RUNNER_CHECK_PATH = "/api/runners/check";
/** While a test goes: its steps come seconds apart. */
const TESTING_REFRESH_MS = 3_000;
const IDLE_REFRESH_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function isRunnerCheck(body: unknown): body is RunnerCheckView {
  return isRecord(body) && typeof body.state === "string" && Array.isArray(body.steps) && (body.runtime === "docker" || body.runtime === "kubernetes" || body.runtime === "aws");
}

const REFUSED: Readonly<Record<string, string>> = {
  "a test is under way": "A test is under way. Its steps show here as it goes.",
  "every agent slot is in use": "Every agent slot is in use. Test again once a run ends.",
  "Autopilot has nowhere to keep the test yet": "Autopilot has nowhere to keep the test yet: its files are not set up.",
};

export function getRunnerCheck(signal?: AbortSignal): Promise<RunnerCheckView> {
  return apiGet(RUNNER_CHECK_PATH, isRunnerCheck, signal, REFUSED);
}

export function startRunnerCheck(): Promise<{ runId: string }> {
  return apiPost(RUNNER_CHECK_PATH, {}, (body): body is { runId: string } => isRecord(body) && typeof body.runId === "string", REFUSED);
}

const STEP_TONE: Readonly<Record<RunnerCheckStep["state"], Tone>> = {
  done: "success",
  failed: "error",
  waiting: "pending",
  note: "attention",
};

const STEP_WORD: Readonly<Record<RunnerCheckStep["state"], string>> = {
  done: "Done",
  failed: "Failed",
  waiting: "Waiting",
  note: "Note",
};

function summary(view: RunnerCheckView, now: number): string {
  const when = view.at === null ? "" : formatAgo(view.at, now);
  if (view.state === "none") {
    if (view.runtime === "docker") return "Starts one worker container as runs start them. It checks it can reach Autopilot, its saves and its files, then ends and is removed.";
    if (view.runtime === "kubernetes") return "Starts one worker job as runs start them. It checks it can reach Autopilot, its saves and its files, then ends and is removed.";
    return "Starts one worker as runs start them. It checks it can reach Autopilot, its saves and its files, then ends.";
  }
  if (view.state === "running") return `Started ${when} by ${view.by}.`;
  if (view.state === "passed") return `Passed ${when}, started by ${view.by}.`;
  return `Failed ${when}, started by ${view.by}.`;
}

/** The card's body for a view: the line, the steps, the button. */
export function RunnerTestBody({
  view,
  now,
  busy,
  error,
  onTest,
}: {
  view: RunnerCheckView;
  now: number;
  busy: boolean;
  error: string | null;
  onTest: () => void;
}) {
  const running = view.state === "running";
  return (
    <div className="runner-test">
      <p className="caption">{summary(view, now)}</p>
      {view.steps.length > 0 && (
        <ol className="runner-test__steps" aria-label="Steps">
          {view.steps.map((step) => (
            <li key={step.id} className="runner-test__step">
              <StatusMark tone={STEP_TONE[step.state]} label={step.name} pulse={step.state === "waiting" && running} />
              <span className="visually-hidden">{STEP_WORD[step.state]}</span>
              {step.detail !== "" && <span className="runner-test__detail">{step.detail}</span>}
            </li>
          ))}
        </ol>
      )}
      <div className="runner-test__actions">
        <Button variant="secondary" size="compact" disabled={busy || running} onClick={onTest}>
          {busy ? "Starting the test…" : running ? "Testing…" : view.state === "none" ? "Test the runner" : "Test again"}
        </Button>
      </div>
      {error !== null && (
        <p className="tool-form__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Runners' side column, for admins: nothing for a member, and nothing until read. */
export function RunnerTestCard() {
  const who = useSignedIn();
  const admin = who?.role === "admin";
  const [fast, setFast] = useState(false);
  const check = useResource(admin ? RUNNER_CHECK_PATH : null, getRunnerCheck, { refreshMs: fast ? TESTING_REFRESH_MS : IDLE_REFRESH_MS });
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const view = check.data;
  const running = view?.state === "running";
  if (running !== fast) setFast(running);
  if (!admin || view === null) return null;

  async function test() {
    setBusy(true);
    setError(null);
    try {
      await startRunnerCheck();
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(failureWords(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Test the runner">
      <RunnerTestBody view={view} now={now} busy={busy} error={error} onTest={() => void test()} />
    </Card>
  );
}
