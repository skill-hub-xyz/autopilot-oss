import { isRecord, type ModelCheckClaims } from "@autopilot/core";
import { safeReason } from "../errors";
import { json, type HttpResponse } from "../http";
import { keepTaskUsage } from "../usage-rollup";
import { checkOfRun, keepReport } from "../web/settings/models";
import { NO_BUCKET, upstreamAws } from "../web/settings/tools";
import type { TaskCall } from "./index";

/**
 * The check of a model an admin asked to add (Settings, Models: web/settings/models.ts): the
 * worker's calls. It asks for its input, the model's id; asks Claude for one word on that model,
 * through the sign-in the runs use; and reports whether Claude answered, with Claude's or its
 * own reason when not. Only the check the document names, still running, may ask or report.
 * Passed, the model is added by itself, in the same write that keeps the check.
 */

const NOTE = "Settings, Models, check";

/** What the worker said: Claude's try, or a failure of the task itself before it tried. Null when it is neither. */
function reportOf(body: unknown): { ok: boolean; said: string } | null {
  if (!isRecord(body)) return null;
  const claude = body.claude;
  if (isRecord(claude) && typeof claude.ok === "boolean" && typeof claude.detail === "string") return { ok: claude.ok, said: claude.detail };
  // A worker that could not try (no token, an image without its users, a crash) says why in its summary.
  if (body.status === "failed" && typeof body.summary === "string") return { ok: false, said: body.summary };
  return null;
}

export async function handleModelCheckTask(call: TaskCall<ModelCheckClaims>): Promise<HttpResponse> {
  const { route, claims, body, deps } = call;
  if (route === "/runs/token") return json(403, { error: "a check of a model needs no GitHub token" });
  if (route === "/runs/upload") return json(404, { error: "a check of a model uploads nothing" });
  const store = deps.ui.store;
  if (!store) return json(409, { error: NO_BUCKET });

  if (route === "/runs/input") {
    try {
      const check = await checkOfRun(deps, store, claims.runId);
      return typeof check === "string" ? json(409, { error: check }) : json(200, { model: check.id });
    } catch (error) {
      deps.recent.note(NOTE, `the check could not be read: ${safeReason(error)}`);
      return upstreamAws();
    }
  }

  // What it used is added up once, as every task's is.
  await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: null });
  const report = reportOf(body);
  if (report === null) return json(400, { error: "the report is not one" });
  let outcome: Awaited<ReturnType<typeof keepReport>>;
  try {
    outcome = await keepReport(deps, store, claims.runId, report);
  } catch (error) {
    deps.recent.note(NOTE, `the report of ${claims.runId} could not be kept: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (outcome === "busy") return upstreamAws();
  if ("refused" in outcome) return json(409, { error: outcome.refused });
  const check = outcome.doc.check;
  deps.recent.note(NOTE, report.ok ? `${check?.id} passed and was added (${claims.runId})` : `${check?.id} failed: ${check?.said} (${claims.runId})`);
  return json(200, { ok: true });
}
