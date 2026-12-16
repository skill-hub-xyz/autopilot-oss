import { RUNS_AT_ONCE_MAX, isRecord, type RunsAtOnceData } from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import type { ConfigStore } from "../../store";
import type { WebCall } from "../route";
import { NO_BUCKET, upstreamAws } from "./tools";

/**
 * How many runs may go at once, as a person sets it in Settings, under Runs: one document in the
 * bucket, config/runs-at-once.json, `{ v: 1, limit, by, at }`. `limit` is a whole number from 1
 * to RUNS_AT_ONCE_MAX, or null for no limit. Nothing kept is no limit: that is the default.
 *
 * Every worker task counts against it: a ticket's run, and a task that belongs to no ticket (a
 * draft, a Codex review, an explanation of a fix, a tool test). Each check before a start reads
 * it afresh, as the pause switch is read, so a change holds for the very next start on every copy
 * of the function, and nothing has to be deployed.
 */

export interface RunsAtOnce {
  /** How many may go at once. Null: no limit. */
  limit: number | null;
  /** Who set it last, by GitHub login. */
  by: string | null;
  /** ISO 8601 */
  at: string | null;
}

const NO_LIMIT: RunsAtOnce = { limit: null, by: null, at: null };

const WHAT = "POST /api/settings/runs-at-once";

/** What a save says when it asks for something a person may not set. */
export const LIMIT_WRONG = `say limit: a whole number from 1 to ${RUNS_AT_ONCE_MAX}, or null for no limit`;

/** Whether a value is a limit a person may set: a whole number from 1 to RUNS_AT_ONCE_MAX. */
export const isRunLimit = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= RUNS_AT_ONCE_MAX;

/**
 * The setting in a kept document. Nothing kept is no limit, and so is a document that cannot be
 * understood: a setting that cannot be read holds no run back, and the next save writes over it.
 */
export function runsAtOnceOf(value: unknown): RunsAtOnce {
  if (!isRecord(value) || (value.limit !== null && !isRunLimit(value.limit))) return NO_LIMIT;
  return {
    limit: value.limit,
    by: typeof value.by === "string" ? value.by : null,
    at: typeof value.at === "string" ? value.at : null,
  };
}

/** The setting as kept. Without a bucket nothing can have been set. Throws when the bucket cannot be read. */
export async function readRunsAtOnce(store: ConfigStore | null): Promise<RunsAtOnce> {
  return store ? runsAtOnceOf(await store.get("runs-at-once")) : NO_LIMIT;
}

export async function writeRunsAtOnce(
  store: ConfigStore,
  limit: number | null,
  by: string,
  now: number,
): Promise<RunsAtOnce> {
  const setting: RunsAtOnce = { limit, by, at: new Date(now).toISOString() };
  await store.put("runs-at-once", { v: 1, ...setting });
  return setting;
}

/**
 * The limit a check before a start goes by, and what the frame shows: null when there is none.
 * It never fails its caller. A setting that cannot be read limits nothing, and the self-check's
 * list of decisions says why.
 */
export async function runLimit(deps: Deps, where: string): Promise<number | null> {
  try {
    return (await readRunsAtOnce(deps.ui.store)).limit;
  } catch (error) {
    deps.recent.note(where, `runs at once could not be read, so nothing limits the runs: ${safeReason(error)}`);
    return null;
  }
}

const dataOf = (setting: RunsAtOnce, deps: Deps): RunsAtOnceData => ({
  limit: setting.limit,
  changedBy: setting.by,
  changedAt: setting.at,
  canSave: deps.ui.store !== null,
  generatedAt: new Date(deps.now()).toISOString(),
});

/** GET /api/settings/runs-at-once */
export async function getRunsAtOnce(deps: Deps): Promise<HttpResponse> {
  try {
    return json(200, dataOf(await readRunsAtOnce(deps.ui.store), deps));
  } catch (error) {
    deps.recent.note("GET /api/settings/runs-at-once", `the setting could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/**
 * POST /api/settings/runs-at-once: `{ "limit": 3 }` lets at most three go at once, and
 * `{ "limit": null }` lifts the limit. It answers with the setting as kept now.
 */
export async function saveRunsAtOnce({ body, who, deps }: WebCall): Promise<HttpResponse> {
  if (!isRecord(body) || !("limit" in body) || (body.limit !== null && !isRunLimit(body.limit))) {
    return json(400, { error: LIMIT_WRONG });
  }
  const store = deps.ui.store;
  // Kept in one copy's memory, a limit would hold for some starts and not for others.
  if (!store) return json(409, { error: NO_BUCKET });
  try {
    const setting = await writeRunsAtOnce(store, body.limit, who.login, deps.now());
    deps.recent.note(WHAT, `${who.login} set runs at once to ${setting.limit ?? "no limit"}`);
    return json(200, dataOf(setting, deps));
  } catch (error) {
    deps.recent.note(WHAT, `the setting could not be saved: ${safeReason(error)}`);
    return upstreamAws();
  }
}
