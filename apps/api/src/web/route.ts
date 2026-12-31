import type { Role, SessionClaims } from "@autopilot/core";
import type { WebConfig } from "../config";
import { json, type HttpRequest, type HttpResponse } from "../http";
import type { Deps } from "../ports";

/**
 * How a screen's endpoints plug into the web app's door (web.ts). Each area of the UI keeps
 * its routes in `web/<area>/routes.ts` and its handlers beside them; web.ts only collects the
 * lists. So two areas never edit the same file to add an endpoint.
 */

export interface WebCall {
  request: HttpRequest;
  /** The address's named parts, such as `id` in /api/runs/:id/events, decoded and checked. */
  params: Readonly<Record<string, string>>;
  query: URLSearchParams;
  /** A POST's or a PUT's body, read as JSON. Undefined for a GET. */
  body: unknown;
  /**
   * Who is calling: a signed-in person who may come in, with their role as it is now (never from
   * the session itself, so a change in GitHub shows at once).
   */
  who: SessionClaims & { role: Role };
  deps: Deps;
  web: WebConfig;
  /**
   * The change stamp as the call looked at it, before it decided who is calling (stamp.ts): null
   * when nothing has moved it yet; undefined when it could not be read in time.
   */
  stamp?: string | null;
  /**
   * The caller came in as a reviewer of the route's ticket (`reviewers`): it is not theirs, and
   * GitHub lists them on one of its pull requests. Left out for its person, an admin, and anyone
   * the ticket is open to anyway.
   */
  reviewer?: true;
}

export interface WebRoute {
  /** PUT saves a whole setting, as the web app sends it whole. */
  method: "GET" | "POST" | "PUT";
  /** For example /api/runs/:id/events. A part that starts with ":" is a parameter. */
  path: string;
  /** The largest body it takes, in bytes. Default DEFAULT_MAX_BYTES. */
  maxBytes?: number;
  /**
   * Only an admin may call it: the organization's settings, and what changes the work for
   * everyone. A member gets 403 "admins only" (ADMINS_ONLY) before the route is asked.
   */
  admin?: true;
  /**
   * The route is about one ticket (Team, step 2): `key` names it by the address's `:key`, `run`
   * by the run in `:id`. A member is refused another person's ticket (NOT_YOURS) before the
   * route is asked; an admin never is. Routes that name a ticket in their body check it themselves.
   */
  ticket?: "key" | "run";
  /**
   * A reviewer of the ticket may call it too (team/reviewers.ts: GitHub lists them on one of its
   * pull requests): the routes that only read the ticket and its runs, and the review itself.
   * Left out: steering (answers, the plan, stop, drop, try again, fix conflicts, merge), which
   * stays with the ticket's person and admins, and a reviewer gets the same refusal as anyone.
   * Only with `ticket`.
   */
  reviewers?: true;
  handle(call: WebCall): Promise<HttpResponse>;
}

/** What a member gets on a route only an admin may call. The web app never reads it as "no access". */
export const ADMINS_ONLY = { error: "admins only" } as const;

export const DEFAULT_MAX_BYTES = 6_000;
/**
 * No route takes more than this, whatever it says: the largest route's own limit, a person's
 * answer to Claude (runs/routes.ts, ANSWER_BODY_BYTES), far inside what a Lambda takes (6 MB).
 */
export const MAX_WEB_BYTES = 1_000_000;

/**
 * An endpoint whose screen is not built yet. Its screen is not in the sidebar and its address
 * says "not found", so no one is meant to call this.
 */
export const notBuilt = async (): Promise<HttpResponse> => json(501, { error: "not built yet" });

/** What a parameter may be: a ticket key, a run's id, a server's id. Never dots alone. */
export const PARAM = /^(?!\.+$)[A-Za-z0-9._-]{1,64}$/;

const parts = (path: string) => path.split("/").slice(1);

/** The parameters of a path that fits the pattern, or null when it does not fit. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const want = parts(pattern);
  const have = parts(path);
  if (want.length !== have.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const expected = want[i]!;
    const given = have[i]!;
    if (!expected.startsWith(":")) {
      if (expected !== given) return null;
      continue;
    }
    let value: string;
    try {
      value = decodeURIComponent(given);
    } catch {
      return null;
    }
    if (!PARAM.test(value)) return null;
    params[expected.slice(1)] = value;
  }
  return params;
}

/** Whether one address could fit both patterns. Two routes of one method must never overlap. */
export function overlap(a: string, b: string): boolean {
  const left = parts(a);
  const right = parts(b);
  if (left.length !== right.length) return false;
  return left.every((part, i) => {
    const other = right[i]!;
    return part.startsWith(":") || other.startsWith(":") || part === other;
  });
}

/** Reads a POST's or a PUT's body as JSON. `undefined` when there is none; throws when it is not JSON. */
export function readBody(request: HttpRequest): unknown {
  const text = request.rawBody.toString("utf8");
  if (text.trim() === "") return undefined;
  return JSON.parse(text) as unknown;
}
