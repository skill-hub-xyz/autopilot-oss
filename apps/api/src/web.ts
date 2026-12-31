import { verifySession, type Role, type SessionClaims } from "@autopilot/core";
import { HttpError } from "@autopilot/connectors/http";
import type { WebConfig } from "./config";
import { safeReason } from "./errors";
import { handleSetupRoute, isSetupRoute } from "./first-run";
import { UpstreamError } from "./home";
import { bearerToken, json, type HttpRequest, type HttpResponse } from "./http";
import type { Deps } from "./ports";
import { finishSignIn, openSession, sessionOf, startSignIn } from "./signin";
import { heedStamp, moveStamp } from "./stamp";
import { applyModels } from "./web/settings/models";
import { fixWrites } from "./web/development/conflict-fixes";
import { securityWrites } from "./web/security/store";
import { DEVELOPMENT_ROUTES } from "./web/development/routes";
import { HOME_ROUTES } from "./web/home/routes";
import { OPS_ROUTES } from "./web/ops/routes";
import { INSIGHTS_ROUTES } from "./insights-page";
import { PLAN_LIMIT_ROUTES } from "./usage-plans";
import { REVIEW_ROUTES } from "./web/review/routes";
import {
  ADMINS_ONLY,
  DEFAULT_MAX_BYTES,
  MAX_WEB_BYTES,
  matchPath,
  readBody,
  type WebCall,
  type WebRoute,
} from "./web/route";
import { RUNS_ROUTES } from "./web/runs/routes";
import { SECURITY_ROUTES } from "./web/security/routes";
import { SETTINGS_ROUTES } from "./web/settings/routes";
import { ALERTS_ROUTES } from "./web/alerts/routes";
import { SHELL_ROUTES } from "./web/shell/routes";
import { TICKETS_ROUTES } from "./web/tickets/routes";
import { QUEUE_ROUTES } from "./web/queue/routes";
import { signedOut } from "./web/team/github-token";
import { letIn, teamOrg } from "./web/team/members";
import { refuseAtDoor } from "./web/team/run-door";
import { TEAM_ROUTES } from "./web/team/routes";

/**
 * What the web app talks to. The app is served from its own address, so its script calls
 * this function from another origin: the browser asks first whether it may (CORS), and
 * every call but the one that opens a session carries that session as a bearer token. There
 * are no cookies on these routes, so another site cannot make a signed-in browser call them.
 *
 * Each screen's endpoints are listed in `web/<area>/routes.ts`. This file collects them,
 * checks who is calling, and leaves the rest to the route.
 */

/** A route of either kind: the session routes are answered here and have no handler. */
type AnyRoute = Pick<WebRoute, "method" | "path"> & Partial<Pick<WebRoute, "handle" | "maxBytes" | "admin" | "ticket" | "reviewers">>;

/** Signing in and out: the routes that come before a session. */
export const SESSION_ROUTES: readonly AnyRoute[] = [
  { method: "POST", path: "/auth/session" },
  { method: "POST", path: "/auth/sign-out" },
  { method: "GET", path: "/api/session" },
];

/** Every route a signed-in person's script may call, by area. */
export const WEB_ROUTES: readonly WebRoute[] = [
  ...SHELL_ROUTES,
  ...ALERTS_ROUTES,
  ...HOME_ROUTES,
  ...DEVELOPMENT_ROUTES,
  ...QUEUE_ROUTES,
  ...RUNS_ROUTES,
  ...REVIEW_ROUTES,
  ...TICKETS_ROUTES,
  ...SETTINGS_ROUTES,
  ...OPS_ROUTES,
  ...PLAN_LIMIT_ROUTES,
  ...INSIGHTS_ROUTES,
  ...SECURITY_ROUTES,
  ...TEAM_ROUTES,
];

export const isWebRoute = (path: string) => path.startsWith("/auth/") || path.startsWith("/api/");

/** What a screen is told when Linear, GitHub or AWS could not be asked: the body of the 502. */
export interface UpstreamAnswer {
  error: "upstream";
  /** The service that failed, by name. */
  connector: string;
  /** The status the service answered with: it was reached, and refused or failed. */
  answered?: number;
  /** The service gave no answer in the time it is given. */
  timedOut?: true;
}

/**
 * The 502 for a service that could not be asked. It says what the service did when that is
 * known, so that a screen does not call a refusal "could not be reached": the status the service
 * itself answered with, or that it did not answer in time. Neither: it was not reached at all, or
 * what failed was not its answer. Only the status is told: what the service said stays in the
 * function's own notes.
 */
export function upstreamAnswer(error: UpstreamError): UpstreamAnswer {
  const { cause, connector } = error;
  if (cause instanceof HttpError && cause.service === connector) return { error: "upstream", connector, answered: cause.status };
  if (cause instanceof Error && cause.name === "TimeoutError") return { error: "upstream", connector, timedOut: true };
  return { error: "upstream", connector };
}

/** The routes that fit an address, of any method, with what the address names. */
function routesFor(path: string): { route: AnyRoute; params: Record<string, string> }[] {
  const found: { route: AnyRoute; params: Record<string, string> }[] = [];
  for (const route of [...SESSION_ROUTES, ...WEB_ROUTES] as AnyRoute[]) {
    const params = matchPath(route.path, path);
    if (params) found.push({ route, params });
  }
  return found;
}

export async function handleWebRoute(request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  // First-run setup comes before the web app has an address or anyone may sign in: its code is
  // what lets a call in (first-run.ts).
  if (isSetupRoute(request.path)) return await setupRoute(request, deps);
  const setting = deps.env.web;
  if (setting.state !== "on") return json(404, { error: "not found" });
  const web = setting.config;
  if (request.rawBody.length > MAX_WEB_BYTES) return json(413, { error: "too large" });

  // The first two steps of signing in are pages the browser itself visits. The first one
  // decides for itself how it may be reached: only the web app's own form begins a sign-in.
  if (request.path === "/auth/start") return startSignIn(request, deps, web);
  if (request.method === "GET" && request.path === "/auth/callback") {
    return finishSignIn(request, deps, web);
  }

  const fitting = routesFor(request.path);
  if (fitting.length === 0) return json(404, { error: "not found" });
  // Only the web app's own origin is told that it may read the answer.
  const fromApp = request.headers.origin === web.origin;
  const cors: Record<string, string> = fromApp
    ? { "access-control-allow-origin": web.origin, vary: "origin" }
    : { vary: "origin" };

  if (request.method === "OPTIONS") {
    if (!fromApp) return { ...json(403, { error: "not allowed" }), headers: cors };
    const methods = [...new Set(fitting.map(({ route }) => route.method))].join(", ");
    return {
      statusCode: 204,
      headers: {
        ...cors,
        "access-control-allow-methods": methods,
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
      },
      body: "",
    };
  }
  const chosen = fitting.find(({ route }) => route.method === request.method);
  if (!chosen) return withHeaders(json(405, { error: "not allowed" }), cors);
  if (request.rawBody.length > (chosen.route.maxBytes ?? DEFAULT_MAX_BYTES)) {
    return withHeaders(json(413, { error: "too large" }), cors);
  }

  let response: HttpResponse;
  const before = fixWrites(deps);
  const securityBefore = securityWrites(deps);
  try {
    response = await answer(request, deps, web, chosen.route, chosen.params);
  } catch (error) {
    if (error instanceof UpstreamError) {
      deps.recent.note(
        `${request.method} ${request.path}`,
        `${error.connector} failed: ${safeReason(error.cause)}`,
      );
      response = json(502, upstreamAnswer(error));
    } else {
      deps.recent.note(`${request.method} ${request.path}`, `failed: ${safeReason(error)}`);
      response = json(500, { error: "internal error" });
    }
  }
  // A fix of merge conflicts written by the call, even one that was refused or a page's read: Home shows it at once.
  // And whatever Security wrote that a page shows, as a save of its settings (a PUT) does.
  if (changes(request, chosen.route, response) || fixWrites(deps) !== before || securityWrites(deps) !== securityBefore) await moveStamp(deps);
  return withHeaders(response, cors);
}

/**
 * Whether a call may have changed what the screens show: a signed-in person's action that was
 * taken, or that failed part way. One that was refused changed nothing, and a browser's own
 * sign-up for alerts is nothing a screen shows.
 */
function changes(request: HttpRequest, route: AnyRoute, response: HttpResponse): boolean {
  if (request.method !== "POST" || !route.handle || request.path.startsWith("/api/alerts/")) return false;
  return response.statusCode < 400 || response.statusCode >= 500;
}

/** A setup route, with the web app's origin told it may read the answer when it is the caller. */
async function setupRoute(request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  const web = deps.env.web;
  const fromApp = web.state === "on" && request.headers.origin === web.config.origin;
  const cors: Record<string, string> = fromApp ? { "access-control-allow-origin": web.config.origin, vary: "origin" } : { vary: "origin" };
  if (request.method === "OPTIONS") {
    if (!fromApp) return withHeaders(json(403, { error: "not allowed" }), cors);
    return {
      statusCode: 204,
      headers: { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "600" },
      body: "",
    };
  }
  return withHeaders(await handleSetupRoute(request, deps), cors);
}

const withHeaders = (response: HttpResponse, headers: Record<string, string>): HttpResponse => ({
  ...response,
  headers: { ...response.headers, ...headers },
});

async function answer(
  request: HttpRequest,
  deps: Deps,
  web: WebConfig,
  route: AnyRoute,
  params: Record<string, string>,
): Promise<HttpResponse> {
  // The third step of signing in: the one call that needs no session, because it asks for one.
  if (request.path === "/auth/session") return openSession(request, deps, web);

  // Signing out is the web app forgetting its session; it tells the function with it, which
  // drops the person's GitHub permission (web/team/github-token.ts). Nothing else is kept to end.
  if (request.path === "/auth/sign-out") {
    await signedOut(request, deps);
    return { statusCode: 204, headers: { "cache-control": "no-store" }, body: "" };
  }

  const who = await whoIsCalling(request, deps, web);
  if ("refusal" in who) return who.refusal;

  if (request.path === "/api/session") return json(200, sessionOf(who.claims, who.role));
  if (!route.handle) return json(404, { error: "not found" });
  if (route.admin && who.role !== "admin") return json(403, ADMINS_ONLY);

  let body: unknown;
  if (request.method === "POST" || request.method === "PUT") {
    try {
      body = readBody(request);
    } catch {
      return json(400, { error: "the body is not JSON" });
    }
  }
  const call: WebCall = {
    request,
    params,
    query: new URLSearchParams(request.query),
    body,
    who: { ...who.claims, role: who.role },
    deps,
    web,
    stamp: who.stamp,
  };
  // Another person's ticket, or its run: a member is told whose it is, and nothing of it. One
  // GitHub lists as a reviewer of its pull requests reads it and reviews it, and nothing more:
  // every other route of it refuses them the same way (route.ts, `reviewers`). A run of no ticket
  // is placed on purpose: its person's, every member's to read, or the admins' (team/run-door.ts).
  if (route.ticket && who.role !== "admin") {
    const refused = await refuseAtDoor(call, route);
    if (refused) return refused;
  }
  return await route.handle(call);
}

/**
 * The session is checked on every call, and so is who may come in (web/team/members.ts): the
 * accounts set at install, and the organization's members as last read. An account taken off
 * the list, or out of the organization, is shut out within a minute or two, without waiting for
 * its session to run out. The role is worked out here each time, never kept in the session.
 *
 * What this copy kept from before a change is not given again, nor acted on (stamp.ts): so the
 * stamp is looked at once the session is verified, before anything else of the call, the list of
 * who may come in first. A copy that kept the list before another copy changed it neither lets an
 * owner made a member since through an admin's route, nor a person taken out of the organization
 * in. A write looks as a read does, so the door, and whose a ticket is wherever a route asks,
 * decide on both alike. Looked at once a call: the stamp's own route answers with this look.
 */
async function whoIsCalling(
  request: HttpRequest,
  deps: Deps,
  web: WebConfig,
): Promise<{ claims: SessionClaims; role: Role; stamp: string | null | undefined } | { refusal: HttpResponse }> {
  const token = bearerToken(request);
  const key = (await deps.secrets()).runTokenKey;
  const claims = token ? verifySession(token, key, Math.floor(deps.now() / 1000)) : null;
  if (!claims) return { refusal: json(401, { error: "sign in" }) };
  const stamp = await heedStamp(deps);
  // A model added on another copy a moment ago is in force for this call: the stamp said so.
  await applyModels(deps);
  const entry = await letIn(deps, web, claims.id);
  if ("refused" in entry) {
    return { refusal: json(403, { error: "no access", login: claims.login, org: await teamOrg(deps), why: entry.refused }) };
  }
  return { claims, role: entry.role, stamp };
}
