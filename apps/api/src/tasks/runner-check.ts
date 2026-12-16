import type { RunnerCheckClaims } from "@autopilot/core";
import { safeReason } from "../errors";
import { json, type HttpResponse } from "../http";
import { moveStamp } from "../stamp";
import { CHECK_FILE_KEY, CHECK_LOST_MS, checkText, readCheckDoc, readReport, update, CHECK_KEY } from "../web/ops/runner-check";
import type { TaskCall } from "./index";

/**
 * Test the runner: the worker's calls (web/ops/runner-check.ts). Its first call says it reached
 * Autopilot, and is answered with an address to upload a few known bytes to; its result is what
 * it checked, kept once the upload is read back. Only the test the record names may call.
 */

const NOTE = "Runners, Test the runner";
/** How long the upload's address holds. */
const UPLOAD_SECONDS = 300;

export async function handleRunnerCheckTask(call: TaskCall<RunnerCheckClaims>): Promise<HttpResponse> {
  const { route, claims, body, deps } = call;
  if (route === "/runs/token") return json(403, { error: "a runner test needs no GitHub token" });
  if (route === "/runs/upload") return json(404, { error: "a runner test is given its upload with its input" });
  const objects = deps.ui.ops.checks ?? null;
  if (!objects) return json(409, { error: "Autopilot has nowhere to keep the test yet" });
  try {
    const read = await objects.getJsonTagged(CHECK_KEY);
    const doc = read === null ? null : readCheckDoc(read.value);
    if (doc?.runId !== claims.runId || doc.report) return json(409, { error: "another test took this one's place" });
    if (deps.now() - Date.parse(doc.startedAt) > CHECK_LOST_MS) return json(409, { error: "this test ran out of time" });

    if (route === "/runs/input") {
      const text = checkText(claims.runId);
      const bytes = Buffer.byteLength(text);
      const url = await objects.uploadUrl(CHECK_FILE_KEY, "text/plain", UPLOAD_SECONDS, { bytes });
      const reachedAt = new Date(deps.now()).toISOString();
      await update(deps, claims.runId, (now) => (now.reachedAt ? null : { ...now, reachedAt }));
      await moveStamp(deps).catch(() => undefined);
      return json(200, { text, upload: { url, contentType: "text/plain", bytes } });
    }

    const report = readReport(body);
    if (report === null) return json(400, { error: "the report is not one" });
    const landed = await objects
      .getBytes(CHECK_FILE_KEY, 1_000)
      .then((got: Uint8Array | null) => got !== null && Buffer.from(got).toString("utf8") === checkText(claims.runId))
      .catch(() => false);
    const at = new Date(deps.now()).toISOString();
    const kept = await update(deps, claims.runId, (now) => (now.report ? null : { ...now, reachedAt: now.reachedAt ?? at, report: { at, ...report, landed } }));
    if (!kept) return json(409, { error: "another test took this one's place" });
    await moveStamp(deps).catch(() => undefined);
    const failed = report.steps.filter((step) => !step.ok && step.id !== "claude").map((step) => step.id);
    deps.recent.note(NOTE, `${claims.runId}: ${failed.length === 0 && landed ? "passed" : `failed (${[...failed, ...(landed ? [] : ["files"])].join(", ")})`}`);
    return json(200, { ok: true });
  } catch (error) {
    deps.recent.note(NOTE, `the worker's call could not be answered: ${safeReason(error)}`);
    return json(502, { error: "upstream" });
  }
}
