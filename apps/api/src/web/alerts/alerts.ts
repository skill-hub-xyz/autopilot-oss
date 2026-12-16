import { PUSH_STATE_IDS, isRecord, type PushKeyAnswer, type PushOnAnswer, type PushStateAnswer } from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpRequest, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import {
  ALERTS_ON,
  addBrowser,
  contactOf,
  isPushEndpoint,
  pushKey,
  pushStateOf,
  readSubscription,
  removeBrowsers,
  sendAlert,
  stampOwner,
  testAlert,
} from "./push";

/** Who is calling: the account and login of their session. */
type Caller = { id: number; login: string };

const NO_BUCKET = "Autopilot has no bucket to keep alerts in yet";

const upstream = (deps: Deps, what: string, error: unknown): HttpResponse => {
  deps.recent.note(what, `failed: ${safeReason(error)}`);
  return json(502, { error: "upstream", connector: "AWS" });
};

/** GET /api/alerts/push: Autopilot's public push key, made the first time it is asked for. */
export async function pushKeyAnswer(deps: Deps): Promise<HttpResponse> {
  const objects = deps.ui.alerts.objects;
  if (!objects) return json(409, { error: NO_BUCKET });
  try {
    const key = await pushKey(objects, true);
    return json(200, { key: key!.publicKey } satisfies PushKeyAnswer);
  } catch (error) {
    return upstream(deps, "GET /api/alerts/push", error);
  }
}

/**
 * POST /api/alerts/push: a browser takes alerts from now on, with Autopilot open or not. A
 * browser new to the list gets one at once, so the person sees what they look like, and the
 * answer says what its push service said to it.
 */
export async function turnPushOn(body: unknown, who: Caller, request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  const login = who.login;
  const browser = readSubscription(body);
  if (browser === null) return json(400, { error: "not a push subscription Autopilot sends to" });
  const objects = deps.ui.alerts.objects;
  if (!objects) return json(409, { error: NO_BUCKET });
  let added: boolean;
  try {
    added = await addBrowser(objects, { ...browser, login, accountId: who.id, at: new Date(deps.now()).toISOString() });
  } catch (error) {
    return upstream(deps, "POST /api/alerts/push", error);
  }
  if (!added) return json(200, { ok: true } satisfies PushOnAnswer);
  deps.recent.note("POST /api/alerts/push", `${login} turned alerts on in a browser`);
  const [first] = await sendAlert(deps, ALERTS_ON, contactOf(request, deps), browser.endpoint);
  return json(200, { ok: true, ...(first ? { first: first.sent } : {}) } satisfies PushOnAnswer);
}

/**
 * POST /api/alerts/push/state: whether Autopilot pushes alerts to this browser, and what its
 * push service said to the last one, and with `ids` to the alert for each of those asks.
 * Autopilot keeps no logs: this is how a person sees whether an alert they did not get went
 * out, and how an open page knows which asks to alert of itself. A browser of the caller's
 * kept before owners were kept by number is given theirs.
 */
export async function pushState(body: unknown, who: Caller, deps: Deps): Promise<HttpResponse> {
  const endpoint = isRecord(body) ? body.endpoint : undefined;
  if (!isPushEndpoint(endpoint)) return json(400, { error: "say which browser" });
  const ids = isRecord(body) ? body.ids : undefined;
  const isIds = (value: unknown): value is string[] =>
    Array.isArray(value) &&
    value.length <= PUSH_STATE_IDS &&
    value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200);
  if (ids !== undefined && !isIds(ids)) return json(400, { error: `say at most ${PUSH_STATE_IDS} asks` });
  const objects = deps.ui.alerts.objects;
  if (!objects) return json(409, { error: NO_BUCKET });
  try {
    await stampOwner(objects, endpoint, who);
    return json(200, await pushStateOf(objects, endpoint, ids));
  } catch (error) {
    return upstream(deps, "POST /api/alerts/push/state", error);
  }
}

/**
 * POST /api/alerts/push/test: sends this browser a test alert now, and says what its push
 * service said. One the push service took and the person did not see was held back by the
 * browser or the computer, which Autopilot cannot see. A browser Autopilot does not push to
 * gets none: the answer says so, and the page subscribes it again.
 */
export async function testPush(body: unknown, who: Caller, request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  const login = who.login;
  const endpoint = isRecord(body) ? body.endpoint : undefined;
  if (!isPushEndpoint(endpoint)) return json(400, { error: "say which browser" });
  const objects = deps.ui.alerts.objects;
  if (!objects) return json(409, { error: NO_BUCKET });
  const none: PushStateAnswer = { listed: false, last: null };
  try {
    if (!(await pushStateOf(objects, endpoint)).listed) return json(200, none);
    await stampOwner(objects, endpoint, who);
  } catch (error) {
    return upstream(deps, "POST /api/alerts/push/test", error);
  }
  const [outcome] = await sendAlert(deps, testAlert(deps.now()), contactOf(request, deps), endpoint);
  // Nothing went out: the list or the key could not be read. The reason is in the function's notes.
  if (!outcome) return json(502, { error: "upstream", connector: "AWS" });
  deps.recent.note("POST /api/alerts/push/test", `${login} sent a browser a test alert`);
  return json(200, (outcome.gone ? none : { listed: true, last: outcome.sent }) satisfies PushStateAnswer);
}

/** POST /api/alerts/push/off: a browser takes no more alerts. */
export async function turnPushOff(body: unknown, login: string, deps: Deps): Promise<HttpResponse> {
  const endpoint = isRecord(body) ? body.endpoint : undefined;
  if (!isPushEndpoint(endpoint)) return json(400, { error: "say which browser" });
  const objects = deps.ui.alerts.objects;
  if (!objects) return json(409, { error: NO_BUCKET });
  try {
    await removeBrowsers(objects, [endpoint]);
    deps.recent.note("POST /api/alerts/push/off", `${login} turned alerts off in a browser`);
    return json(200, { ok: true });
  } catch (error) {
    return upstream(deps, "POST /api/alerts/push/off", error);
  }
}
