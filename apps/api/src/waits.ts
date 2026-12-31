import { isRecord, MAX_WAITS, type WaitFrom } from "@autopilot/core";
import type { BlockingIssue, LinearIssue } from "@autopilot/connectors/linear";
import { safeReason } from "./errors";
import type { Deps } from "./ports";
import type { TaggedObjects } from "./web/ops/port";
import { batchesOf, type Batch } from "./batch-record";

/**
 * What a ticket starts after, as people set it inside Autopilot: its waits, and the blocks in
 * Linear it is not to wait for (set aside).
 *
 * A person gives a ticket the tickets it starts after on the Send sheet (Start after), and later,
 * while it waits to start, on its page and in the Queue: add one, remove one. A block set in
 * Linear may be set aside the same way ("Don't wait for it"), and taken back. Nothing is written
 * to Linear: Linear's relations are read as they always were, and Linear still shows a block set
 * aside here.
 *
 * What a ticket waits for is then one list (oneList): Linear's blocks, less those set aside, and
 * Autopilot's own waits, each ticket once. held.ts holds and lets go by that one list, with the
 * same rule for finished (fateOf: merged), the same record, the same turns and the same Start
 * anyway: a wait set here holds a start exactly as a block in Linear does.
 *
 * A wait may also be set by Autopilot itself, when it worked out the order of tickets sent
 * together ("Let Autopilot decide", batches.ts): it says why, in a few words, and is held, shown,
 * removed and let go exactly as one a person set. The batches are kept in the same record, so that
 * the waits an order finds and the batch marked as ordered are one write.
 *
 * The record is one object in the bucket, config/waits.json, beside the held tickets' record and
 * changed only by conditional writes, as that one is. Each wait and each set-aside says who and
 * when. Nothing kept, or a record that cannot be read as one, is no waits; an entry that cannot
 * be read is left out. A ticket's entry goes once it is no longer held and nothing was changed
 * on it for a fortnight, so the record does not grow without end.
 */

export const WAITS_KEY = "config/waits.json";

/** How long a ticket's waits are kept after its last change, once it no longer waits to start. */
export const WAITS_KEPT_MS = 14 * 24 * 3_600_000;

/** How many times a change of the record is tried, when another copy wrote in between. */
const TRIES = 4;

/**
 * One ticket a ticket starts after, set in Autopilot: which, and who set it when (ISO 8601). One
 * Autopilot set when it worked out a batch's order says why (`why`, one line) and which batch;
 * `by` is then who sent the batch.
 */
export interface KeptWait {
  id: string;
  key: string;
  title: string;
  url: string;
  by: string;
  at: string;
  why?: string;
  batch?: string;
}

/** A block in Linear the ticket is not to wait for, as a person said in Autopilot. */
export type SetAside = KeptWait;

export interface TicketWaits {
  issueId: string;
  key: string;
  waits: KeptWait[];
  asides: SetAside[];
}

export interface WaitsList {
  v: 1;
  tickets: TicketWaits[];
  /** Tickets sent together whose order Autopilot works out (batch-record.ts). */
  batches: Batch[];
}

const str = (value: unknown): value is string => typeof value === "string" && value !== "";

function waitOf(value: unknown): KeptWait | null {
  if (!isRecord(value)) return null;
  const { id, key, title, url, by, at, why, batch } = value;
  if (!str(id) || !str(key) || typeof title !== "string" || typeof url !== "string" || !str(by) || !str(at)) return null;
  return { id, key, title, url, by, at, ...(str(why) ? { why } : {}), ...(str(batch) ? { batch } : {}) };
}

function ticketOf(value: unknown): TicketWaits | null {
  if (!isRecord(value) || !str(value.issueId) || !str(value.key)) return null;
  const list = (items: unknown) => (Array.isArray(items) ? items.map(waitOf).filter((wait) => wait !== null) : []);
  return { issueId: value.issueId, key: value.key, waits: list(value.waits), asides: list(value.asides) };
}

/** The record as it is in the bucket. An entry that cannot be read is left out. */
export function waitsListOf(value: unknown): WaitsList {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.tickets)) return { v: 1, tickets: [], batches: [] };
  return { v: 1, tickets: value.tickets.map(ticketOf).filter((ticket) => ticket !== null), batches: batchesOf(value.batches) };
}

export const waitsWrites = (deps: Deps): TaggedObjects | null => deps.ui?.ops?.writes ?? null;

async function readTagged(writes: TaggedObjects): Promise<{ list: WaitsList; etag: string | null }> {
  const got = await writes.getJsonTagged(WAITS_KEY);
  return got ? { list: waitsListOf(got.value), etag: got.etag } : { list: { v: 1, tickets: [], batches: [] }, etag: null };
}

/**
 * Every ticket's waits as the bucket has them. None without the bucket. Throws when the bucket
 * does not answer: a caller that holds or lets go must not take that for "no waits".
 */
export async function readWaits(deps: Deps): Promise<TicketWaits[]> {
  const writes = waitsWrites(deps);
  if (!writes) return [];
  return (await readTagged(writes)).list.tickets;
}

/**
 * The whole record: every ticket's waits, and the batches. None without the bucket. Throws when
 * the bucket does not answer: a caller that holds or lets go must not take that for "no batch".
 */
export async function readWaitsRecord(deps: Deps): Promise<WaitsList> {
  const writes = waitsWrites(deps);
  if (!writes) return { v: 1, tickets: [], batches: [] };
  return (await readTagged(writes)).list;
}

/** The same, for a screen: an empty record when the bucket does not answer, and the screen goes without it. */
export async function readWaitsRecordOrNone(deps: Deps): Promise<WaitsList> {
  try {
    return await readWaitsRecord(deps);
  } catch (error) {
    deps.recent.note("waits", `the record could not be read: ${safeReason(error)}`);
    return { v: 1, tickets: [], batches: [] };
  }
}

/** The same, for a screen that shows batches: the batches are null (not known) when the bucket does not answer. */
export async function readWaitsRecordOrUnknown(deps: Deps): Promise<{ tickets: TicketWaits[]; batches: Batch[] | null }> {
  try {
    return await readWaitsRecord(deps);
  } catch (error) {
    deps.recent.note("waits", `the record could not be read: ${safeReason(error)}`);
    return { tickets: [], batches: null };
  }
}

/** The same, for a screen: none when the bucket does not answer, and the screen goes without them. */
export async function readWaitsOrNone(deps: Deps): Promise<TicketWaits[]> {
  try {
    return await readWaits(deps);
  } catch (error) {
    deps.recent.note("waits", `the record could not be read: ${safeReason(error)}`);
    return [];
  }
}

/**
 * Changes the record: `change` is given it as it is now and answers it as it should be, or null
 * to leave it. Another copy that wrote in between makes it read and change again. The record as
 * written, or null when it was left or another copy kept writing.
 */
export async function changeWaits(writes: TaggedObjects, change: (list: WaitsList) => WaitsList | null): Promise<WaitsList | null> {
  for (let i = 0; i < TRIES; i++) {
    const { list, etag } = await readTagged(writes);
    const next = change(structuredClone(list));
    if (next === null) return null;
    const written = await writes.putJsonIf(WAITS_KEY, next, etag === null ? { ifNoneMatch: "*" } : { ifMatch: etag });
    if (written !== null) return next;
  }
  return null;
}

/**
 * changeWaits, for a change whose check reads the record: `check` is given every ticket's waits as
 * read, and answers null to go on or why not (nothing is written). The change is written only on
 * that very version: another copy that wrote in between makes it read, check and change again. So
 * two waits added at once that close a circle between them are never both kept.
 */
export async function changeWaitsChecked<R>(
  writes: TaggedObjects,
  check: (tickets: readonly TicketWaits[]) => Promise<R | null>,
  change: (list: WaitsList) => WaitsList | null,
): Promise<{ refused: R } | { written: WaitsList | null }> {
  for (let i = 0; i < TRIES; i++) {
    const { list, etag } = await readTagged(writes);
    const refused = await check(structuredClone(list.tickets));
    if (refused !== null) return { refused };
    const next = change(structuredClone(list));
    if (next === null) return { written: null };
    const written = await writes.putJsonIf(WAITS_KEY, next, etag === null ? { ifNoneMatch: "*" } : { ifMatch: etag });
    if (written !== null) return { written: next };
  }
  return { written: null };
}

/**
 * The record with the entries that are done with left out: no waits, or none changed for a
 * fortnight on a ticket no longer held. `held`: every ticket held now, by id, as the held record
 * says; null when that is not known, and then none goes by age.
 */
export function pruned(list: WaitsList, held: ReadonlySet<string> | null, now: number): WaitsList {
  const newest = (ticket: TicketWaits) => Math.max(0, ...[...ticket.waits, ...ticket.asides].map((wait) => Date.parse(wait.at) || 0));
  return {
    v: 1,
    tickets: list.tickets.filter(
      (ticket) =>
        (ticket.waits.length > 0 || ticket.asides.length > 0) && (held === null || held.has(ticket.issueId) || now - newest(ticket) < WAITS_KEPT_MS),
    ),
    batches: list.batches,
  };
}

/** Where a wait kept here was set: by Autopilot, when it worked out an order (with why), or by a person. */
export const fromOfKept = (wait: KeptWait): WaitFrom =>
  wait.why !== undefined ? { where: "ordered", why: wait.why, at: wait.at } : { where: "autopilot", by: wait.by, at: wait.at };

/** One ticket's entry, made when it has none. */
export function entryIn(list: WaitsList, issue: { id: string; key: string }): TicketWaits {
  let entry = list.tickets.find((ticket) => ticket.issueId === issue.id);
  if (!entry) {
    entry = { issueId: issue.id, key: issue.key, waits: [], asides: [] };
    list.tickets.push(entry);
  }
  entry.key = issue.key;
  return entry;
}

/** One ticket a ticket waits for, in the one list: Linear's ticket when it came from there. */
export interface Waited {
  id: string;
  key: string;
  title: string;
  url: string;
  from: WaitFrom;
  /** Linear's own word on it, when it is one of Linear's blocks: its state comes with it. */
  linear: BlockingIssue | null;
}

/**
 * The one list of what a ticket waits for: Linear's blocks, less those set aside here, and
 * Autopilot's own waits, each ticket once. A ticket that is both is Autopilot's (it is taken off
 * here), with Linear's word on its state. Never the ticket itself.
 */
export function oneList(issueId: string, linear: readonly BlockingIssue[], kept: TicketWaits | undefined): Waited[] {
  const own = new Map((kept?.waits ?? []).map((wait) => [wait.id, wait]));
  const aside = new Set((kept?.asides ?? []).map((wait) => wait.id));
  const list: Waited[] = [];
  const seen = new Set<string>([issueId]);
  for (const blocker of linear) {
    if (seen.has(blocker.id)) continue;
    const mine = own.get(blocker.id);
    if (!mine && aside.has(blocker.id)) continue;
    seen.add(blocker.id);
    list.push({
      id: blocker.id,
      key: blocker.identifier,
      title: blocker.title,
      url: blocker.url,
      from: mine ? fromOfKept(mine) : { where: "linear" },
      linear: blocker,
    });
  }
  for (const wait of own.values()) {
    if (seen.has(wait.id)) continue;
    seen.add(wait.id);
    list.push({ id: wait.id, key: wait.key, title: wait.title, url: wait.url, from: fromOfKept(wait), linear: null });
  }
  return list;
}

/** A ticket as Linear gives it, as one of the tickets a ticket waits for. */
export const asBlocking = (issue: LinearIssue): BlockingIssue => ({
  id: issue.id,
  identifier: issue.identifier,
  title: issue.title,
  url: issue.url,
  teamKey: issue.teamKey,
  stateType: issue.stateType ?? "",
});

/** How many tickets a look for a circle reads in Linear, at most: past it, no circle is assumed. */
export const CIRCLE_LOOKS = 25;

const OVER = ["completed", "canceled", "duplicate"];

/**
 * Whether `key` waiting for `on` would close a circle: `on` waits, through Linear's blocks and
 * Autopilot's waits, for `key`. The circle in order from `key` and back to it, or null. Linear's
 * blocks by tickets that are over hold nothing, and are not followed. At most CIRCLE_LOOKS
 * tickets are read in Linear. `blocks`: what Linear said of each ticket already, by id, for several
 * looks in a row; a ticket read here is added to it.
 */
export async function circleThrough(
  deps: Deps,
  ticket: { id: string; key: string },
  on: { id: string; key: string },
  kept: readonly TicketWaits[],
  blocks: Map<string, BlockingIssue[]> = new Map(),
): Promise<string[] | null> {
  if (on.id === ticket.id) return [ticket.key, ticket.key];
  const linear = await deps.linear();
  const blockedBy = async (id: string): Promise<BlockingIssue[]> => {
    const known = blocks.get(id);
    if (known) return known;
    const read = await linear.blockedBy(id);
    blocks.set(id, read);
    return read;
  };
  const keptOf = new Map(kept.map((entry) => [entry.issueId, entry]));
  const visited = new Set<string>([on.id]);
  // Breadth first, each with its path from `on`.
  let row: { id: string; path: string[] }[] = [{ id: on.id, path: [on.key] }];
  let looks = 0;
  while (row.length > 0) {
    const next: typeof row = [];
    for (const at of row) {
      if (looks >= CIRCLE_LOOKS) return null;
      looks++;
      const blockers = (await blockedBy(at.id)).filter((blocker) => !OVER.includes(blocker.stateType));
      for (const waited of oneList(at.id, blockers, keptOf.get(at.id))) {
        if (waited.id === ticket.id) return [ticket.key, ...at.path, ticket.key];
        if (visited.has(waited.id)) continue;
        visited.add(waited.id);
        next.push({ id: waited.id, path: [...at.path, waited.key] });
      }
    }
    row = next;
  }
  return null;
}

/** "ENG-942 → ENG-944 → ENG-942": a circle, as the refusal names it. */
export const circleWords = (circle: readonly string[]): string => circle.join(" → ");

/** What a Send's body names for its ticket to start after: the team's tickets, each once. Null when it is not that. */
export function afterIn(body: unknown, isKey: (key: unknown) => key is string): string[] | null {
  const after = isRecord(body) ? body.after : undefined;
  if (after === undefined) return [];
  if (!Array.isArray(after) || after.length > MAX_WAITS || !after.every(isKey)) return null;
  return [...new Set(after)];
}
