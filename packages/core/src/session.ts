import { hmacSha256, isRecord, safeEqual } from "./hmac";
import { assertRunTokenKey } from "./run-token";

/**
 * Signed values for the web app's sign-in. The control function still keeps no database,
 * so a person's session is a token it has signed, like a worker's run token.
 *
 * The control function has one signing key. Each purpose here signs with a key of its own
 * made from that one, so a value signed for one purpose is never accepted for another, and
 * neither is accepted as a run token: a worker cannot pose as a person, nor a person as a
 * worker.
 */
function purposeKey(key: string, purpose: string): Buffer {
  assertRunTokenKey(key);
  return hmacSha256(key, `autopilot/${purpose}/v1`);
}

export function seal(purpose: string, value: Record<string, unknown>, key: string): string {
  const payload = Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const signature = hmacSha256(purposeKey(key, purpose), payload).toString("base64url");
  return `${payload}.${signature}`;
}

/** The value of a sealed token that is intact, otherwise null. Expiry is the caller's check. */
export function unseal(
  purpose: string,
  token: unknown,
  key: string,
): Record<string, unknown> | null {
  if (typeof token !== "string" || token.length > 4096) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts as [string, string];
  if (!payload || !signature) return null;
  // Compared as text: decoding would overlook stray characters, and a token must have
  // exactly one spelling.
  const expected = hmacSha256(purposeKey(key, purpose), payload).toString("base64url");
  if (!safeEqual(Buffer.from(expected), Buffer.from(signature))) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** A person, as GitHub named them at sign-in. */
export interface Identity {
  /** GitHub's number for the account. It stays the same when the account is renamed. */
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

/** Who a session belongs to. */
export interface SessionClaims extends Identity {
  v: 1;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

/** A working day. After that, signing in again is one click. */
export const SESSION_SECONDS = 12 * 60 * 60;

const SESSION = "web-session";
/** GitHub's own rule for an account name. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

export function signSession(claims: SessionClaims, key: string): string {
  return seal(SESSION, { ...claims }, key);
}

function readIdentity(value: Record<string, unknown>): Identity | null {
  const { id, login, name, avatarUrl } = value;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof login !== "string" || !GITHUB_LOGIN.test(login)) return null;
  if (name !== null && (typeof name !== "string" || name.length > 300)) return null;
  if (avatarUrl !== null && (typeof avatarUrl !== "string" || !isHttps(avatarUrl))) return null;
  return { id, login, name, avatarUrl };
}

const live = (exp: unknown, nowSeconds: number): exp is number =>
  typeof exp === "number" && Number.isFinite(exp) && exp > nowSeconds;

/** The claims of a session token that is intact and not expired, otherwise null. */
export function verifySession(token: unknown, key: string, nowSeconds: number): SessionClaims | null {
  const value = unseal(SESSION, token, key);
  if (!value || value.v !== 1) return null;
  const who = readIdentity(value);
  if (!who || !live(value.exp, nowSeconds)) return null;
  return { v: 1, ...who, exp: value.exp };
}

/**
 * The web app makes a random secret before it sends the browser to sign in, and shows the
 * function only its SHA-256, in this shape: 43 characters of base64url.
 */
export const APP_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/**
 * What the browser carries between "start" and "callback" of a sign-in: the state GitHub
 * must send back, the verifier that proves to GitHub that the same browser finishes what it
 * began, and the web app's own challenge.
 */
export interface SignInAttempt {
  state: string;
  verifier: string;
  /** The web app's challenge: see APP_CHALLENGE. */
  challenge: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

const ATTEMPT = "web-sign-in";

export function signAttempt(attempt: SignInAttempt, key: string): string {
  return seal(ATTEMPT, { ...attempt }, key);
}

export function verifyAttempt(token: unknown, key: string, nowSeconds: number): SignInAttempt | null {
  const value = unseal(ATTEMPT, token, key);
  if (!value) return null;
  const { state, verifier, challenge, exp } = value;
  if (typeof state !== "string" || state.length < 20) return null;
  if (typeof verifier !== "string" || verifier.length < 43) return null;
  if (typeof challenge !== "string" || !APP_CHALLENGE.test(challenge)) return null;
  if (!live(exp, nowSeconds)) return null;
  return { state, verifier, challenge, exp };
}

/**
 * What the browser is sent back to the web app with. It travels in an address, and an
 * address can end up in a browser's history, so it is not a session: it only says who signed
 * in, and it can be traded for a session only together with the secret behind `challenge`,
 * which was in no address: only the browser that began the sign-in has it. It is good for
 * two minutes.
 */
export interface HandoffClaims extends Identity {
  v: 1;
  /** The web app's challenge: see APP_CHALLENGE. */
  challenge: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
  /**
   * What GitHub said of the person's emails at step two, to match their Linear account at step
   * three: each email as its keyed hash (emailHash), never the email, so no email goes into an
   * address. Left out by a sign-in from before matching.
   */
  emails?: HandoffEmails;
}

/** A person's emails as GitHub gave them at sign-in, each as its keyed hash. */
export interface HandoffEmails {
  /** Their verified emails. Empty when GitHub did not let Autopilot read them. */
  verified: string[];
  /** The email on their public profile. */
  public: string[];
  /** GitHub let Autopilot read the verified emails (the App's Email addresses permission). */
  read: boolean;
}

export const HANDOFF_SECONDS = 2 * 60;

/** The most emails of one kind a hand-off carries. */
export const HANDOFF_EMAILS = 10;

/** What emailHash gives: 22 characters of base64url. */
export const EMAIL_HASH = /^[A-Za-z0-9_-]{22}$/;

/**
 * An email as Autopilot keeps and compares it: a keyed hash of it, case and spaces aside, made
 * with a key of its own from the control function's signing key. Two emails are the same when
 * their hashes are; the email cannot be read back from it without the key.
 */
export function emailHash(email: string, key: string): string {
  return hmacSha256(purposeKey(key, "email-match"), email.trim().toLowerCase()).toString("base64url").slice(0, 22);
}

function handoffEmails(value: unknown): HandoffEmails | undefined {
  if (!isRecord(value) || typeof value.read !== "boolean") return undefined;
  const hashes = (list: unknown) =>
    Array.isArray(list) && list.length <= HANDOFF_EMAILS && list.every((one) => typeof one === "string" && EMAIL_HASH.test(one)) ? (list as string[]) : null;
  const verified = hashes(value.verified);
  const shown = hashes(value.public);
  if (verified === null || shown === null) return undefined;
  return { verified: [...verified], public: [...shown], read: value.read };
}

const HANDOFF = "web-handoff";

export function signHandoff(claims: HandoffClaims, key: string): string {
  return seal(HANDOFF, { ...claims }, key);
}

export function verifyHandoff(token: unknown, key: string, nowSeconds: number): HandoffClaims | null {
  const value = unseal(HANDOFF, token, key);
  if (!value || value.v !== 1) return null;
  const who = readIdentity(value);
  const { challenge, exp } = value;
  if (!who || typeof challenge !== "string" || !APP_CHALLENGE.test(challenge)) return null;
  if (!live(exp, nowSeconds)) return null;
  const emails = handoffEmails(value.emails);
  return { v: 1, ...who, challenge, exp, ...(emails === undefined ? {} : { emails }) };
}

function isHttps(url: string): boolean {
  return url.length <= 500 && url.startsWith("https://") && !/[\s"'<>\\]/.test(url);
}
