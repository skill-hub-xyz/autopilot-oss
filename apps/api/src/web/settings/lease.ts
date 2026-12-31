import { randomBytes } from "node:crypto";
import { isRecord } from "@autopilot/core";
import type { SecretVersion } from "@autopilot/connectors/aws-sm";
import type { Deps } from "../../ports";

/**
 * One change to the MCP servers at a time, across every copy of the control function. A save
 * or a removal writes two things, the token secret and config/mcp.json, each read and written
 * whole: two changes at once could lose a token or a server. So each holds a lease while it
 * reads and writes them.
 *
 * The lease is an object in the bucket, config/mcp.lock, saying who holds it and until when.
 * It is only ever written with one of S3's conditions:
 *
 * - taken by creating it (If-None-Match: *), or, when its holder let it go or its time ran
 *   out, by overwriting the version read (If-Match on its ETag);
 * - let go by overwriting it, again with If-Match, never by deleting it: a delete cannot be
 *   made conditional, and could take away a lease another copy has just taken.
 *
 * Of two copies that try at once, S3 lets one write. The other waits, and tries again.
 *
 * The lock also names the token secret's latest version. Secrets Manager's reads are
 * eventually consistent: the next holder could read the secret as it was before the last
 * change, and lose a token or bring back a removed one. So a holder notes each version it
 * writes in the lock at once, and the next holder reads exactly that version.
 *
 * A holder's requests to AWS stop on their own (`signal`) a margin before its lease ends, so
 * that none of its writes lands once another copy may hold the lease.
 */

/** The bucket's conditional writes. ObjectStore in @autopilot/connectors has them. */
export interface ConditionalObjects {
  /** The JSON at a key and its ETag. Null when there is nothing there. */
  getJsonTagged(key: string, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<{ value: unknown; etag: string } | null>;
  /**
   * Writes only when the condition holds, and gives the new ETag. Null when it does not. A
   * write that landed though its answer was lost gives its ETag too, as what the key holds is
   * exactly what it wrote: each lock written here names its holder, so it is no one else's.
   */
  putJsonIf(
    key: string,
    value: unknown,
    condition: { ifNoneMatch: "*" } | { ifMatch: string },
    /** `maxBytes`: how much of what is there a write turned down reads back (default the store's 1 MB). */
    options?: { signal?: AbortSignal; maxBytes?: number },
  ): Promise<string | null>;
}

export const LOCK_KEY = "config/mcp.lock";
/** How long a lease lasts. A save takes a second or two. */
export const LEASE_MS = 30_000;
/**
 * A holder writes nothing more once less than this is left, and its requests stop then: the
 * clocks of two copies may differ, and a request may take a while to land.
 */
export const MARGIN_MS = 10_000;
/** How long a copy waits before it tries again, and how many times it tries. About 6 seconds in all. */
const WAIT_MS = 250;
const TRIES = 25;
/**
 * How long noting a version or letting go may take. Neither stops with the lease's signal:
 * each writes only over this holder's own version of the lock, so it changes nothing once
 * another copy took the lease, and a version left unnoted would be lost to the next holder.
 */
const LOCK_WRITE_MS = 5_000;

export interface Lease {
  readonly owner: string;
  /** The version of the lock this copy wrote last: each write after must find it unchanged. */
  etag: string;
  /** When it ends (epoch milliseconds). */
  readonly until: number;
  /** The token secret's latest version, as the lock names it. Null when it names none. */
  secret: SecretVersion | null;
}

/** A lease whose time ran too short to write anything more under it, or that another copy took. */
export class LeaseLost extends Error {
  constructor() {
    super("the lease on the MCP servers ran out");
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The lock as it is written. Nobody holds it when `owner` is null. */
function lockOf(owner: string | null, until: number | null, secret: SecretVersion | null, now: number) {
  return {
    v: 1,
    owner,
    until: until === null ? null : iso(until),
    secret,
    ...(owner === null ? { letGoAt: iso(now) } : {}),
  };
}

/** Whether a lock says nobody holds it: let go, run out, or not a lock at all. */
function free(value: unknown, now: number): boolean {
  if (!isRecord(value) || typeof value.owner !== "string" || typeof value.until !== "string") return true;
  const until = Date.parse(value.until);
  return Number.isNaN(until) || until <= now;
}

/**
 * The token secret's version a lock names. A lock written before versions carried AWS's date
 * names the version by its id alone (beside an `at` by the control function's clock, which is
 * never set against AWS's): it is still read by that id.
 */
function secretOf(value: unknown): SecretVersion | null {
  if (!isRecord(value) || !isRecord(value.secret)) return null;
  const { id, after } = value.secret;
  if (typeof id !== "string" || id === "") return null;
  if (after === undefined) return { id };
  if (after === null) return { id, after };
  return typeof after === "string" && !Number.isNaN(Date.parse(after)) ? { id, after } : null;
}

/** Takes the lease, waiting while another copy holds it. Null when it is still held after the wait. */
export async function takeLease(
  deps: Pick<Deps, "now" | "sleep">,
  objects: ConditionalObjects,
): Promise<Lease | null> {
  const owner = randomBytes(8).toString("hex");
  for (let attempt = 0; attempt < TRIES; attempt++) {
    if (attempt > 0) await deps.sleep(WAIT_MS);
    const now = deps.now();
    const until = now + LEASE_MS;
    const current = await objects.getJsonTagged(LOCK_KEY);
    if (current === null) {
      const created = await objects.putJsonIf(LOCK_KEY, lockOf(owner, until, null, now), { ifNoneMatch: "*" });
      if (created !== null) return { owner, etag: created, until, secret: null };
      continue;
    }
    if (!free(current.value, now)) continue;
    // The version the last holder noted goes on with the lease, also when its holder stopped.
    const secret = secretOf(current.value);
    const taken = await objects.putJsonIf(LOCK_KEY, lockOf(owner, until, secret, now), { ifMatch: current.etag });
    if (taken !== null) return { owner, etag: taken, until, secret };
  }
  return null;
}

/** Throws LeaseLost when too little of the lease is left to write under it: the margin itself is too little. */
export function checkLease(deps: Pick<Deps, "now">, lease: Lease): void {
  if (deps.now() >= lease.until - MARGIN_MS) throw new LeaseLost();
}

/**
 * A signal that stops a holder's requests a margin before its lease ends. With no time left it
 * is stopped already: a timer of 0 would let a request start first.
 */
export function leaseSignal(deps: Pick<Deps, "now">, lease: Lease): AbortSignal {
  const left = lease.until - MARGIN_MS - deps.now();
  return left > 0 ? AbortSignal.timeout(left) : AbortSignal.abort(new LeaseLost());
}

/**
 * Notes in the lock the token secret's version just written, before anything else is written:
 * a holder that stops after this still hands it on. Throws LeaseLost when another copy took the
 * lease meanwhile.
 */
export async function noteSecret(
  deps: Pick<Deps, "now">,
  objects: ConditionalObjects,
  lease: Lease,
  secret: SecretVersion,
): Promise<void> {
  const lock = lockOf(lease.owner, lease.until, secret, deps.now());
  const etag = await objects.putJsonIf(LOCK_KEY, lock, { ifMatch: lease.etag }, { signal: AbortSignal.timeout(LOCK_WRITE_MS) });
  if (etag === null) throw new LeaseLost();
  lease.etag = etag;
  lease.secret = secret;
}

/**
 * Lets the lease go, naming the token secret's latest version for the next holder. If another
 * copy took the lease over meanwhile, its lease is left alone. A lease that cannot be let go
 * runs out on its own.
 */
export async function releaseLease(deps: Pick<Deps, "now">, objects: ConditionalObjects, lease: Lease): Promise<void> {
  const lock = lockOf(null, null, lease.secret, deps.now());
  await objects
    .putJsonIf(LOCK_KEY, lock, { ifMatch: lease.etag }, { signal: AbortSignal.timeout(LOCK_WRITE_MS) })
    .catch(() => null);
}
