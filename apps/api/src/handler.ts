import { WORKER_BODY_MAX_BYTES, isRecord } from "@autopilot/core";
import { safeReason } from "./errors";
import { applySetup, handleGitHubWebhook } from "./first-run";
import { json, parseHttpEvent, publicBaseUrl, type HttpRequest, type HttpResponse } from "./http";
import { runNextJob } from "./next";
import type { Deps } from "./ports";
import { handleRunRoute } from "./runs";
import { selfcheck } from "./selfcheck";
import { moveStamp } from "./stamp";
import { applyTeamKey } from "./web/settings/connector-config";
import { applyModels } from "./web/settings/models";
import { applyRepositories, handedRepositories } from "./web/settings/repositories";
import { upstreamAws } from "./web/settings/tools";
import { fixWrites } from "./web/development/conflict-fixes";
import { securityWrites } from "./web/security/store";
import { runStartJob } from "./start";
import { tick } from "./tick";
import { runWatchJob } from "./watch";
import { handleWebRoute, isWebRoute } from "./web";
import { handleLinearWebhook } from "./webhook";

/** A ticket's full text travels in Linear's webhook body. Workers send far less. */
const MAX_WEBHOOK_BYTES = 2_000_000;
/** What a worker may send in one call: the same limit the worker measures its result against. */
const MAX_WORKER_BYTES = WORKER_BODY_MAX_BYTES;

/**
 * The worker's calls that change what a screen shows, once they are taken: it is up and has its
 * input, Claude asks or withdraws a question, it opened its pull request, the run's result, its
 * own account of its fix.
 * They move the change stamp (stamp.ts). A token, an upload's address and a session's looks for
 * answers change nothing. A task's calls come the same way: a fix of a pull request's conflicts
 * that is up, and its result, show on the ticket's page.
 */
const WORKER_REPORTS: ReadonlySet<string> = new Set([
  "POST /runs/input",
  "POST /runs/pull",
  "POST /runs/result",
  "POST /runs/explanation",
  "POST /runs/ask",
  "POST /runs/ask/close",
]);

/**
 * One function, two doors.
 *
 * The public door is the function URL: anyone can knock, so every route checks who is
 * calling (Linear's signature, a run token, or a person's session from the web app).
 *
 * The private door is a direct invocation, which AWS allows only to this function's own
 * role, to the deploy role and to EventBridge's one-minute timer: the three jobs the function
 * hands itself (start a run, start the next part of a plan, watch a task), the self-check and
 * the tick. A request through the URL always has the HTTP shape, so it can never pose as one
 * of those.
 */
/** What Lambda says of the call: how much of the function's time is left, in ms. Left out in tests. */
export interface CallContext {
  timeLeft?: () => number;
}

export async function handle(event: unknown, deps: Deps, call: CallContext = {}): Promise<unknown> {
  // The team key a person set in Settings, in place of the environment's, and the repositories
  // set there. Until both have been read once, no work that depends on them is done.
  // And what a first-run setup kept: its address and first admin (first-run.ts), which also
  // prints the setup code in the log the first time this copy finds the install not set up.
  // The models added in Settings, Models are read alongside, and hold nothing back (models.ts):
  // afresh for work that settles the model of a new run, which never sees the change stamp.
  const request = parseHttpEvent(event);
  const fresh = settlesModels(event, request);
  const [team, repos] = await Promise.all([applyTeamKey(deps), applyRepositories(deps), applySetup(deps), applyModels(deps, { fresh })]);
  const teamKnown = team && repos;
  if (request) {
    if (!teamKnown) {
      const unknown = teamUnknown(request);
      if (unknown) return unknown;
    }
    return handleHttp(request, deps);
  }
  // A start or next-part job is run again by Lambda when it fails: it waits for the team.
  if (!teamKnown && isRecord(event) && (event.kind === "start" || event.kind === "next")) {
    deps.recent.note(`${event.kind} job`, "failed: the team and repositories set in Settings could not be read yet");
    throw new Error("the team and repositories set in Settings could not be read yet");
  }
  if (isRecord(event) && event.kind === "start") {
    try {
      const outcome = await runStartJob(event, deps);
      deps.recent.note(
        "start job",
        outcome.outcome === "started"
          ? `started run ${outcome.runId}`
          : `${outcome.outcome}: ${outcome.reason}`,
      );
      // A run started, or the ticket was told why not: the screens that show the ticket read again.
      if (outcome.outcome !== "ignored") await moveStamp(deps);
      return outcome;
    } catch (error) {
      deps.recent.note("start job", `failed: ${safeReason(error)}`);
      throw error;
    }
  }
  if (isRecord(event) && event.kind === "next") {
    try {
      const outcome = await runNextJob(event, deps);
      deps.recent.note(
        "next part job",
        outcome.outcome === "started"
          ? `started run ${outcome.runId}`
          : `${outcome.outcome}: ${outcome.reason}`,
      );
      if (outcome.outcome !== "ignored") await moveStamp(deps);
      return outcome;
    } catch (error) {
      // Lambda runs a failed job again. The part's run has a fixed id, so that is safe.
      deps.recent.note("next part job", `failed: ${safeReason(error)}`);
      throw error;
    }
  }
  if (isRecord(event) && event.kind === "watch") {
    // Never fails: Lambda runs a failed job again, and a second watcher helps nobody.
    try {
      const outcome = await runWatchJob(event, deps);
      if (outcome) deps.recent.note("watch", outcome);
      return { outcome: outcome ?? "still watching" };
    } catch (error) {
      deps.recent.note("watch", `failed: ${safeReason(error)}`);
      return { outcome: "failed" };
    }
  }
  if (isRecord(event) && event.kind === "selfcheck") return selfcheck(deps);
  if (isRecord(event) && event.autopilot === "tick") return tick(deps, { teamKnown, ...(call.timeLeft ? { timeLeft: call.timeLeft } : {}) });
  throw new Error("Unknown event");
}

/**
 * Whether this is work that settles the model of a new run outside a web call: a start job, a
 * next-part job, the tick, or Linear's webhook. A web call goes by the change stamp (web.ts).
 */
function settlesModels(event: unknown, request: HttpRequest | null): boolean {
  if (request) return request.method === "POST" && request.path.replace(/\/+$/, "") === "/webhooks/linear";
  return isRecord(event) && (event.kind === "start" || event.kind === "next" || event.autopilot === "tick");
}

/**
 * What a copy that has not yet read the team set in Settings answers, rather than act on a guess:
 * Linear's webhook gets 503 and sends it again; the web app's data calls fail as they do when
 * the bucket cannot be reached. Signing in and a worker's calls do not depend on the team.
 */
function teamUnknown(request: HttpRequest): HttpResponse | null {
  if (request.method === "POST" && request.path.replace(/\/+$/, "") === "/webhooks/linear") {
    return json(503, { error: "the team and repositories set in Settings could not be read yet; send again" });
  }
  if (request.path.startsWith("/api/")) return upstreamAws();
  return null;
}

async function handleHttp(request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  // Home may start a stopped run again (watch.ts): the new run calls back where this came in.
  const base = publicBaseUrl(request, deps.publicBaseUrl);
  if (base) deps.webMemory.callbackBase = base;
  const path = request.path.length > 1 ? request.path.replace(/\/+$/, "") : request.path;
  const route = `${request.method} ${path}`;
  try {
    switch (route) {
      case "GET /health":
        return json(200, { ok: true });
      case "POST /webhooks/github":
        if (request.rawBody.length > MAX_WEBHOOK_BYTES) return json(413, { error: "too large" });
        return await handleGitHubWebhook(request, deps);
      case "POST /webhooks/linear":
        if (request.rawBody.length > MAX_WEBHOOK_BYTES) return json(413, { error: "too large" });
        return await handleLinearWebhook(request, deps);
      case "POST /runs/input":
      case "POST /runs/token":
      case "POST /runs/pull":
      case "POST /runs/result":
      case "POST /runs/upload":
      case "POST /runs/archive":
      case "POST /runs/explanation":
      case "POST /runs/review":
      case "POST /runs/base-failures":
      case "POST /runs/skill-copy":
      case "POST /runs/claude-token":
      case "POST /runs/security":
      case "POST /runs/screenshots":
      case "POST /runs/ticket":
      case "POST /runs/repository":
      case "POST /runs/files":
      case "POST /runs/resume":
      case "POST /runs/limit":
      case "POST /runs/ask":
      case "POST /runs/ask/close":
      case "GET /runs/answer":
      case "GET /runs/messages": {
        if (request.rawBody.length > MAX_WORKER_BYTES) return json(413, { error: "too large" });
        const before = fixWrites(deps);
        const securityBefore = securityWrites(deps);
        // A worker's input carries the repositories in force: it goes by them as this function does.
        const answered = await handleRunRoute({ ...request, path }, deps);
        const response = route === "POST /runs/input" ? handedRepositories(answered) : answered;
        // A session looks for answers and messages every few seconds: only what went wrong is worth a line.
        if (request.method !== "GET" || response.statusCode !== 200) {
          deps.recent.note(`worker call ${path}`, `answered ${response.statusCode}`);
        }
        // A fix of merge conflicts the call ended, even one it refused, shows on Home at once.
        // So does what a scan, a gathering or a pull request's check wrote for Security's pages.
        if ((WORKER_REPORTS.has(route) && response.statusCode < 300) || fixWrites(deps) !== before || securityWrites(deps) !== securityBefore) {
          await moveStamp(deps);
        }
        return response;
      }
      default:
        // The web app's routes. They answer "not found" until the web app is set up.
        if (isWebRoute(path)) return await handleWebRoute({ ...request, path }, deps);
        return json(404, { error: "not found" });
    }
  } catch (error) {
    // The caller may be anyone, so it learns nothing. The self-check is where the same
    // failure is explained.
    deps.recent.note(route, `failed: ${safeReason(error)}`);
    return json(500, { error: "internal error" });
  }
}
