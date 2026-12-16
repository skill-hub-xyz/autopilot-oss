import { isRecord, type RunnersData } from "@autopilot/core";
import { json, type HttpResponse } from "../../http";
import type { WebCall, WebRoute } from "../route";
import { refuseOthers, viewOf } from "../team/mine";
import { runnersFor } from "../team/shown";
import { environmentsData } from "./environments";
import { releasesData } from "./releases";
import { getRunLog } from "./run-log";
import { getRunnerCheck, startRunnerCheck } from "./runner-check";
import { createCheckTickets, getFailedRun, markFlaky, rerunJob, runnersData } from "./runners";
import { ticketKeysIn } from "./words";

/**
 * Runners, Releases and Environments: the endpoints. A read never fails as a
 * whole: each source in it says when it was read and whether the last try failed.
 */
export const OPS_ROUTES: readonly WebRoute[] = [
  {
    method: "GET",
    path: "/api/runners",
    // Cut to whose tickets the call asks for (web/team/shown.ts).
    handle: async (call) => json(200, await runnersFor(call.deps, (await runnersData(call.deps)) satisfies RunnersData, await viewOf(call))),
  },
  { method: "GET", path: "/api/runners/runs/:id", handle: (call) => onlyTheirs(call, getFailedRun) },
  { method: "GET", path: "/api/runners/runs/:id/log", handle: (call) => onlyTheirs(call, getRunLog) },
  { method: "POST", path: "/api/runners/flaky", handle: markFlaky },
  { method: "POST", path: "/api/runners/rerun", handle: rerunJob },
  { method: "POST", path: "/api/runners/tickets", handle: createCheckTickets },
  // Test the runner: what it starts and what it shows are the install's, so admins only.
  { method: "GET", path: "/api/runners/check", admin: true, handle: getRunnerCheck },
  { method: "POST", path: "/api/runners/check", admin: true, handle: startRunnerCheck },
  { method: "GET", path: "/api/releases", handle: async ({ deps }) => json(200, await releasesData(deps)) },
  { method: "GET", path: "/api/environments", handle: async ({ deps }) => json(200, await environmentsData(deps)) },
];

/**
 * A run's own page, which only its answer ties to a ticket (an agent worker's ticket, or the
 * ticket an Actions run's branch is named for): a member is told whose ticket it is instead.
 */
async function onlyTheirs(call: WebCall, read: (call: WebCall) => Promise<HttpResponse>): Promise<HttpResponse> {
  const answer = await read(call);
  if (call.who.role === "admin" || answer.statusCode !== 200) return answer;
  const body: unknown = JSON.parse(answer.body);
  if (!isRecord(body)) return answer;
  const named = typeof body.ticketKey === "string" ? body.ticketKey : null;
  const key = named ?? ticketKeysIn([typeof body.branch === "string" ? body.branch : "", typeof body.title === "string" ? body.title : ""], call.deps.env.teamKey)[0] ?? null;
  return (await refuseOthers(call, key)) ?? answer;
}
