import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
  type ECDH,
} from "node:crypto";
import { alertWords, isRecord, type Ask, type PushAlert, type PushSent, type PushStateAnswer } from "@autopilot/core";
import { safeReason } from "../../errors";
import { publicBaseUrl, type HttpRequest } from "../../http";
import type { Deps } from "../../ports";
import type { TaggedObjects } from "../ops/port";
import { NO_LIST, entryOf, keptMembers } from "../team/members";
import { UpstreamError } from "../../home";
import { assigneeOfTicket, ownView, peopleForAlerts, sees, sentByOf } from "../team/mine";

/**
 * Alerts on a person's computer when Claude asks, with Autopilot open or not: Web Push. A
 * browser that turns alerts on gives its push address and keys (POST /api/alerts/push), and
 * Autopilot sends each new ask there, encrypted for that browser alone (RFC 8291), signed with
 * Autopilot's own key (VAPID, RFC 8292). The browser's service worker shows it.
 *
 * Both are kept in the bucket's `config/` folder: the key Autopilot makes the first time a
 * browser asks for it, and the browsers that take alerts, each with whose it is and what its
 * push service said to the last few alerts. An alert goes only to the browsers of people who
 * may use Autopilot at the moment it is sent (ownersOf). Autopilot writes no logs, so that is where a person sees whether an alert
 * went out: a push service that takes an alert has it, and what the computer then does with it
 * is the computer's (docs/alerts.md).
 */

/** Autopilot's push key: a P-256 key pair, made once. */
export const PUSH_KEY_KEY = "config/push-key.json";
/** The browsers that take alerts. */
export const PUSH_LIST_KEY = "config/push.json";
/** The most browsers kept. A browser turned on again replaces its own entry. */
export const PUSH_KEPT = 40;
/** The most results kept with each browser: enough for the asks an open page sees between two looks. */
export const PUSH_RESULTS_KEPT = 20;
/** How long a push service keeps an alert for a computer that is off: a day. */
export const PUSH_TTL_S = 24 * 60 * 60;
/** How long a browser kept without its owner's account number waits for them to sign in from it: 30 days. */
export const UNOWNED_KEPT_MS = 30 * 24 * 60 * 60_000;
/** How long one send may take. */
export const PUSH_TIMEOUT_MS = 4_000;
const TRIES = 4;

/**
 * The push services a browser's address may be at: Chrome's, Firefox's, Safari's and Edge's.
 * Autopilot sends to nothing else, whatever a browser says.
 */
const PUSH_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/,
  /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/,
];

export interface PushKey {
  v: 1;
  /** The public key, uncompressed, base64url: what a browser subscribes with. */
  publicKey: string;
  /** The private key's scalar, base64url. */
  privateKey: string;
}

export interface PushBrowser {
  endpoint: string;
  /** The browser's public key for the message, base64url. */
  p256dh: string;
  /** The browser's secret for the message, base64url. */
  auth: string;
  /** Who turned alerts on in it, by GitHub login. */
  login: string;
  /**
   * Who turned alerts on in it, by GitHub's number for the account: a login can be given up and
   * taken by someone else, the number cannot. Left out in a browser kept before 2026-12-11: such
   * a browser is sent nothing until its owner signs in from it again, which keeps the number
   * (stampOwner), and is forgotten UNOWNED_KEPT_MS after it was saved (ownersOf).
   */
  accountId?: number;
  /** ISO 8601 */
  at: string;
  /** What its push service said to the last alerts sent to it, oldest first, at most PUSH_RESULTS_KEPT. Left out before the first. */
  results?: PushResult[];
}

/** What a push service said to one alert: its HTTP status, or 0 when it could not be reached in time. */
export interface PushResult {
  /** The alert's id: an open page that sees the ask can tell whether its alert went out. */
  id: string;
  /** ISO 8601 */
  at: string;
  status: number;
}

/** The push service took the message, to hand to the browser. */
const taken = (status: number): boolean => status >= 200 && status < 300;
/** The push service says the browser is gone: it unsubscribed, or its subscription ran out. */
const isGone = (status: number): boolean => status === 404 || status === 410;

/** One message to one push service. */
export interface PushRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
}

const b64u = (bytes: Buffer) => bytes.toString("base64url");
const fromB64u = (text: string) => Buffer.from(text, "base64url");
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A base64url text that decodes to `length` bytes, or null. */
function bytesOf(text: unknown, length: number): Buffer | null {
  if (typeof text !== "string" || !BASE64URL.test(text)) return null;
  const bytes = fromB64u(text);
  return bytes.length === length ? bytes : null;
}

/** A public P-256 key, uncompressed: 65 bytes, the first 4. */
const isPublicKey = (bytes: Buffer | null): bytes is Buffer => bytes !== null && bytes[0] === 4;

/** Whether a browser's push address is one Autopilot sends to. */
export function isPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > 1_000) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.port === "" && url.username === "" && PUSH_HOSTS.some((host) => host.test(url.hostname));
}

/** A browser's push subscription, as PushSubscription.toJSON() gives it, or null. */
export function readSubscription(body: unknown): Pick<PushBrowser, "endpoint" | "p256dh" | "auth"> | null {
  if (!isRecord(body) || !isPushEndpoint(body.endpoint) || !isRecord(body.keys)) return null;
  const { p256dh, auth } = body.keys;
  if (!isPublicKey(bytesOf(p256dh, 65)) || bytesOf(auth, 16) === null) return null;
  return { endpoint: body.endpoint, p256dh: p256dh as string, auth: auth as string };
}

function readKey(value: unknown): PushKey | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const pub = bytesOf(value.publicKey, 65);
  if (!isPublicKey(pub)) return null;
  // A key made before 2026-12-10 may have lost the leading zero bytes of its private half, as one
  // in 256 did (makePushKey): it is put back to its 32 bytes.
  const raw = typeof value.privateKey === "string" && BASE64URL.test(value.privateKey) ? fromB64u(value.privateKey) : null;
  if (raw === null || raw.length < 1 || raw.length > 32) return null;
  return { v: 1, publicKey: value.publicKey as string, privateKey: b64u(fullScalar(raw)) };
}

/** A P-256 private key as its 32 bytes: Node gives it without its leading zero bytes. */
const fullScalar = (bytes: Buffer): Buffer => (bytes.length >= 32 ? bytes : Buffer.concat([Buffer.alloc(32 - bytes.length), bytes]));

/** A saved result, or null when it is not as Autopilot writes it. */
function readResult(value: unknown): PushResult | null {
  if (!isRecord(value)) return null;
  const { id, at, status } = value;
  return typeof id === "string" && typeof at === "string" && typeof status === "number" && Number.isInteger(status)
    ? { id, at, status }
    : null;
}

const isAccountId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The saved browsers, strictly: null when the list is there and not as Autopilot writes it. */
export function savedBrowsers(value: unknown): PushBrowser[] | null {
  if (value === null || value === undefined) return [];
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.browsers)) return null;
  const browsers: PushBrowser[] = [];
  for (const item of value.browsers) {
    const sub = readSubscription(isRecord(item) ? { endpoint: item.endpoint, keys: item } : null);
    if (!sub || !isRecord(item) || typeof item.login !== "string" || typeof item.at !== "string") return null;
    const accountId = isAccountId(item.accountId) ? item.accountId : undefined;
    // A list from before results were kept has none, one from before 2026-12-11 kept only the
    // last (`last`), and one that cannot be read is left out.
    const results = (Array.isArray(item.results) ? item.results : [item.last])
      .map(readResult)
      .filter((result): result is PushResult => result !== null)
      .slice(-PUSH_RESULTS_KEPT);
    browsers.push({
      ...sub,
      login: item.login,
      ...(accountId !== undefined ? { accountId } : {}),
      at: item.at,
      ...(results.length > 0 ? { results } : {}),
    });
  }
  return browsers;
}

/** A new key pair. */
export function makePushKey(): PushKey {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { v: 1, publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(fullScalar(ecdh.getPrivateKey())) };
}

/**
 * Autopilot's push key. With `make`, made and kept the first time: two calls at once keep one
 * of theirs, and both answer with it. Without, null until then. Throws when the bucket cannot
 * be read or written, or holds a key Autopilot did not write.
 */
export async function pushKey(objects: TaggedObjects, make: boolean): Promise<PushKey | null> {
  for (let tries = 0; tries < TRIES; tries++) {
    const read = await objects.getJsonTagged(PUSH_KEY_KEY);
    if (read !== null) {
      const key = readKey(read.value);
      if (key === null) throw new Error(`${PUSH_KEY_KEY} is not in the form Autopilot writes`);
      return key;
    }
    if (!make) return null;
    const made = makePushKey();
    if ((await objects.putJsonIf(PUSH_KEY_KEY, made, { ifNoneMatch: "*" })) !== null) return made;
  }
  throw new Error(`${PUSH_KEY_KEY} could not be made`);
}

/**
 * Changes the list of browsers, written only over the version read, so that two browsers
 * turned on at once both stay. Throws when the list cannot be read, is not as Autopilot
 * writes it, or changed under every try.
 */
async function changeBrowsers(objects: TaggedObjects, change: (browsers: PushBrowser[]) => PushBrowser[] | null): Promise<void> {
  for (let tries = 0; tries < TRIES; tries++) {
    const read = await objects.getJsonTagged(PUSH_LIST_KEY);
    const saved = savedBrowsers(read?.value ?? null);
    if (saved === null) throw new Error(`${PUSH_LIST_KEY} is not in the form Autopilot writes`);
    const changed = change(saved);
    if (changed === null) return;
    const condition = read === null ? { ifNoneMatch: "*" as const } : { ifMatch: read.etag };
    if ((await objects.putJsonIf(PUSH_LIST_KEY, { v: 1, browsers: changed }, condition)) !== null) return;
  }
  throw new Error(`${PUSH_LIST_KEY} changed under each of ${TRIES} tries`);
}

/**
 * Keeps a browser that turned alerts on: its entry, newest last, with what its push service
 * said when it was kept before. True when it was not kept before.
 */
export async function addBrowser(objects: TaggedObjects, browser: PushBrowser): Promise<boolean> {
  let added = false;
  await changeBrowsers(objects, (browsers) => {
    const before = browsers.find((kept) => kept.endpoint === browser.endpoint);
    added = before === undefined;
    const entry: PushBrowser = before?.results ? { ...browser, results: before.results } : browser;
    return [...browsers.filter((kept) => kept.endpoint !== browser.endpoint), entry].slice(-PUSH_KEPT);
  });
  return added;
}

/**
 * One browser as it was read: the same browser still, unless it was turned on again since, by
 * whoever, which gives it a new `at`.
 */
const entryKey = (browser: Pick<PushBrowser, "endpoint" | "at">) => `${browser.at} ${browser.endpoint}`;

/**
 * Keeps what each browser's push service said to an alert; forgets the browsers the push service
 * says are gone, those whose owner may no longer use Autopilot, and those kept too long without
 * an owner. One write, over the version read. Other browsers are left as they are.
 */
async function keepResults(
  objects: TaggedObjects,
  results: ReadonlyMap<string, number>,
  alert: { id: string; at: string },
  owners: Pick<Owners, "shut">,
): Promise<void> {
  await changeBrowsers(objects, (browsers) =>
    browsers
      .filter((kept) => !isGone(results.get(kept.endpoint) ?? 0) && !owners.shut.has(entryKey(kept)))
      .map((kept) => {
        const status = results.get(kept.endpoint);
        if (status === undefined) return kept;
        const earlier = (kept.results ?? []).filter((result) => result.id !== alert.id);
        return { ...kept, results: [...earlier, { ...alert, status }].slice(-PUSH_RESULTS_KEPT) };
      }),
  );
}

/** Whose the browsers an alert is for are, as far as is known now. */
interface Owners {
  /** The browsers of people who may use Autopilot: the alert goes to these. */
  allowed: PushBrowser[];
  /** Browsers whose owner may not use Autopilot, or kept too long without an owner, by entryKey: forgotten. */
  shut: Set<string>;
  /** Browsers kept without their owner's account number: sent nothing, and kept for their owner to sign in from. */
  unowned: number;
  /** Of `shut`, those kept too long without an owner. */
  stale: number;
}

/**
 * Which browsers may be sent an alert: those of people who may come in now (the accounts set at
 * install, and the organization's members as last read: web/team/members.ts), as every call
 * from the web app is checked. While GitHub has not given the members for over an hour, a
 * member's browser is sent nothing but kept for when it does. Every alert is sent
 * through here, whoever sends it. A browser kept before owners were kept by number has only a
 * login, and a login can change hands: it is sent nothing, and its owner is never looked up by
 * it. It gets its owner only when that person signs in from it (stampOwner), and is forgotten
 * UNOWNED_KEPT_MS after it was saved. Without the list (the web app is off, or set wrong)
 * nothing is sent and nothing forgotten.
 */
async function ownersOf(deps: Deps, browsers: readonly PushBrowser[]): Promise<Owners | null> {
  const web = deps.env.web;
  if (web.state !== "on") return null;
  const owners: Owners = { allowed: [], shut: new Set(), unowned: 0, stale: 0 };
  const owned = browsers.filter((browser) => browser.accountId !== undefined && !web.config.adminIds.includes(browser.accountId));
  const kept = owned.length > 0 ? await keptMembers(deps) : null;
  for (const browser of browsers) {
    if (browser.accountId === undefined) {
      const saved = Date.parse(browser.at);
      if (Number.isFinite(saved) && deps.now() - saved < UNOWNED_KEPT_MS) owners.unowned++;
      else {
        owners.shut.add(entryKey(browser));
        owners.stale++;
      }
    } else if (web.config.adminIds.includes(browser.accountId)) owners.allowed.push(browser);
    else {
      const entry = deps.ui.team.objects ? entryOf(kept, browser.accountId, deps.now()) : NO_LIST;
      if (!("refused" in entry)) owners.allowed.push(browser);
      else if (entry.refused !== "unread") owners.shut.add(entryKey(browser));
    }
  }
  return owners;
}

/** The ticket an alert opens, from its path: /features/ENG-1. Null for an alert of no ticket. */
const ticketOfAlert = (alert: Pick<PushAlert, "path">): string | null => /^\/(?:features|run)\/([^/?#]+)$/.exec(alert.path)?.[1] ?? null;

/**
 * The browsers of the people who see the alert's ticket: an admin's as a member's, by their own
 * view, and by the one rule (team/mine.ts): an unassigned ticket someone sent, or created, is
 * theirs. Null when that cannot be read now (Linear, who sent it, or the people's links): the
 * alert then goes to nobody and is not given, so the tick tries it again (moments.ts,
 * retryAlerts) until it can be read, and gives it up as any other. Its words hold a line of the
 * ticket, which the door would refuse another member.
 */
async function toWhoseTicket(deps: Deps, alert: Pick<PushAlert, "path">, owners: Owners): Promise<Owners | null> {
  const raw = ticketOfAlert(alert);
  if (raw === null) return owners;
  let key: string;
  try {
    key = decodeURIComponent(raw).toUpperCase();
  } catch {
    return owners;
  }
  let assignee: Awaited<ReturnType<typeof assigneeOfTicket>>;
  let sender: string | null = null;
  let people: Awaited<ReturnType<typeof peopleForAlerts>>;
  try {
    assignee = await assigneeOfTicket(deps, key);
    if (assignee === null) {
      sender = (await sentByOf(deps, key))?.login ?? null;
      if (sender === null) return owners;
    }
    people = await peopleForAlerts(deps);
  } catch (error) {
    deps.recent.note("push", `whose ${key} is could not be read: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
    return null;
  }
  const allowed: PushBrowser[] = [];
  for (const browser of owners.allowed) {
    if (browser.accountId === undefined) continue;
    if (sees(await ownView(deps, { id: browser.accountId, role: "member", login: browser.login }, people), assignee, sender)) allowed.push(browser);
  }
  return { ...owners, allowed };
}

/** What a push service said, as a screen is told it. */
const sentOf = (result: PushResult): PushSent => ({
  id: result.id,
  at: result.at,
  ok: taken(result.status),
  status: result.status,
});

/**
 * Where a browser's pushed alerts stand: whether Autopilot pushes to it, and what its push
 * service said last. With `ids`, also what it said to the alert for each of those asks.
 */
export async function pushStateOf(objects: TaggedObjects, endpoint: string, ids?: readonly string[]): Promise<PushStateAnswer> {
  const saved = savedBrowsers((await objects.getJsonTagged(PUSH_LIST_KEY))?.value ?? null);
  if (saved === null) throw new Error(`${PUSH_LIST_KEY} is not in the form Autopilot writes`);
  const browser = saved.find((kept) => kept.endpoint === endpoint);
  const kept = browser?.results ?? [];
  const last = kept.at(-1);
  return {
    listed: browser !== undefined,
    last: last ? sentOf(last) : null,
    ...(ids ? { results: kept.filter((result) => ids.includes(result.id)).map(sentOf) } : {}),
  };
}

/**
 * Keeps whose a browser is when the person who turned alerts on in it is the one calling, and
 * it was kept before owners were kept by number. Nothing is written otherwise.
 */
export async function stampOwner(objects: TaggedObjects, endpoint: string, who: { id: number; login: string }): Promise<void> {
  await changeBrowsers(objects, (browsers) => {
    const browser = browsers.find((kept) => kept.endpoint === endpoint);
    if (!browser || browser.accountId !== undefined || browser.login !== who.login) return null;
    return browsers.map((kept) => (kept === browser ? { ...kept, accountId: who.id } : kept));
  });
}

/** Forgets browsers. Nothing is written when none of them is kept. */
export async function removeBrowsers(objects: TaggedObjects, endpoints: readonly string[]): Promise<void> {
  const gone = new Set(endpoints);
  await changeBrowsers(objects, (browsers) => {
    const left = browsers.filter((kept) => !gone.has(kept.endpoint));
    return left.length === browsers.length ? null : left;
  });
}

const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
const ONE = Buffer.from([1]);
/** The size of the one record a message is: more than any alert. */
const RECORD_SIZE = 4096;

/**
 * A message encrypted for one browser, as RFC 8291 says: "aes128gcm", one record. `salt` and
 * `sender` are fresh for each message; tests give them.
 */
export function encryptFor(
  payload: Buffer,
  browser: Pick<PushBrowser, "p256dh" | "auth">,
  salt: Buffer,
  sender: ECDH,
): Buffer {
  const theirs = fromB64u(browser.p256dh);
  const ours = sender.getPublicKey();
  const secret = sender.computeSecret(theirs);
  const ikm = hmac(hmac(fromB64u(browser.auth), secret), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours, ONE]));
  const prk = hmac(salt, ikm);
  const key = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), ONE])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), ONE])).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  // The last record ends with 2, and has no padding.
  const sealed = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(ours.length, 20);
  return Buffer.concat([header, ours, sealed]);
}

/**
 * The Authorization header that says the message is Autopilot's (RFC 8292): a token for the
 * push service's origin, good for 12 hours, signed with Autopilot's key. `contact` is how the
 * push service may reach whoever runs it: Autopilot's own address.
 */
export function vapidHeader(endpoint: string, key: PushKey, contact: string, nowMs: number): string {
  const pub = fromB64u(key.publicKey);
  const privateKey = createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: key.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: "jwk",
  });
  const part = (value: unknown) => b64u(Buffer.from(JSON.stringify(value)));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 60 * 60, sub: contact };
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const signature = sign("sha256", Buffer.from(unsigned), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${key.publicKey}`;
}

/** The message for one browser. */
export function pushRequest(browser: PushBrowser, key: PushKey, payload: Buffer, contact: string, nowMs: number): PushRequest {
  const salt = randomBytes(16);
  const sender = createECDH("prime256v1");
  sender.generateKeys();
  return {
    endpoint: browser.endpoint,
    headers: {
      TTL: String(PUSH_TTL_S),
      Urgency: "high",
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      Authorization: vapidHeader(browser.endpoint, key, contact, nowMs),
    },
    body: encryptFor(payload, browser, salt, sender),
  };
}

/** What one browser's push service said to an alert. */
export interface PushOutcome {
  endpoint: string;
  /** What the push service said, and when. */
  sent: PushSent;
  /** The push service says the browser is gone: Autopilot has forgotten it. */
  gone: boolean;
}

/**
 * Sends an alert to every browser that takes them, or with `only` to that one: only to those
 * of people who may use Autopilot now (ownersOf). What each push service said is kept with its
 * browser, and those it says are gone are forgotten, as are those of people who may no longer
 * use Autopilot. Never throws, and never waits long: an alert that does not go out is noted.
 * `contact` is Autopilot's own https address. Gives what each push service said: nothing when
 * there was no browser to send to, or when the alert could not be made.
 */
export async function sendAlert(deps: Deps, alert: Omit<PushAlert, "v">, contact: string, only?: string): Promise<PushOutcome[]> {
  return (await pushAlert(deps, alert, contact, only)).outcomes;
}

/**
 * Sends an alert as sendAlert does, and says whether it was given: a push service took it for
 * at least one browser, or there was nobody to send it to (no browser, or none of a person who
 * may use Autopilot now). Not given when the bucket, the key or the list of accounts could not
 * be read, or no push service took it: worth trying again.
 */
export async function deliverAlert(deps: Deps, alert: Omit<PushAlert, "v">, contact: string, to?: readonly number[]): Promise<boolean> {
  return (await pushAlert(deps, alert, contact, undefined, to)).given;
}

/**
 * `to`: the accounts it is for, by GitHub's number (a review asked of one person, a review that
 * landed for the ticket's person): only their browsers, among those who may use Autopilot now.
 * Left out: the people whose view holds the alert's ticket.
 */
async function pushAlert(
  deps: Deps,
  alert: Omit<PushAlert, "v">,
  contact: string,
  only?: string,
  to?: readonly number[],
): Promise<{ outcomes: PushOutcome[]; given: boolean }> {
  const port = deps.ui.alerts;
  const objects = port.objects;
  if (!objects) return { outcomes: [], given: false };
  let sent: { browser: PushBrowser; status: number }[];
  let owners: Owners;
  try {
    const saved = savedBrowsers((await objects.getJsonTagged(PUSH_LIST_KEY))?.value ?? null);
    if (saved === null) throw new Error(`${PUSH_LIST_KEY} is not in the form Autopilot writes`);
    const browsers = only === undefined ? saved : saved.filter((browser) => browser.endpoint === only);
    if (browsers.length === 0) return { outcomes: [], given: true };
    const known = await ownersOf(deps, browsers);
    if (known === null) {
      deps.recent.note("push", `${alert.id} not sent: the web app's list of accounts is not set`);
      return { outcomes: [], given: false };
    }
    // An alert of a ticket goes to the people whose ticket it is: its assignee, or anyone while
    // nobody is assigned (Team, step 2). A test alert, of no ticket, goes as before.
    const whose =
      to !== undefined
        ? { ...known, allowed: known.allowed.filter((browser) => browser.accountId !== undefined && to.includes(browser.accountId)) }
        : only === undefined
          ? await toWhoseTicket(deps, alert, known)
          : known;
    // Whose its ticket is could not be read: sent to nobody now, and not given.
    if (whose === null) {
      deps.recent.note("push", `${alert.id} not sent: whose its ticket is could not be read`);
      return { outcomes: [], given: false };
    }
    owners = whose;
    const key = owners.allowed.length > 0 ? await pushKey(objects, false) : null;
    const payload = Buffer.from(JSON.stringify({ v: 1, ...alert } satisfies PushAlert));
    sent = key === null ? [] : await Promise.all(
      owners.allowed.map(async (browser) => {
        try {
          return { browser, status: await port.send(pushRequest(browser, key, payload, contact, deps.now())) };
        } catch {
          return { browser, status: 0 };
        }
      }),
    );
  } catch (error) {
    deps.recent.note("push", `${alert.id} not sent: ${safeReason(error)}`);
    return { outcomes: [], given: false };
  }
  // Nobody to send it to, or a push service took it.
  const given = owners.allowed.length === 0 || sent.some(({ status }) => taken(status));
  const gone = sent.filter(({ status }) => isGone(status));
  const failed = sent.filter(({ status }) => !taken(status) && !isGone(status));
  const said = [`${sent.length - gone.length - failed.length} sent`];
  if (gone.length > 0) said.push(`${gone.length} gone`);
  if (failed.length > 0) said.push(`${failed.length} failed (${[...new Set(failed.map(({ status }) => status))].join(", ")})`);
  const notAllowed = owners.shut.size - owners.stale;
  if (notAllowed > 0) said.push(`${notAllowed} forgotten: not one of the allowed accounts`);
  if (owners.stale > 0) said.push(`${owners.stale} forgotten: kept 30 days without its owner signing in there`);
  if (owners.unowned > 0) said.push(`${owners.unowned} held back: not signed in there since owners are kept by account`);
  deps.recent.note("push", `${alert.id}: ${said.join(", ")}`);
  if (sent.length === 0 && owners.shut.size === 0) return { outcomes: [], given };
  const at = new Date(deps.now()).toISOString();
  try {
    await keepResults(objects, new Map(sent.map(({ browser, status }) => [browser.endpoint, status])), { id: alert.id, at }, owners);
  } catch (error) {
    // The alert went out all the same: only what the push services said is not on the list.
    deps.recent.note("push", `${alert.id}: what the push services said was not kept: ${safeReason(error)}`);
  }
  const outcomes = sent.map(({ browser, status }) => ({
    endpoint: browser.endpoint,
    sent: sentOf({ id: alert.id, at, status }),
    gone: isGone(status),
  }));
  return { outcomes, given };
}

/** How a push service may reach whoever runs Autopilot: its own https address. */
export const contactOf = (request: HttpRequest, deps: Deps): string =>
  publicBaseUrl(request, deps.publicBaseUrl) ?? `https://${request.host}`;

/** At most `max` characters: an alert shows a few lines, and a push service takes a few kilobytes. */
export const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const shortWords = (words: { title: string; body: string }) => ({ title: clip(words.title, 120), body: clip(words.body, 300) });

/**
 * The alert for what a run's session asks. Its id is the session card's. It opens the ticket's
 * page, as every alert does: the ticket's page takes every answer, a session's too (it shows
 * the session's question at its top), and the run's page is the live view.
 */
export function sessionAlert(runId: string, ticketKey: string, ask: Ask): Omit<PushAlert, "v"> {
  const line = ask.kind === "plan" ? ask.plan.summary : (ask.questions[0]?.question ?? null);
  return {
    id: `session:${runId}:${ask.askId}`,
    ...shortWords(alertWords({ kind: ask.kind, ticketKey, line: line || null, ticketTitle: null })),
    path: `/features/${encodeURIComponent(ticketKey)}`,
  };
}

/** The alert for a run that stopped to ask. Its id is the questions card's. It opens the ticket's page. */
export function questionsAlert(runId: string, ticketKey: string, questions: readonly string[]): Omit<PushAlert, "v"> {
  return {
    id: `${ticketKey}:${runId}`,
    ...shortWords(alertWords({ kind: "questions", ticketKey, line: questions[0] ?? null, ticketTitle: null })),
    path: `/features/${encodeURIComponent(ticketKey)}`,
  };
}

/**
 * The alert a person asks for, to see that alerts reach the computer. Each has an id of its
 * own, so that a second test shows again and does not quietly take the first one's place.
 */
export const testAlert = (nowMs: number): Omit<PushAlert, "v"> => ({
  id: `autopilot:test:${Math.floor(nowMs)}`,
  title: "Autopilot test alert",
  body: "Alerts reach this computer. When Claude asks, one like this comes, with Autopilot open or not.",
  path: "/",
});

/** The alert a browser gets when alerts are turned on in it: so the person sees one at once. */
export const ALERTS_ON: Omit<PushAlert, "v"> = {
  id: "autopilot:alerts-on",
  title: "Autopilot alerts are on",
  body: "When Claude asks, an alert like this one comes to this computer, with Autopilot open or not.",
  path: "/",
};
