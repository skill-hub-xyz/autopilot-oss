import { isRecord, type RunnersData } from "@autopilot/core";
import { json, type HttpResponse } from "../../http";
import type { WebCall, WebRoute } from "../route";
import { refuseOthers, viewOf } from "../team/mine";
import { isReviewer } from "../team/reviewers";
import { refuseWorkerLog } from "../team/run-door";
import { runnersFor } from "../team/shown";
import { AGENT_ID } from "./agent-log";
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
    // Cut to whose tickets, and drafts, the call asks for (web/team/shown.ts).
    handle: async (call) => {
      const { data, drafts } = await runnersData(call.deps);
      return json(200, await runnersFor(call.deps, data satisfies RunnersData, await viewOf(call), drafts));
    },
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
 * ticket an Actions run's branch is named for): a member is told whose ticket it is instead,
 * unless they review it. One that names no ticket is every member's, as Runners lists it to every
 * member, but for an agent worker whose run is one person's (a draft) or a ticket's after all
 * (team/run-door.ts).
 */
async function onlyTheirs(call: WebCall, read: (call: WebCall) => Promise<HttpResponse>): Promise<HttpResponse> {
  const answer = await read(call);
  if (call.who.role === "admin" || answer.statusCode !== 200) return answer;
  const body: unknown = JSON.parse(answer.body);
  if (!isRecord(body)) return answer;
  const named = typeof body.ticketKey === "string" ? body.ticketKey : null;
  const key = named ?? ticketKeysIn([typeof body.branch === "string" ? body.branch : "", typeof body.title === "string" ? body.title : ""], call.deps.env.teamKey)[0] ?? null;
  if (key === null) {
    const task = AGENT_ID.exec(call.params.id ?? "")?.[1];
    return (task === undefined ? null : await refuseWorkerLog(call, task)) ?? answer;
  }
  const refused = await refuseOthers(call, key);
  // A reviewer of the ticket reads its runs, as its person does (team/reviewers.ts).
  if (refused && (await isReviewer(call.deps, key.toUpperCase(), call.who))) return answer;
  return refused ?? answer;
}
