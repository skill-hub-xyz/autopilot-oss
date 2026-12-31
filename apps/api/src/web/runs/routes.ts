import { ASK_LIMITS, type ActiveRuns } from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import { postToTicket } from "../development/features";
import type { WebCall, WebRoute } from "../route";
import { viewOf } from "../team/mine";
import { activeFor } from "../team/shown";
import { runEvents } from "./events";
import { activeRuns } from "./provide";
import { answerRun, messageRun, saidRun, type Restart } from "./sessions";
import { stopRun } from "./stop";
import { screenshotLinks } from "./screenshots";
import { ticketRuns } from "./tickets";
import { transcriptLink } from "./transcript";

/** The most an answer's body may take, in bytes: ASK_LIMITS.answerBytes, and JSON's escapes besides. */
export const ANSWER_BODY_BYTES = 1_000_000;
/** The most a message's body may take: ASK_LIMITS.message characters of three bytes, each escaped at worst to six. */
export const MESSAGE_BODY_BYTES = 6 * ASK_LIMITS.message + 1_000;

/** The live run screen: the endpoints. */
export const RUNS_ROUTES: readonly WebRoute[] = [
  { method: "GET", path: "/api/runs/active", handle: (call) => active(call) },
  { method: "GET", path: "/api/tickets/:key/runs", ticket: "key", reviewers: true, handle: ticketRuns },
  { method: "GET", path: "/api/runs/:id/events", ticket: "run", reviewers: true, handle: runEvents },
  { method: "POST", path: "/api/runs/:id/stop", ticket: "run", handle: stopRun },
  { method: "GET", path: "/api/runs/:id/transcript", ticket: "run", reviewers: true, handle: transcriptLink },
  { method: "GET", path: "/api/runs/:id/screenshots", ticket: "run", reviewers: true, handle: screenshotLinks },
  // An answer to four questions, each in the person's own words, is the largest body: what
  // ASK_LIMITS.answerBytes lets through, with room for JSON's escapes. A body this size is far
  // inside what a Lambda takes (6 MB).
  { method: "POST", path: "/api/runs/:id/answer", ticket: "run", handle: (call) => answerRun(call, restartWithAnswer), maxBytes: ANSWER_BODY_BYTES },
  { method: "POST", path: "/api/runs/:id/messages", ticket: "run", handle: messageRun, maxBytes: MESSAGE_BODY_BYTES },
  { method: "GET", path: "/api/runs/:id/said", ticket: "run", reviewers: true, handle: saidRun },
];

async function active(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  try {
    const body: ActiveRuns = { runs: await activeRuns(deps), generatedAt: new Date(deps.now()).toISOString() };
    // Cut to whose tickets the call asks for (web/team/shown.ts).
    return json(200, await activeFor(deps, body, await viewOf(call)));
  } catch (error) {
    deps.recent.note("GET /api/runs/active", `ECS could not list the tasks: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "ECS" });
  }
}

/** An answer given once the run is over starts the ticket's next run, as Answer on the feature's page does. */
const restartWithAnswer: Restart = (ticketKey, text, postKey, login, deps) =>
  postToTicket("answer", ticketKey, { text, key: postKey }, login, deps);
