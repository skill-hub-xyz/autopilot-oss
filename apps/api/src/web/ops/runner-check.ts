import { randomBytes } from "node:crypto";
import {
  RUNNER_CHECK_NAMES,
  RUNNER_CHECK_REPORTED,
  isRecord,
  redact,
  type RunnerCheckReportedId,
  type RunnerCheckStep,
  type RunnerCheckStepId,
  type RunnerCheckView,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, publicBaseUrl, type HttpResponse } from "../../http";
import { launchTask } from "../../launch";
import type { Deps } from "../../ports";
import { moveStamp } from "../../stamp";
import type { WebCall } from "../route";

/**
 * Runners, Test the runner (admins only): one worker started as a run's is, with the same
 * settings and secrets, which checks what a run needs of its machine and reports, then ends.
 *
 * What the control function sees for itself: the worker started, it called Autopilot at the
 * address it was given, and it ended (on docker its container is then removed, on kubernetes its
 * Job). What the worker
 * reports: the saves disk takes a file, Autopilot's files take an upload (read back here to be
 * sure it landed), the image holds its tools and users, and whether Claude's token is saved
 * (only whether: it is never asked anything, and a token not saved yet is a note, not a failure).
 *
 * One test at a time: the record is written with a conditional write, so two clicks at once
 * start one. A test that has not reported in CHECK_LOST_MS has failed.
 */

export const CHECK_KEY = "config/runner-check.json";
/** What the worker uploads, and where: read back once it reports. */
export const CHECK_FILE_KEY = "config/runner-check.txt";
export const CHECK_LOST_MS = 10 * 60_000;
const NOTE = "Runners, Test the runner";

interface ReportedStep {
  id: RunnerCheckReportedId;
  ok: boolean;
  detail: string;
}

export interface RunnerCheckDoc {
  v: 1;
  runId: string;
  startedAt: string;
  by: string;
  taskArn: string;
  /** When the worker first called Autopilot. */
  reachedAt?: string;
  report?: {
    at: string;
    /** The address the worker called Autopilot at, as it said. */
    control: string;
    steps: ReportedStep[];
    /** The upload was read back, as sent. */
    landed: boolean;
  };
}

const ISO = (ms: number) => new Date(ms).toISOString();

export function readCheckDoc(value: unknown): RunnerCheckDoc | null {
  if (!isRecord(value) || value.v !== 1) return null;
  if (typeof value.runId !== "string" || typeof value.startedAt !== "string" || typeof value.by !== "string" || typeof value.taskArn !== "string") return null;
  return value as unknown as RunnerCheckDoc;
}

/** The text the worker uploads for one test: read back, it proves the upload landed. */
export const checkText = (runId: string) => `Autopilot runner check ${runId}\n`;

const DETAIL_MAX = 300;
const cleanDetail = (text: string) => redact(text).replace(/\s+/g, " ").trim().slice(0, DETAIL_MAX);

/** The worker's report, or null when it is not one. */
export function readReport(body: unknown): { control: string; steps: ReportedStep[] } | null {
  if (!isRecord(body) || !Array.isArray(body.steps) || typeof body.control !== "string") return null;
  const steps: ReportedStep[] = [];
  for (const id of RUNNER_CHECK_REPORTED) {
    const one = body.steps.find((step) => isRecord(step) && step.id === id);
    if (!isRecord(one) || typeof one.ok !== "boolean" || typeof one.detail !== "string") return null;
    steps.push({ id, ok: one.ok, detail: cleanDetail(one.detail) });
  }
  return { control: cleanDetail(body.control).slice(0, 120), steps };
}

/**
 * The card's view of the latest test. `task` is what the launcher says of its worker now: null
 * when it says nothing (ended long ago, or not asked).
 */
export function checkView(
  doc: RunnerCheckDoc | null,
  task: { lastStatus: string; stopCode?: string; stoppedReason?: string; containerReason?: string } | null,
  now: number,
  runtime: RunnerCheckView["runtime"],
  options: { noSaves?: boolean } = {},
): RunnerCheckView {
  if (doc === null) return { state: "none", by: null, at: null, steps: [], runtime };
  const step = (id: RunnerCheckStepId, state: RunnerCheckStep["state"], detail = ""): RunnerCheckStep => ({ id, name: RUNNER_CHECK_NAMES[id], state, detail });
  const ended = task?.lastStatus === "STOPPED";
  const lost = !doc.report && now - Date.parse(doc.startedAt) > CHECK_LOST_MS;
  const failedToStart = ended && task?.stopCode === "TaskFailedToStart";
  const why = cleanDetail(task?.containerReason || task?.stoppedReason || "");
  const gone = ended || lost;

  const steps: RunnerCheckStep[] = [];
  const started = doc.reachedAt !== undefined || doc.report !== undefined || (task !== null && !failedToStart && task.lastStatus !== "PENDING" && task.lastStatus !== "PROVISIONING");
  steps.push(started ? step("started", "done") : step("started", gone ? "failed" : "waiting", failedToStart || gone ? why || "It did not start." : ""));
  steps.push(
    doc.reachedAt !== undefined
      ? step("reached", "done", doc.report ? `At ${doc.report.control}` : "")
      : step("reached", gone && started ? "failed" : "waiting", gone && started ? "The worker never called Autopilot. Check the address workers are given." : ""),
  );
  for (const id of RUNNER_CHECK_REPORTED) {
    const reported = doc.report?.steps.find((one) => one.id === id);
    if (!reported) {
      steps.push(step(id, gone ? "failed" : "waiting", gone && doc.reachedAt !== undefined ? "The worker ended before it reported." : ""));
      continue;
    }
    if (id === "files" && reported.ok && !doc.report!.landed) {
      steps.push(step(id, "failed", "The upload was taken, but Autopilot could not read it back."));
      continue;
    }
    // Claude's token not saved yet is no fault of the runner's, nor are saves the install chose not to have.
    if (id === "saves" && !reported.ok && options.noSaves) {
      steps.push(step(id, "note", "Off for this install: a run whose worker is lost starts its work again."));
      continue;
    }
    steps.push(step(id, reported.ok ? "done" : id === "claude" ? "note" : "failed", reported.detail));
  }
  steps.push(
    ended
      ? step("ended", "done", runtime === "docker" ? "Its container was removed." : runtime === "kubernetes" ? "Its job is removed within a minute." : "")
      : step("ended", lost ? "failed" : "waiting", lost ? "It did not report within 10 minutes." : ""),
  );
  const failed = steps.some((one) => one.state === "failed");
  const state = failed ? "failed" : steps.every((one) => one.state === "done" || one.state === "note") ? "passed" : "running";
  return { state, by: doc.by, at: doc.startedAt, steps, runtime };
}

async function readDoc(deps: Deps): Promise<{ doc: RunnerCheckDoc | null; etag: string | null } | null> {
  const objects = deps.ui.ops.checks ?? null;
  if (!objects) return null;
  const read = await objects.getJsonTagged(CHECK_KEY);
  return read === null ? { doc: null, etag: null } : { doc: readCheckDoc(read.value), etag: read.etag };
}

/** The view as it is now: the record, and what the launcher says of its worker. */
export async function runnerCheckNow(deps: Deps): Promise<RunnerCheckView | null> {
  const read = await readDoc(deps);
  if (read === null) return null;
  const doc = read.doc;
  const task = doc && doc.taskArn ? await deps.launcher.describe(doc.taskArn).catch(() => null) : null;
  return checkView(doc, task, deps.now(), deps.env.runtime ?? "aws", { noSaves: deps.env.noSaves === true });
}

const NO_FILES = "Autopilot has nowhere to keep the test yet";

/** GET /api/runners/check. */
export async function getRunnerCheck({ deps }: WebCall): Promise<HttpResponse> {
  try {
    const view = await runnerCheckNow(deps);
    return view === null ? json(409, { error: NO_FILES }) : json(200, view);
  } catch (error) {
    deps.recent.note(NOTE, `the test could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream" });
  }
}

/** POST /api/runners/check: starts a test, unless one is under way. */
export async function startRunnerCheck({ deps, request, who }: WebCall): Promise<HttpResponse> {
  const objects = deps.ui.ops.checks ?? null;
  if (!objects) return json(409, { error: NO_FILES });
  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) return json(409, { error: "the control function does not know its own address" });
  const runId = randomBytes(6).toString("hex");
  try {
    const read = await readDoc(deps);
    if (read === null) return json(409, { error: NO_FILES });
    if (read.doc !== null) {
      const now = await runnerCheckNow(deps);
      if (now?.state === "running") return json(409, { error: "a test is under way" });
    }
    const doc: RunnerCheckDoc = { v: 1, runId, startedAt: ISO(deps.now()), by: who.login, taskArn: "" };
    const condition = read.etag === null ? { ifNoneMatch: "*" as const } : { ifMatch: read.etag };
    if ((await objects.putJsonIf(CHECK_KEY, doc, condition)) === null) return json(409, { error: "a test is under way" });
    const outcome = await launchTask({ deps, claims: { v: 1, kind: "runner-check", runId }, baseUrl });
    if (outcome.outcome === "busy") {
      // As it was before: the test never started.
      await objects.putJson(CHECK_KEY, read.doc ?? { v: 0 }).catch(() => undefined);
      return json(409, { error: "every agent slot is in use" });
    }
    await update(deps, runId, (now) => ({ ...now, taskArn: outcome.taskArn }));
  } catch (error) {
    deps.recent.note(NOTE, `the test could not be started: ${safeReason(error)}`);
    return json(502, { error: "upstream" });
  }
  deps.recent.note(NOTE, `${who.login} started a test of the runner, ${runId}`);
  await moveStamp(deps).catch(() => undefined);
  return json(200, { runId });
}

/** Changes the test's record when it is still this test's. False: another took its place. */
export async function update(deps: Deps, runId: string, change: (doc: RunnerCheckDoc) => RunnerCheckDoc | null): Promise<boolean> {
  const objects = deps.ui.ops.checks ?? null;
  if (!objects) return false;
  for (let tries = 0; tries < 5; tries++) {
    const read = await objects.getJsonTagged(CHECK_KEY);
    const doc = read === null ? null : readCheckDoc(read.value);
    if (read === null || doc === null || doc.runId !== runId) return false;
    const next = change(doc);
    if (next === null) return false;
    if ((await objects.putJsonIf(CHECK_KEY, next, { ifMatch: read.etag })) !== null) return true;
  }
  return false;
}
