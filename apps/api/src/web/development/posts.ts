import { randomBytes } from "node:crypto";
import { REQUESTED_PARTS_MAX, isRecord } from "@autopilot/core";
import type { Deps } from "../../ports";
import type { ConditionalObjects } from "../settings/lease";

/**
 * What makes a post from Feature detail (an answer, or a request for changes) safe to send again,
 * and safe to send twice at once. Two kinds of object in the bucket's config/ folder,
 * each written only with one of S3's conditions:
 *
 * - `config/posts/<ticket key>.lock`: a lease, so that one post to a ticket runs at a time across
 *   every copy of the function. It says who holds it and until when. It is taken by creating it
 *   (If-None-Match: *) or, once let go or run out, by overwriting the version read (If-Match), and
 *   let go by overwriting it again (If-Match), never by deleting it.
 * - `config/posts/<issue id>/<kind>-<post key>.json`: the post's record, each step written as it
 *   is done, over the version read. A post sent again does only what is left.
 *
 * Once the label is off, and before it goes back on, the record notes Autopilot's newest note on
 * the ticket. A run that started or ended since proves the label went back on, even when the
 * send that moved it stopped before it could say so.
 */

/** How long a lease lasts. A post takes a few seconds. */
export const POST_LEASE_MS = 30_000;
/**
 * Nothing more is written once less than this is left. Each request to Linear gives up after 10
 * seconds, so one started with this much left ends before the lease does.
 */
export const POST_MARGIN_MS = 12_000;
/** How long a send waits before it tries again for the lease, and how often. About 6 seconds in all. */
const WAIT_MS = 250;
const TRIES = 25;

/** Autopilot answers the label within seconds: a run starts, or a note says why not. */
export const STARTUP_MS = 2 * 60_000;

/** The lease ran too short to write more under it, or the record changed under this send. */
export class PostLeaseLost extends Error {
  constructor() {
    super("the lease on the ticket's posts ran out");
  }
}

export interface PostLease {
  readonly key: string;
  readonly owner: string;
  readonly etag: string;
  /** When it ends (epoch milliseconds). */
  readonly until: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const isIso = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** Whether a lock is held: by someone, until a time still to come. */
function held(value: unknown, now: number): boolean {
  if (!isRecord(value) || typeof value.owner !== "string" || typeof value.until !== "string") return false;
  const until = Date.parse(value.until);
  return !Number.isNaN(until) && until > now;
}

/** Where the lease on a ticket's posts is kept. */
export const postLockKey = (ticketKey: string) => `config/posts/${ticketKey}.lock`;

/**
 * The lease on a ticket's posts as it is now: its version, whether a send holds it, and whether
 * what holds it is Autopilot's own merge of the ticket (auto-merge.ts). A merge reads it before the
 * merge gate and again just before its merge call: a different version means a post was sent
 * meanwhile. Null when no post was ever sent to the ticket.
 */
export async function readPostLock(
  deps: Pick<Deps, "now">,
  writes: ConditionalObjects,
  ticketKey: string,
): Promise<{ etag: string; held: boolean; merging: boolean } | null> {
  const found = await writes.getJsonTagged(postLockKey(ticketKey));
  if (found === null) return null;
  const on = held(found.value, deps.now());
  return { etag: found.etag, held: on, merging: on && isRecord(found.value) && found.value.for === "merge" };
}

/**
 * Takes the lease on a ticket's posts, waiting while another send holds it. Null when it is still
 * held. Autopilot's own merge of a ticket (auto-merge.ts) takes it too, once and without waiting,
 * for longer than a post, marked as a merge: while it holds it no post goes to the ticket and no
 * press of Merge goes through, and it holds no lease a press or a post holds.
 */
export async function takePostLease(
  deps: Pick<Deps, "now" | "sleep">,
  writes: ConditionalObjects,
  ticketKey: string,
  how: { tries?: number; ms?: number; merge?: true } = {},
): Promise<PostLease | null> {
  const key = postLockKey(ticketKey);
  const owner = randomBytes(8).toString("hex");
  for (let attempt = 0; attempt < (how.tries ?? TRIES); attempt++) {
    if (attempt > 0) await deps.sleep(WAIT_MS);
    const now = deps.now();
    const until = now + (how.ms ?? POST_LEASE_MS);
    const lock = { v: 1, owner, until: iso(until), ...(how.merge ? { for: "merge" } : {}) };
    const current = await writes.getJsonTagged(key);
    if (current !== null && held(current.value, now)) continue;
    const etag = await writes.putJsonIf(key, lock, current === null ? { ifNoneMatch: "*" } : { ifMatch: current.etag });
    if (etag !== null) return { key, owner, etag, until };
  }
  return null;
}

/** Throws PostLeaseLost when too little of the lease is left to write anything more under it. */
export function checkPostLease(deps: Pick<Deps, "now">, lease: PostLease): void {
  if (deps.now() > lease.until - POST_MARGIN_MS) throw new PostLeaseLost();
}

/**
 * Before a write to Linear: enough of the lease is left (see checkPostLease), and this send
 * still holds it. Another send that took it over, by a clock of its own, has written it since.
 */
export async function holdPostLease(deps: Pick<Deps, "now">, writes: ConditionalObjects, lease: PostLease): Promise<void> {
  checkPostLease(deps, lease);
  const found = await writes.getJsonTagged(lease.key);
  if (found?.etag !== lease.etag) throw new PostLeaseLost();
  checkPostLease(deps, lease);
}

/** Lets the lease go. One another send took over meanwhile is left alone; one not let go runs out. */
export async function releasePostLease(
  deps: Pick<Deps, "now">,
  writes: ConditionalObjects,
  lease: PostLease,
): Promise<void> {
  await writes
    .putJsonIf(lease.key, { v: 1, owner: null, until: null, letGoAt: iso(deps.now()) }, { ifMatch: lease.etag })
    .catch(() => null);
}

/** Each step a post took, by this function's clock. */
export interface PostRecord {
  v: 1;
  /** Written before anything is written to Linear. */
  started: string;
  /** The ticket, Done, moved back to work. */
  reopened?: string;
  /** The answer written into the description. */
  described?: string;
  commented?: string;
  /**
   * A request for changes that sends findings back: the comments it is posted as, written here
   * before the first is posted, so a send again posts the very same ones. Left out otherwise.
   */
  texts?: string[];
  /** How many of `texts` are posted, in order. */
  posted?: number;
  /**
   * How many ticked findings did not fit in `texts` and were not sent, kept with them: every
   * answer to the press says so, a send again's too. Left out when all fit, and by a record
   * written before it was kept.
   */
  left?: number;
  /**
   * Once the label was off, before it went back on: when, and Autopilot's newest note on the
   * ticket then. Set only after the label came off, so with it, a label that is on was put back.
   */
  cycling?: { at: string; lastNote: string | null };
  /** The label back on. */
  cycled?: string;
}

export interface KeptPost {
  readonly key: string;
  /** Null before the post's first step. */
  record: PostRecord | null;
  etag: string | null;
}

/** A record as it was written. One that cannot be read throws: what it holds is not known. */
function recordOf(value: unknown): PostRecord {
  if (!isRecord(value) || value.v !== 1 || !isIso(value.started)) throw new Error("a post's record cannot be read");
  const record: PostRecord = { v: 1, started: value.started };
  for (const step of ["reopened", "described", "commented", "cycled"] as const) {
    if (isIso(value[step])) record[step] = value[step];
  }
  if (Array.isArray(value.texts) && value.texts.length > 0 && value.texts.length <= REQUESTED_PARTS_MAX && value.texts.every((text) => typeof text === "string")) {
    record.texts = value.texts as string[];
  }
  if (typeof value.posted === "number" && Number.isInteger(value.posted) && value.posted >= 0) record.posted = value.posted;
  if (record.texts && typeof value.left === "number" && Number.isInteger(value.left) && value.left > 0) record.left = value.left;
  const cycling = value.cycling;
  if (isRecord(cycling) && isIso(cycling.at) && (cycling.lastNote === null || typeof cycling.lastNote === "string")) {
    record.cycling = { at: cycling.at, lastNote: cycling.lastNote };
  }
  return record;
}

/** A post's record, and the version read, for the writes that follow. */
export async function readPostRecord(
  writes: ConditionalObjects,
  issueId: string,
  kind: "answer" | "changes" | "retry" | "start_over",
  postKey: string,
): Promise<KeptPost> {
  const key = `config/posts/${issueId}/${kind}-${postKey}.json`;
  const found = await writes.getJsonTagged(key);
  return found === null ? { key, record: null, etag: null } : { key, record: recordOf(found.value), etag: found.etag };
}

/**
 * Writes the post's record, over the version read. Throws PostLeaseLost when the lease runs short,
 * or when another send wrote it meanwhile: then this one stops, and nothing more is written.
 */
export async function writePostRecord(
  deps: Pick<Deps, "now">,
  writes: ConditionalObjects,
  lease: PostLease,
  kept: KeptPost,
  record: PostRecord,
): Promise<void> {
  checkPostLease(deps, lease);
  const etag = await writes.putJsonIf(kept.key, record, kept.etag === null ? { ifNoneMatch: "*" } : { ifMatch: kept.etag });
  if (etag === null) throw new PostLeaseLost();
  kept.record = record;
  kept.etag = etag;
}
