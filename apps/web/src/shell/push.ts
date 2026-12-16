import { SAMPLE_DATA, alertsPushedTo, apiGet, apiPost, keepAlertsPushedTo } from "../api/client";
import type {
  PushKeyAnswer,
  PushOffRequest,
  PushOnAnswer,
  PushOnRequest,
  PushSent,
  PushStateAnswer,
  PushStateRequest,
} from "../api/types";

/**
 * Alerts on the computer with Autopilot open or not: Web Push. Turned on, this browser
 * subscribes to Autopilot's alerts with Autopilot's public key, through the service worker
 * (public/alerts-sw.js), and tells Autopilot where to push them. Autopilot then pushes each new
 * thing Claude asks, and the service worker shows it, whether a tab is open or not.
 *
 * A browser without push, or one where subscribing fails, gets the page's own alerts instead,
 * while Autopilot is open in a tab (alerts.ts).
 *
 * A page cannot see what becomes of an alert once the browser has it: the computer may hide
 * every alert of a browser, and says so to nobody. So each step before that is made visible.
 * Autopilot keeps what the browser's push service said to the last alert, and sends a test
 * alert when asked (pushState, pushTest). The service worker tells the page each alert it
 * showed (onAlertShown). A test the push service took, that the browser showed and nobody saw,
 * was hidden by the computer.
 */

export const SERVICE_WORKER = "/alerts-sw.js";
/** How often Autopilot is told again where to push, in case it forgot the browser. */
export const RETELL_MS = 24 * 60 * 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether this browser can take pushed alerts. The sample app never subscribes. */
export function canPush(): boolean {
  return (
    !SAMPLE_DATA &&
    typeof window !== "undefined" &&
    window.isSecureContext &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** Whether Autopilot pushes this browser's alerts: then the page shows none of its own. */
export const pushedHere = (): boolean => alertsPushedTo() !== null;

const bytesOf = (base64url: string): Uint8Array<ArrayBuffer> => {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const text = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
};

const sameBytes = (a: ArrayBuffer | null | undefined, b: Uint8Array): boolean => {
  if (!a || a.byteLength !== b.length) return false;
  const left = new Uint8Array(a);
  return left.every((byte, i) => byte === b[i]);
};

const isKey = (body: unknown): body is PushKeyAnswer => isRecord(body) && typeof body.key === "string" && body.key !== "";
const isOk = (body: unknown): body is { ok: true } => isRecord(body) && body.ok === true;
const isSent = (value: unknown): value is PushSent =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.at === "string" &&
  typeof value.ok === "boolean" &&
  typeof value.status === "number";
/** An older API says only `ok`. */
const isOn = (body: unknown): body is PushOnAnswer => isOk(body) && (!("first" in body) || isSent(body.first));
/** An older API says nothing of `results`. */
const isState = (body: unknown): body is PushStateAnswer =>
  isRecord(body) &&
  typeof body.listed === "boolean" &&
  (body.last === null || isSent(body.last)) &&
  (body.results === undefined || (Array.isArray(body.results) && body.results.every(isSent)));

/** What subscribing came to. */
export interface PushOn {
  /** Whether alerts are pushed to this browser now. */
  pushed: boolean;
  /** New to Autopilot, the browser was sent one alert at once: what its push service said to it. */
  first: PushSent | null;
}

const NOT_PUSHED: PushOn = { pushed: false, first: null };

/** The first alert Autopilot pushes a browser new to it (ALERTS_ON in the API), and each test alert after it. */
export const isTestAlert = (id: string): boolean => id === "autopilot:alerts-on" || id.startsWith("autopilot:test:");

/**
 * Subscribes this browser to Autopilot's alerts, and tells Autopilot where to push them. Done
 * again on every visit, it only checks: Autopilot is told again once a day, or when the
 * browser's push address changed. With `renew`, the browser's subscription is given up first
 * and made anew, for one that its push service no longer knows. Never throws.
 */
export async function pushOn(nowMs: number, renew = false): Promise<PushOn> {
  if (!canPush() || Notification.permission !== "granted") return NOT_PUSHED;
  try {
    const registration = await navigator.serviceWorker.register(SERVICE_WORKER, { scope: "/" });
    const { key } = await apiGet("/api/alerts/push", isKey);
    const wanted = bytesOf(key);
    let subscription = await registration.pushManager.getSubscription();
    if (subscription !== null && (renew || !sameBytes(subscription.options.applicationServerKey, wanted))) {
      await subscription.unsubscribe();
      subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
    const kept = alertsPushedTo();
    let first: PushSent | null = null;
    // A subscription made anew is always told: Autopilot does not have it.
    if (renew || kept === null || kept.endpoint !== subscription.endpoint || nowMs - kept.at > RETELL_MS) {
      const json = subscription.toJSON();
      const body: PushOnRequest = {
        endpoint: subscription.endpoint,
        keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
      };
      first = (await apiPost("/api/alerts/push", body, isOn)).first ?? null;
      keepAlertsPushedTo({ endpoint: subscription.endpoint, at: nowMs });
    }
    return { pushed: true, first };
  } catch {
    keepAlertsPushedTo(null);
    return NOT_PUSHED;
  }
}

/** This browser's push address: the subscription it has now, else the one Autopilot was last told. */
async function endpointHere(): Promise<string | null> {
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    const subscription = (await registration?.pushManager.getSubscription()) ?? null;
    if (subscription !== null) return subscription.endpoint;
  } catch {
    // The browser does not say: what Autopilot was told stands.
  }
  return alertsPushedTo()?.endpoint ?? null;
}

/**
 * Where this browser's pushed alerts stand, as Autopilot has it: whether it pushes here, and
 * what the browser's push service said to the last alert, and with `ids` to the alert for each
 * of those asks. Null when alerts are not pushed here, or Autopilot cannot be asked. Never throws.
 */
export async function pushState(ids?: readonly string[]): Promise<PushStateAnswer | null> {
  if (!canPush() || !pushedHere()) return null;
  try {
    const endpoint = await endpointHere();
    if (endpoint === null) return null;
    const body: PushStateRequest = ids ? { endpoint, ids: [...ids] } : { endpoint };
    return await apiPost("/api/alerts/push/state", body, isState);
  } catch {
    return null;
  }
}

/** What a check of this browser's pushed alerts came to. */
export interface PushChecked {
  /** Whether alerts are pushed to this browser now. */
  pushed: boolean;
  /** What the browser's push service said to the last alert pushed here. Null: none yet. Left out: not known. */
  last?: PushSent | null;
}

/**
 * The check made on each visit, and when the alerts panel opens: the browser's subscription
 * (pushOn), then whether Autopilot still pushes to it. Autopilot forgets a browser whose push
 * service says it is gone, and the browser is not always told. Left so, the page would make
 * no alerts of its own, thinking them pushed, and none would come: such a browser subscribes
 * anew. Never throws.
 */
export async function pushChecked(nowMs: number): Promise<PushChecked> {
  const on = await pushOn(nowMs);
  if (!on.pushed) return { pushed: false };
  if (on.first !== null) return { pushed: true, last: on.first };
  const stands = await pushState();
  // An older API, or one that cannot be asked: what the browser says stands.
  if (stands === null) return { pushed: true };
  if (stands.listed) return { pushed: true, last: stands.last };
  const again = await pushOn(nowMs, true);
  return again.pushed ? { pushed: true, last: again.first } : { pushed: false };
}

/**
 * Has Autopilot push this browser a test alert, and gives what the browser's push service said
 * to it. A browser Autopilot does not push to is subscribed anew first, once: new to Autopilot,
 * it is sent an alert at once, and that one is the test. Null when Autopilot could not be
 * asked. Never throws.
 */
export async function pushTest(nowMs: number): Promise<PushStateAnswer | null> {
  if (!canPush()) return null;
  try {
    const test = async (): Promise<PushStateAnswer | null> => {
      const endpoint = await endpointHere();
      if (endpoint === null) return null;
      return await apiPost("/api/alerts/push/test", { endpoint } satisfies PushStateRequest, isState);
    };
    const answer = await test();
    if (answer === null || answer.listed) return answer;
    keepAlertsPushedTo(null);
    const again = await pushOn(nowMs, true);
    if (!again.pushed) return answer;
    return again.first !== null ? { listed: true, last: again.first } : await test();
  } catch {
    return null;
  }
}

/** Stops pushed alerts to this browser, and tells Autopilot. Never throws. */
export async function pushOff(): Promise<void> {
  keepAlertsPushedTo(null);
  if (!canPush()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    const subscription = (await registration?.pushManager.getSubscription()) ?? null;
    if (subscription === null) return;
    await apiPost("/api/alerts/push/off", { endpoint: subscription.endpoint } satisfies PushOffRequest, isOk).catch(() => undefined);
    await subscription.unsubscribe();
  } catch {
    // The browser keeps the subscription, and Autopilot forgets it once its push service says it is gone.
  }
}

/** Calls back with what the service worker says to its pages. Returns how to stop. */
function onWorkerSays(said: (data: Record<string, unknown>) => void): () => void {
  if (!canPush()) return () => {};
  const listener = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (isRecord(data)) said(data);
  };
  const container = navigator.serviceWorker;
  container.addEventListener("message", listener);
  container.startMessages();
  return () => container.removeEventListener("message", listener);
}

/** Calls back with the page a click on a pushed alert asks for. Returns how to stop. */
export function onAlertClicked(open: (path: string) => void): () => void {
  return onWorkerSays((data) => {
    if (data.kind === "autopilot-open" && typeof data.path === "string" && /^\/(?!\/)/.test(data.path)) open(data.path);
  });
}

/**
 * Calls back with the id of each pushed alert the service worker showed: this browser got it
 * from its push service, and handed it to the computer. Returns how to stop.
 */
export function onAlertShown(shown: (id: string) => void): () => void {
  return onWorkerSays((data) => {
    if (data.kind === "autopilot-shown" && typeof data.id === "string") shown(data.id);
  });
}
