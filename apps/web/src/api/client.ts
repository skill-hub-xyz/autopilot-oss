/**
 * The one module that talks to the server. Every `fetch` is in this file.
 *
 * The API is on another host than the app, so there are no cookies. The app holds a session
 * token, keeps it in localStorage and sends it on every call as a bearer header. The token
 * is a secret: it is never logged, never shown and never put in a URL.
 *
 * Signing in takes the browser away to the server and back. Before it goes, the app makes a
 * secret of its own and keeps it in this browser. The server is shown only the secret's
 * hash. What the browser comes back with, in the address, opens a session only together
 * with that secret. So a session goes to the browser that began the sign-in, and an address
 * that somebody else saw, or made, opens nothing.
 *
 * Both are kept in localStorage, and not in sessionStorage, which would end with the tab. A
 * browser does not keep the pages of one tab in step on sessionStorage: a page that comes
 * back from another site, as every sign-in does, can be handed an old copy of it. In Chrome
 * that made a second sign-in fail, and made a signed-in tab ask for sign-in again.
 * localStorage is the same for every page of the browser. So is being signed in: signing
 * out in one tab signs out all of them.
 */
import { NOT_YOURS, NOT_YOUR_RUN, NOT_YOUR_RUN_WORDS, SETUP_REFUSALS, notYoursWords, setupCodeOf } from "@autopilot/core/screens";
import type { SetupAppForm, SetupOpen, SetupProgress } from "@autopilot/core/screens";
import { isToken, takeFragment } from "./fragment";
import type { ClaudeChoice, NoAccessWhy, PauseRequest, Session, ShellData } from "./types";

/** The API's address. Empty means the host the app itself is served from. */
export const API_BASE = (import.meta.env.VITE_API_BASE ?? "").replace(/\/+$/, "");

/** True when VITE_SAMPLE_DATA=1: answers come from src/sample and no request leaves the page. */
export const SAMPLE_DATA = import.meta.env.VITE_SAMPLE_DATA === "1";

/** Who people sign in with. This is the only place the name is written. */
export const SIGN_IN_PROVIDER = "GitHub";

/** The localStorage key that holds the token. */
const TOKEN_KEY = "autopilot.session";

/** The localStorage key that holds the app's secret while the browser is away signing in. */
const SECRET_KEY = "autopilot.sign-in";

/**
 * The localStorage key that holds the setup code while first-run setup is under way: the sign-in
 * provider's pages come in between its steps. It goes once setup is finished.
 */
const SETUP_CODE_KEY = "autopilot.setup-code";

/** The localStorage key that says browser alerts were turned off here, though the browser still allows them. */
export const ALERTS_OFF_KEY = "autopilot.alerts-off";

/** The localStorage key that says the person answered Not now when this browser was offered alerts. */
export const ALERTS_LATER_KEY = "autopilot.alerts-later";

/** What sample data puts in the address in place of a server's hand-off. It opens nothing. */
const SAMPLE_HANDOFF = "sample-data-not-a-real-hand-off";

/** How long sign-out waits for the server before it shows the sign-in screen anyway. */
const SIGN_OUT_WAIT_MS = 5000;

/** How long a press of the sign-in button stands when the browser does not leave after all. */
export const SIGN_IN_LEAVING_MS = 10_000;

const STORAGE_REFUSED =
  "This browser keeps nothing for this page, and signing in needs that. " +
  "Allow site data for this address, then try again.";

/**
 * A call that gave no usable answer. The message is written for the person at the screen.
 * `status` is what the server answered, null when it could not be reached; `said` is the
 * error it gave, as text, for a screen that tells refusals apart by more than their words.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly said: string | null = null,
  ) {
    super(message);
  }
}

/** There is no valid session. The app has already been sent to another screen. */
export class SignedOutError extends Error {}

export type SessionAnswer =
  | { kind: "signed_in"; session: Session }
  /** `incomplete`: a sign-in that this page came back from did not end in a session. */
  | { kind: "signed_out"; incomplete?: true }
  | ({ kind: "no_access" } & Refused);

/**
 * Who was refused, and why when the server says (NoAccessAnswer): the account is not in the
 * organization, or only the accounts set at install come in for now. `org` and `why` are left out
 * when the server does not say them.
 */
export interface Refused {
  login: string | null;
  org?: string;
  why?: NoAccessWhy;
}

export type Arrival = { kind: "sign_in"; answer: Promise<SessionAnswer> } | { kind: "none" };

/** How the browser is sent somewhere else. They are in one place so that a test can watch them. */
export const browser = {
  leaveFor(address: string): void {
    window.location.assign(address);
  },
  /**
   * Sends the browser there with a form. A browser tells the server which page a form was
   * sent from, which it does not do for a plain link: that is how the server knows that a
   * sign-in was begun here.
   */
  post(address: string, fields: Record<string, string>): void {
    const form = document.createElement("form");
    form.method = "post";
    form.action = address;
    for (const [name, value] of Object.entries(fields)) {
      const field = document.createElement("input");
      field.type = "hidden";
      field.name = name;
      field.value = value;
      form.append(field);
    }
    document.body.append(form);
    form.submit();
    form.remove();
  },
};

// Asked for each time: a browser that refuses storage refuses at this very step.
const storage = () => window.localStorage;

function read(key: string): string | null {
  try {
    return storage().getItem(key);
  } catch {
    // Storage is refused, so nothing is kept there.
    return null;
  }
}

function keep(key: string, value: string): boolean {
  try {
    storage().setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function drop(key: string): void {
  try {
    storage().removeItem(key);
  } catch {
    // Storage is refused, so nothing was kept there.
  }
}

/** Where this browser's alerts are pushed, and when Autopilot was last told (shell/push.ts). */
export const ALERTS_PUSHED_KEY = "autopilot.alerts-pushed";

/** Where Autopilot was told to push this browser's alerts, and when. Null when it pushes none here. */
export function alertsPushedTo(): { endpoint: string; at: number } | null {
  const stored = read(ALERTS_PUSHED_KEY);
  if (stored === null) return null;
  try {
    const value: unknown = JSON.parse(stored);
    return isRecord(value) && typeof value.endpoint === "string" && typeof value.at === "number"
      ? { endpoint: value.endpoint, at: value.at }
      : null;
  } catch {
    return null;
  }
}

/** Keeps where this browser's alerts are pushed, or forgets it. */
export function keepAlertsPushedTo(pushed: { endpoint: string; at: number } | null): void {
  if (pushed === null) drop(ALERTS_PUSHED_KEY);
  else keep(ALERTS_PUSHED_KEY, JSON.stringify(pushed));
}

/** Whether browser alerts were turned off in this browser. A browser that keeps nothing keeps them on. */
export function alertsTurnedOff(): boolean {
  return read(ALERTS_OFF_KEY) === "1";
}

/** Keeps browser alerts off, or on again, in this browser. */
export function turnAlertsOff(off: boolean): void {
  if (off) keep(ALERTS_OFF_KEY, "1");
  else drop(ALERTS_OFF_KEY);
}

/** Whether the person answered Not now when this browser was offered alerts. */
export function alertsOfferDeclined(): boolean {
  return read(ALERTS_LATER_KEY) === "1";
}

/** Keeps the Not now to the offer of alerts: this browser offers them no more. The top bar's button still turns them on. */
export function declineAlertsOffer(): void {
  keep(ALERTS_LATER_KEY, "1");
}

/**
 * The localStorage key of the files marked Viewed in Feature detail's Files changed: for each
 * pull request at a head commit, the paths. A new commit is another key, so its files are not
 * viewed yet.
 */
export const FILES_VIEWED_KEY = "autopilot.files-viewed";
/** How many pull requests' marks are kept: the ones marked longest ago go first. */
export const FILES_VIEWED_KEPT = 40;

function viewedMarks(): Record<string, string[]> {
  const stored = read(FILES_VIEWED_KEY);
  if (stored === null) return {};
  try {
    const value: unknown = JSON.parse(stored);
    if (!isRecord(value)) return {};
    const marks: Record<string, string[]> = {};
    for (const [key, paths] of Object.entries(value)) {
      if (Array.isArray(paths)) marks[key] = paths.filter((one): one is string => typeof one === "string");
    }
    return marks;
  } catch {
    return {};
  }
}

/** The files marked Viewed of one pull request at one head commit (`owner/name#number@sha`). */
export function viewedFiles(pull: string): string[] {
  return viewedMarks()[pull] ?? [];
}

/** Keeps the files marked Viewed of one pull request at one head commit. */
export function keepViewedFiles(pull: string, paths: readonly string[]): void {
  const marks = viewedMarks();
  delete marks[pull];
  if (paths.length > 0) marks[pull] = [...paths];
  const keys = Object.keys(marks);
  for (const old of keys.slice(0, Math.max(0, keys.length - FILES_VIEWED_KEPT))) delete marks[old];
  keep(FILES_VIEWED_KEY, JSON.stringify(marks));
}

/**
 * The localStorage key of the Queue's lines a person dismissed: the batches of tickets sent with Let
 * Autopilot decide whose "worked out the order" line they took off, by id, newest last.
 */
export const ORDERS_DISMISSED_KEY = "autopilot.queue.dismissed-orders";
/** How many are kept: a line goes by itself within a day anyway. */
export const ORDERS_DISMISSED_KEPT = 50;

/** The batches whose line this browser took off the Queue. */
export function dismissedOrders(): string[] {
  const stored = read(ORDERS_DISMISSED_KEY);
  if (stored === null) return [];
  try {
    const value: unknown = JSON.parse(stored);
    return Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];
  } catch {
    return [];
  }
}

/** Keeps that this browser took a batch's line off the Queue. The ids it keeps, newest last. */
export function keepDismissedOrder(id: string): string[] {
  const next = [...dismissedOrders().filter((one) => one !== id), id].slice(-ORDERS_DISMISSED_KEPT);
  keep(ORDERS_DISMISSED_KEY, JSON.stringify(next));
  return next;
}

function readToken(): string | null {
  const stored = read(TOKEN_KEY);
  return stored !== null && isToken(stored) ? stored : null;
}

const signedOutListeners = new Set<() => void>();
const noAccessListeners = new Set<(refused: Refused) => void>();

/** Calls back when the session ends: a 401 on any call, or sign-out. Returns how to stop. */
export function onSignedOut(listener: () => void): () => void {
  signedOutListeners.add(listener);
  return () => {
    signedOutListeners.delete(listener);
  };
}

/**
 * Calls back when the server says, in the middle of a session, that this account is no
 * longer on its list. Returns how to stop.
 */
export function onNoAccess(listener: (refused: Refused) => void): () => void {
  noAccessListeners.add(listener);
  return () => {
    noAccessListeners.delete(listener);
  };
}

const elsewhereListeners = new Set<() => void>();

/**
 * Calls back when another tab of this browser has signed in or out, which this tab then
 * is as well. Returns how to stop.
 */
export function onChangedElsewhere(listener: () => void): () => void {
  elsewhereListeners.add(listener);
  return () => {
    elsewhereListeners.delete(listener);
  };
}

const leavingListeners = new Set<() => void>();
let leavingTimer: number | undefined;

/**
 * True from the press that begins a sign-in until the browser has left with it, or ten
 * seconds have passed. Meanwhile another press does nothing. A second form can still reach
 * the server and put its own attempt in the browser's cookie while the browser leaves with
 * the first one, and what that one comes back with is then turned away. Seen in Chrome.
 */
export function isLeavingToSignIn(): boolean {
  return leavingTimer !== undefined;
}

/** Calls back when that changes. Returns how to stop. */
export function onLeavingToSignIn(listener: () => void): () => void {
  leavingListeners.add(listener);
  return () => {
    leavingListeners.delete(listener);
  };
}

function setLeaving(leaving: boolean): void {
  if (leaving === isLeavingToSignIn()) return;
  window.clearTimeout(leavingTimer);
  leavingTimer = leaving
    ? window.setTimeout(() => setLeaving(false), SIGN_IN_LEAVING_MS)
    : undefined;
  for (const listener of [...leavingListeners]) listener();
}

// A page that Back or Forward brings back as it was left is not on its way anywhere.
window.addEventListener("pageshow", (event) => {
  if (event.persisted) setLeaving(false);
});

function showSignIn(): void {
  for (const listener of [...signedOutListeners]) listener();
}

function showNoAccess(refused: Refused): void {
  for (const listener of [...noAccessListeners]) listener(refused);
}

export function hasSession(): boolean {
  return readToken() !== null;
}

// The browser tells a page when another page changes what they share. It does not tell the
// page that made the change.
window.addEventListener("storage", (event) => {
  // A null key is the browser's storage being emptied, which takes the token with it.
  if (event.key !== TOKEN_KEY && event.key !== null) return;
  for (const listener of [...elsewhereListeners]) listener();
});

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Begins a sign-in. Makes a secret, keeps it for the way back, and sends the browser to the
 * server with the secret's hash only. It ends once the browser is on its way. While the
 * browser is on its way, calling it again does nothing: one press, one form.
 */
export async function beginSignIn(): Promise<void> {
  if (isLeavingToSignIn()) return;
  setLeaving(true);
  try {
    const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const hash = SAMPLE_DATA
      ? null
      : await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
    // Kept only now that its form is ready, and sent in the same step.
    if (!keep(SECRET_KEY, secret)) throw new ApiError(STORAGE_REFUSED);
    if (hash === null) {
      // Straight to the way back from sign-in, so that it runs as it does with a server.
      browser.leaveFor(`#handoff=${SAMPLE_HANDOFF}`);
      return;
    }
    browser.post(`${API_BASE}/auth/start`, { challenge: base64url(new Uint8Array(hash)) });
  } catch (cause) {
    // Nothing left the page, so the next press counts.
    setLeaving(false);
    throw cause;
  }
}

/**
 * Takes what sign-in left in the address bar. Call it before anything is drawn.
 * A hand-off is traded for a session at once. It counts only in the browser that began the
 * sign-in: where there is no secret waiting for it, it is taken out of the address and
 * nothing is sent anywhere.
 */
export function arrive(): Arrival {
  const fragment = takeFragment();
  if (fragment.kind === "none") return { kind: "none" };
  // The browser is back, so it is no longer on its way.
  setLeaving(false);
  const secret = read(SECRET_KEY);
  // A secret is for one sign-in.
  drop(SECRET_KEY);
  if (secret === null) return { kind: "none" };
  const answer = openSession(fragment.token, secret);
  // The screen that waits for this answer is drawn a moment later. A failure before then
  // is still its to show, and is not an error that nobody took.
  answer.catch(() => {});
  return { kind: "sign_in", answer };
}

interface Answer {
  status: number;
  body: unknown;
}

async function send(
  method: "GET" | "POST" | "PUT",
  path: string,
  token: string | null,
  signal?: AbortSignal,
  body?: unknown,
): Promise<Answer> {
  if (SAMPLE_DATA) {
    const sample = await import("../sample/server");
    return sample.answer(method, path, body);
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      signal,
    });
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw new ApiError("The server could not be reached.");
  }
  // An empty body, or one that is not JSON, reads as null.
  const answer: unknown = await response.json().catch(() => null);
  return { status: response.status, body: answer };
}

/** A call made as the signed-in person. Without a token it is not made at all. */
async function call(
  method: "GET" | "POST" | "PUT",
  path: string,
  signal?: AbortSignal,
  body?: unknown,
): Promise<Answer> {
  const token = readToken();
  if (token === null) {
    showSignIn();
    throw new SignedOutError();
  }
  const answer = await send(method, path, token, signal, body);
  if (answer.status === 401) {
    // A token that was replaced while the call was under way is not this call's to drop.
    if (readToken() === token) {
      drop(TOKEN_KEY);
      showSignIn();
    }
    throw new SignedOutError();
  }
  return answer;
}

function failure(status: number, said: string | null = null): ApiError {
  return new ApiError(
    status === 200
      ? "The server's answer could not be read."
      : `The server answered with an error (${status}).`,
    status,
    said,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asSession(body: unknown): Session | null {
  if (!isRecord(body) || typeof body.login !== "string") return null;
  const { role } = body;
  if (role !== "admin" && role !== "member") return null;
  return {
    login: body.login,
    name: typeof body.name === "string" ? body.name : null,
    avatarUrl: typeof body.avatarUrl === "string" ? body.avatarUrl : null,
    role,
  };
}

/** The account a refusal names, if it names one, and why it was refused when the server says. */
function refusalOf(body: unknown): Refused {
  const login = isRecord(body) ? body.login : null;
  const org = isRecord(body) ? body.org : null;
  const why = isRecord(body) ? body.why : null;
  return {
    login: typeof login === "string" && login !== "" ? login : null,
    ...(typeof org === "string" && /^[A-Za-z0-9-]{1,39}$/.test(org) ? { org } : {}),
    ...(why === "not-member" || why === "install-only" || why === "unread" ? { why } : {}),
  };
}

/**
 * The last step of signing in: the hand-off and the secret that waited for it, for a session.
 * During first-run setup the setup code goes too: whoever holds it becomes the first admin.
 */
async function openSession(handoff: string, secret: string): Promise<SessionAnswer> {
  const setup = keptSetupCode();
  const answer = await send("POST", "/auth/session", null, undefined, { handoff, secret, ...(setup === null ? {} : { setup }) });
  if (answer.status === 403) return { kind: "no_access", ...refusalOf(answer.body) };
  // Too old, or not for this secret. The person signs in again.
  if (answer.status === 400 || answer.status === 401) {
    return { kind: "signed_out", incomplete: true };
  }
  // Only the accounts set at install come in without asking the organization, and it could not be asked.
  if (answer.status === 503 && isRecord(answer.body) && answer.body.error === `${SIGN_IN_PROVIDER} cannot be reached`) {
    throw new ApiError(`${SIGN_IN_PROVIDER} cannot be reached to check your account right now. Try again in a few minutes.`, 503);
  }
  const opened = answer.status === 200 && isRecord(answer.body) ? answer.body : null;
  const session = opened === null ? null : asSession(opened.session);
  const token = opened === null ? null : opened.token;
  if (session === null || typeof token !== "string" || !isToken(token)) {
    throw failure(answer.status);
  }
  if (!keep(TOKEN_KEY, token)) throw new ApiError(STORAGE_REFUSED);
  return { kind: "signed_in", session };
}

/** Who is signed in. Without a stored token the answer is "signed out" and no call is made. */
export async function getSession(signal?: AbortSignal): Promise<SessionAnswer> {
  if (!hasSession()) return { kind: "signed_out" };
  let answer: Answer;
  try {
    answer = await call("GET", "/api/session", signal);
  } catch (cause) {
    if (cause instanceof SignedOutError) return { kind: "signed_out" };
    throw cause;
  }
  if (answer.status === 403) return { kind: "no_access", ...refusalOf(answer.body) };
  const session = answer.status === 200 ? asSession(answer.body) : null;
  if (session === null) throw failure(answer.status);
  return { kind: "signed_in", session };
}

/** The service a 502 names as the one that could not be asked, if it names one in plain words. */
function failedService(body: unknown): string | null {
  const name = isRecord(body) ? body.connector : null;
  return typeof name === "string" && /^[A-Za-z][A-Za-z ]{1,30}$/.test(name) ? name : null;
}

/**
 * What a 502 says of the service it names. The server tells what the service did when it knows
 * (UpstreamAnswer in the API's web.ts): the status it answered with, or that it gave no answer in
 * time. Only without either is it "could not be reached": a refusal is not an outage.
 */
function upstreamWords(service: string, body: unknown): string {
  const answered = isRecord(body) && typeof body.answered === "number" && Number.isInteger(body.answered) ? body.answered : null;
  if (answered === 401 || answered === 403) return `${service} refused the request (${answered}).`;
  if (answered !== null && answered >= 100 && answered <= 599) return `${service} answered with an error (${answered}).`;
  if (isRecord(body) && body.timedOut === true) return `${service} did not answer in time.`;
  return `${service} could not be reached.`;
}

/** Whether a body has the outline a screen needs. Only the outline: screens cope with the rest. */
export type Check<T> = (body: unknown) => body is T;

/** The server's refusals every screen may meet, in words for the person at the screen. */
/** What a member is told when they try what only an admin may do. */
export const ADMINS_ONLY_WORDS = "Only an admin can change this.";

const COMMON_REFUSED: Readonly<Record<string, string>> = {
  "Autopilot is paused": "Autopilot is paused. Resume it to start new work.",
  // A member on an admin's route: a refusal of the one action, never "no access".
  "admins only": ADMINS_ONLY_WORDS,
};

/** What a refusal means in the person's words: the screen's own words first, then the common ones. */
function refusalWords(said: string, refusals: Readonly<Record<string, string>>): string | null {
  if (Object.hasOwn(refusals, said)) return refusals[said] ?? null;
  if (Object.hasOwn(COMMON_REFUSED, said)) return COMMON_REFUSED[said] ?? null;
  return null;
}

/**
 * What every screen's call does with the answer. A 403 means the account may no longer come in
 * (it left the organization, or the list, while the app was open), except "admins only": that is
 * a member on an admin's route, and reads as a refusal of that one call. A 502 names the service
 * that could not be asked, and what it did when the server says so. A refusal the screen knows
 * becomes its words; anything else says what the server answered.
 */
function settle<T>(answer: Answer, check: Check<T>, refusals: Readonly<Record<string, string>>): T {
  const adminsOnly = answer.status === 403 && isRecord(answer.body) && answer.body.error === "admins only";
  // Another person's ticket (Team, step 2): the page says whose it is, and the person stays in.
  if (answer.status === 403 && isRecord(answer.body) && answer.body.error === NOT_YOURS) {
    const assignee = typeof answer.body.assignee === "string" && answer.body.assignee !== "" ? answer.body.assignee : "someone else";
    // An unassigned ticket another person sent or created: says so. A server from before says neither.
    const by = answer.body.by === "sent" || answer.body.by === "created" ? answer.body.by : undefined;
    throw new ApiError(notYoursWords(assignee, by), 403, NOT_YOURS);
  }
  // Another person's own run of no ticket (a draft), or their draft: the same plain page, naming
  // nobody, in the screen's own words when it has some.
  if (answer.status === 403 && isRecord(answer.body) && answer.body.error === NOT_YOUR_RUN) {
    throw new ApiError(refusals[NOT_YOUR_RUN] ?? NOT_YOUR_RUN_WORDS, 403, NOT_YOUR_RUN);
  }
  if (answer.status === 403 && !adminsOnly) {
    showNoAccess(refusalOf(answer.body));
    throw new SignedOutError();
  }
  if (answer.status === 200 && check(answer.body)) return answer.body;
  if (answer.status === 502) {
    const service = failedService(answer.body);
    if (service !== null) throw new ApiError(upstreamWords(service, answer.body), answer.status);
  }
  const said = isRecord(answer.body) && typeof answer.body.error === "string" ? answer.body.error : "";
  const words = refusalWords(said, refusals);
  throw words === null ? failure(answer.status, said || null) : new ApiError(words, answer.status, said || null);
}

const actedListeners = new Set<() => void>();

/**
 * Calls back each time the server has answered an action of the signed-in person (a POST),
 * whether it took it or refused it: the regions on screen read again (api/resource.tsx).
 * Returns how to stop.
 */
export function onActed(listener: () => void): () => void {
  actedListeners.add(listener);
  return () => {
    actedListeners.delete(listener);
  };
}

/**
 * A screen's read. Its answer must pass `check`. Every screen reads through this, so that a
 * refusal, a lost session and a service that is down read the same on every screen.
 * `refusals` maps the server's error to the words the screen shows.
 */
export async function apiGet<T>(
  path: string,
  check: Check<T>,
  signal?: AbortSignal,
  refusals: Readonly<Record<string, string>> = {},
): Promise<T> {
  return settle(await call("GET", path, signal), check, refusals);
}

/**
 * A screen's action. `refusals` maps the server's error to the words the screen shows.
 * The body is sent as JSON.
 *
 * `byItself`: the page makes the call with nobody pressing, as the ticket's page does for a pull
 * request nobody explained. That is no action of a person's, and it comes right after the page
 * was read: the screens are not told to read again. What it started shows as a change made
 * anywhere else does, through the change stamp.
 */
/**
 * Says an action may have been taken though no answer told so (a POST whose answer never
 * arrived): the regions on screen read again, as after an answer, to show what is now true.
 */
export function mayHaveActed(): void {
  for (const listener of [...actedListeners]) listener();
}

export async function apiPost<T>(
  path: string,
  body: unknown,
  check: Check<T>,
  refusals: Readonly<Record<string, string>> = {},
  signal?: AbortSignal,
  byItself = false,
): Promise<T> {
  const answer = await call("POST", path, signal, body);
  // Taken or refused, the server has answered: what the screens show may be old now. A
  // browser's own sign-up for alerts is not a thing a person did to a ticket, and changes none.
  if (!byItself && !path.startsWith("/api/alerts/")) for (const listener of [...actedListeners]) listener();
  return settle(answer, check, refusals);
}

/** A save that replaces the whole of what is kept, as a save of Security's settings does. The body is sent as JSON. */
export async function apiPut<T>(
  path: string,
  body: unknown,
  check: Check<T>,
  refusals: Readonly<Record<string, string>> = {},
  signal?: AbortSignal,
): Promise<T> {
  return settle(await call("PUT", path, signal, body), check, refusals);
}

function isShell(body: unknown): body is ShellData {
  return (
    isRecord(body) &&
    typeof body.generatedAt === "string" &&
    (body.paused === null || typeof body.paused === "boolean") &&
    (body.needsYou === null || typeof body.needsYou === "number") &&
    (body.slots === null ||
      (isRecord(body.slots) &&
        typeof body.slots.used === "number" &&
        // Null: Settings sets no limit on how many run at once.
        (typeof body.slots.total === "number" || body.slots.total === null))) &&
    isRecord(body.counts) &&
    Array.isArray(body.attention)
  );
}

/** The frame's data: the sidebar's counts, the agent slots and the pause switch. */
export function getShell(signal?: AbortSignal): Promise<ShellData> {
  return apiGet("/api/shell", isShell, signal);
}

const PAUSE_REFUSED: Readonly<Record<string, string>> = {
  "Autopilot has no bucket to keep the setting in yet":
    "Autopilot cannot be paused yet: its settings have nowhere to be kept.",
};

/** Pauses Autopilot, or resumes it. While paused, no new run starts. */
export async function setPaused(paused: boolean): Promise<{ paused: boolean }> {
  return apiPost(
    "/api/pause",
    { paused } satisfies PauseRequest,
    (body): body is { paused: boolean } => isRecord(body) && body.paused === paused,
    PAUSE_REFUSED,
  );
}

/** What the server's refusals of a ticket mean, in words for the person at the screen. */
const SEND_REFUSED: Readonly<Record<string, string>> = {
  "the ticket is closed": "The ticket is closed in Linear.",
  "no such ticket": "Linear has no such ticket.",
  "the team has no autopilot label": "The team has no autopilot label in Linear.",
  busy: "Every agent slot is in use. Send it when a run ends.",
  "another send of the ticket is under way": "Someone is sending this ticket right now. Try again in a moment.",
  "the ticket cannot start": "Autopilot does not start this ticket: it is in progress in Linear, split into parts, or infrastructure.",
  "pick one of the models and effort levels": "Autopilot does not offer that model, effort or skill. Pick another.",
  // Start after (waits.ts on the server).
  itself: "A ticket cannot start after itself.",
  "no such ticket to start after": "One of the tickets it starts after is not one of the team's in Linear.",
  "name at most 20 of the team's tickets to start after": "A ticket can start after at most 20 others.",
  "Autopilot keeps no waits without its bucket": "This Autopilot has no storage to keep waits in, so a ticket cannot start after another.",
  // Let Autopilot decide (batches.ts on the server).
  "no such batch": "Autopilot no longer has the tickets sent with it.",
  "the batch is another person's": "Those tickets were sent by someone else.",
  "the ticket is not one of the batch's": "It was not one of the tickets ticked.",
  "the batch's order is being worked out already": "Autopilot is already working out the order of the others.",
  "Autopilot keeps no batches without its bucket": "This Autopilot has no storage to keep tickets sent together in.",
};

/**
 * Hands a ticket to Autopilot: the server puts the autopilot label on it, as a person would
 * in Linear. `already` is true when the ticket had the label. `claude` is the model and
 * effort its runs use, and the repository's skill they load first when one is picked; left
 * out, the server's default, and Autopilot decides on a skill.
 */
export async function sendTicket(key: string, claude?: ClaudeChoice, after: readonly string[] = [], batch?: string): Promise<{ already: boolean }> {
  let sent: { ok: true; already?: unknown };
  // `after`: the tickets it starts after (Start after). Kept first, then it is sent: it waits in
  // the Queue until each has merged. `batch`: sent with others to Let Autopilot decide, it waits
  // in the Queue until their order is worked out.
  const waits = { ...(after.length > 0 ? { after } : {}), ...(batch !== undefined ? { batch } : {}) };
  try {
    sent = await apiPost(
      "/api/send",
      claude
        ? { ticket: key, model: claude.model, effort: claude.effort, ...(claude.skill ? { skill: claude.skill } : {}), ...waits }
        : { ticket: key, ...waits },
      (body): body is { ok: true; already?: unknown } => isRecord(body) && body.ok === true,
      SEND_REFUSED,
    );
  } catch (cause) {
    // A pick the repository's reviewers refuse (the judge is never the author) is said in the
    // server's own sentence, written for the person (bindingsRefusal), as Settings → Skills shows it.
    // Only a sentence: the server's terse refusals keep the screen's words above.
    if (cause instanceof ApiError && cause.status === 400 && cause.said && /^[A-Z].*[.]$/.test(cause.said)) {
      throw new ApiError(cause.said, cause.status, cause.said);
    }
    // A wait that would close a circle names it.
    if (cause instanceof ApiError && cause.said?.startsWith("circle: ")) {
      throw new ApiError(`Not sent: starting after those would close a circle, ${cause.said.slice(8)}, and none of them could start by itself.`, cause.status, cause.said);
    }
    throw cause;
  }
  return { already: sent.already === true };
}

/**
 * Drops the token first, then tells the server, then shows the sign-in screen.
 * The server is told with the token it should forget. Whether it answers does not matter.
 * The token is gone for every tab of this browser, and each open one is told. So is a
 * sign-in that is under way in another tab: its secret goes too.
 */
export async function signOut(): Promise<void> {
  const token = readToken();
  drop(TOKEN_KEY);
  drop(SECRET_KEY);
  try {
    await send("POST", "/auth/sign-out", token, AbortSignal.timeout(SIGN_OUT_WAIT_MS));
  } catch {
    // Signed out on this side either way.
  }
  // Another tab may have signed in while the server was being told. This tab has followed
  // it by now, and that session is not this sign-out's to hide.
  if (readToken() === null) showSignIn();
}

// ---------------------------------------------------------------------------------------------
// First-run setup (@autopilot/core/screens, setup.ts). Its calls need no session, bar the last:
// the setup code is what lets them in.

/** The setup code this browser was given, while setup is under way. */
export function keptSetupCode(): string | null {
  const kept = read(SETUP_CODE_KEY);
  return kept !== null && setupCodeOf(kept) !== null ? kept : null;
}

/** Keeps the setup code for the steps to come. False: this browser keeps nothing. */
export function keepSetupCode(code: string): boolean {
  return keep(SETUP_CODE_KEY, code);
}

export function forgetSetupCode(): void {
  drop(SETUP_CODE_KEY);
}

/** Whether this install is still to be set up. A server from before setup has no such route: it is set up. */
export async function getSetupOpen(signal?: AbortSignal): Promise<SetupOpen> {
  const answer = await send("GET", "/api/setup", null, signal);
  if (answer.status === 404) return "closed";
  const said = isRecord(answer.body) ? answer.body.setup : null;
  if (answer.status === 200 && (said === "open" || said === "closed" || said === "unknown")) return said;
  throw failure(answer.status);
}

function isSetupProgress(body: unknown): body is SetupProgress {
  if (!isRecord(body)) return false;
  const app = body.github;
  return (
    (body.address === null || typeof body.address === "string") &&
    (body.admin === null || typeof body.admin === "string") &&
    (app === null ||
      (isRecord(app) &&
        typeof app.name === "string" &&
        typeof app.owner === "string" &&
        typeof app.installUrl === "string" &&
        (app.permissionsUrl === undefined || typeof app.permissionsUrl === "string") &&
        (app.repositories === null || typeof app.repositories === "number"))) &&
    typeof body.linear === "boolean" &&
    typeof body.claude === "boolean" &&
    typeof body.codex === "boolean" &&
    typeof body.done === "boolean"
  );
}

const isSetupForm = (body: unknown): body is SetupAppForm =>
  isRecord(body) && typeof body.action === "string" && typeof body.manifest === "string";

/** One of setup's calls. `signedIn`: sent with the session as well, as finishing is. */
async function setupPost<T>(path: string, body: unknown, check: Check<T>, signedIn = false): Promise<T> {
  const answer = await send("POST", path, signedIn ? readToken() : null, undefined, body);
  if (answer.status === 200 && check(answer.body)) return answer.body;
  if (answer.status === 502) {
    const service = failedService(answer.body);
    if (service !== null) throw new ApiError(upstreamWords(service, answer.body), answer.status);
  }
  const said = isRecord(answer.body) && typeof answer.body.error === "string" ? answer.body.error : "";
  const words = Object.hasOwn(SETUP_REFUSALS, said) ? SETUP_REFUSALS[said] : undefined;
  throw words === undefined ? failure(answer.status, said || null) : new ApiError(words, answer.status, said);
}

/** How far setup has come. Refused with "wrong code" when the code is not this install's. */
export const getSetupProgress = (code: string) => setupPost("/api/setup/state", { code }, isSetupProgress);

/** The form that has the sign-in provider make Autopilot's App, under `org` or the person's own account. */
export const startAppSetup = (code: string, address: string, org: string | null) =>
  setupPost("/api/setup/github/start", { code, address, org, api: API_BASE === "" ? null : API_BASE }, isSetupForm);

/** What the provider came back with, traded for the App. */
export const finishAppSetup = (code: string, githubCode: string, state: string) =>
  setupPost("/api/setup/github/finish", { code, githubCode, state }, isSetupProgress);

/** The first admin finishes setup: the code is spent. */
export const finishSetup = (code: string) => setupPost("/api/setup/finish", { code }, isSetupProgress, true);
