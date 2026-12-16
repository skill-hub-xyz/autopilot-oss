import { readEnded, readUsage, redact, type PlanReadClaims } from "@autopilot/core";
import { safeReason } from "../errors";
import { json, type HttpResponse } from "../http";
import { keepTaskUsage } from "../usage-rollup";
import { changeStatus } from "../usage-status";
import { moveStamp } from "../stamp";
import type { TaskCall } from "./index";

/**
 * The read-the-plan task's calls (web/usage/read.ts starts it): it asks for its input (there is
 * none to give), makes one small Claude Code call on the cheapest model, and hands in what that
 * call used (as its own step, plan_read) with the plan's reading it brought and how Claude signed
 * in, or one plain line saying why it could not. Its use is added up as every task's is; its
 * reading is kept as the read's (`from` "read"); the read is then ended, failed when it brought
 * no reading.
 */

const NOTE = "usage, fresh read";
const LINE_MAX = 300;

export async function handlePlanReadTask(call: TaskCall<PlanReadClaims>): Promise<HttpResponse> {
  const { route, claims, body, deps } = call;
  if (route === "/runs/token") return json(403, { error: "a read of the plan needs no GitHub token" });
  if (route === "/runs/upload") return json(404, { error: "a read of the plan uploads nothing" });
  if (route === "/runs/input") return json(200, {});

  await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: null }, { from: "read" });
  const given = typeof body === "object" && body !== null ? (body as { usage?: unknown; failed?: unknown }) : {};
  const readings = (readUsage(given.usage) ?? []).flatMap((one) => one.limits ?? []);
  // The worker cleaned it already; it is cleaned again here, as it is kept and shown.
  const said = typeof given.failed === "string" ? redact(given.failed).replace(/\s+/g, " ").trim().slice(0, LINE_MAX) : "";
  const failed = readings.length > 0 ? null : said || "Claude answered, but the plan sent no reading.";
  try {
    // A person's own plan's read ends in that plan's status (Team, step 4).
    if (await changeStatus(deps, (doc) => readEnded(doc, claims.runId, deps.now(), failed), claims.person ?? "shared")) await moveStamp(deps).catch(() => undefined);
  } catch (error) {
    deps.recent.note(NOTE, `the end of read ${claims.runId} was not kept: ${safeReason(error)}`);
  }
  if (failed !== null) deps.recent.note(NOTE, `read ${claims.runId} brought no reading: ${failed}`);
  return json(200, { ok: true });
}
