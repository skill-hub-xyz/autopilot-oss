import { randomUUID } from "node:crypto";
import { STATUS_ORDER, TRIGGER_LABEL, isRecord, type HeldBlocker, type HeldWord, type HomeScreen, type TicketRow, type WaitFrom } from "@autopilot/core";
import type { BlockingIssue, LinearIssue } from "@autopilot/connectors/linear";
import { firstOpenPart, readChain } from "./chain";
import { safeReason } from "./errors";
import { askGitHub, pullKey, questionsIn, readPullLink, type PullAsk } from "./home";
import { json, type HttpResponse } from "./http";
import { NOTE_MARKER, WEB_POST_HEAD, readNotes, startedOverBy } from "./messages";
import type { Deps, NextJob, StartJob } from "./ports";
import { moveStamp } from "./stamp";
import { readPause } from "./store";
import type { TaggedObjects } from "./web/ops/port";
import { runLimit } from "./web/settings/runs-at-once";
import { readyForToken } from "./web/team/claude-token";
import { asBlocking, oneList, readWaits, readWaitsRecord, type TicketWaits, type Waited } from "./waits";
import { orderSettled, type Batch } from "./batch-record";

/**
 * Tickets Autopilot holds because they wait for other tickets: Linear has them as blocked by
 * them, or a person set in Autopilot that they start after them (waits.ts).
 *
 * A ticket that needs another ticket's change (its tables, its endpoint) cannot be done before
 * that change is in. Linear says so with a "blocked by" relation; a person may say so inside
 * Autopilot too, and may tell it not to wait for one of Linear's blocks. What a ticket waits for
 * is one list: Linear's blocks, less those set aside, and Autopilot's own waits, each ticket once
 * (waits.ts, oneList). Before any run starts on a ticket, by its label, Send, Create and start,
 * Try again or the next part of a plan, that list is read (holdIfBlocked). While one of them is not finished, no run starts: the
 * ticket is held, which the ticket says once, and Home, the ticket's page and Development show.
 *
 * Finished means its change is in:
 *
 * - A blocker Linear has as cancelled, or as a duplicate, no longer blocks.
 * - A blocker Autopilot worked on (its notes name pull requests, or a run, or a plan) is finished
 *   once no run of it goes, no part of its plan is left, none of its pull requests is open, and
 *   the newest one in each repository was merged. When one was closed without merging, Linear's
 *   Done finishes it instead: a person did the work another way.
 * - Any other blocker is finished once Linear has it as done.
 *
 * Once a minute the tick looks at each held ticket again (letGoHeld). Nothing blocks it any more
 * (its blockers merged, were cancelled, or a person took the block off in Linear, removed the
 * wait in Autopilot or set the block aside there): it starts by itself, once, and says why on the
 * ticket ("Started by itself: ENG-633 merged."). While
 * Autopilot is paused, or every agent slot is in use, it waits its turn and starts when it can.
 * A block added in Linear while it is held holds it on that one too.
 *
 * Tickets that block one another in a circle never start by themselves: each shows the circle,
 * and a person starts one of them anyway (startAnyway). A person may do that for any held ticket.
 *
 * A run already going is never stopped by a block, and neither is one that goes on: a run AWS
 * lost that starts again (restart.ts), or a session that picks up with a person's answers.
 *
 * A ticket sent with others to "Let Autopilot decide" (batches.ts) is held the same way while
 * their order is worked out: its entry names the batch (`batch`), it is held before its label goes
 * on, and nothing lets it go until the order is known (or a person starts it anyway, or starts the
 * tickets together). Then it is looked at as any held ticket is: what it waits for, Autopilot's
 * new waits among them, holds it, or it starts in its turn. Nothing is said on the ticket while
 * the order is worked out.
 *
 * The record is one object in the bucket, config/held.json, changed only by conditional writes:
 * whoever lets a ticket go writes that first, and only the copy of the function whose write
 * lands hands the run on. So two copies of the function never start a held ticket twice. Without
 * the bucket, or when Linear cannot say what blocks a ticket or the bucket what it waits for,
 * nothing is held: the run starts as it did before.
 */

export const HELD_KEY = "config/held.json";

/** How long a ticket that was let go stays in the record: its start job has long run by then. */
const RELEASED_KEPT_MS = 15 * 60_000;

/** How many times a change of the record is tried, when another copy wrote in between. */
const TRIES = 4;

/** What starts once a held ticket is let go: the ticket, as if its label had been added, or one part of its plan. */
export type HeldStart =
  | { kind: "start"; baseUrl: string }
  | { kind: "next"; planRunId: string; chain: string; part: number; baseUrl: string };

export interface HeldEntry {
  issueId: string;
  key: string;
  title: string;
  url: string;
  /** ISO 8601: when it was held. */
  since: string;
  start: HeldStart;
  /**
   * What held it when last looked at. `off`: a person took that wait off in Autopilot since
   * (removed it, or set Linear's block aside), in words: it holds no more, and the next look
   * lets the ticket go with these words when nothing else holds it.
   */
  blockers: HeldEntryBlocker[];
  /**
   * Nothing blocks it any more, and it waits its turn: Autopilot paused, every slot in use, or its
   * person's Claude token ("token": see `token`).
   */
  turn: "paused" | "busy" | "token" | null;
  /**
   * With turn "token": whose Claude token it waits for (Team, step 3). Their runs use their own
   * plan, they have none yet, and the shared one is not theirs (web/team/claude-token.ts). It
   * starts by itself once they add one.
   */
  token?: TokenWait;
  /** While it waits its turn: why nothing blocks it any more, in words. The start says it. */
  cleared?: string;
  /**
   * While it waits its turn: who let it go. Null when it was let go by itself, because its
   * blockers were finished: then it is looked at in Linear again before its turn is given, and a
   * block added meanwhile holds it. A person's login when they pressed Start anyway: that stands.
   * Left out by records from before, which wait as they did then, with no look.
   */
  clearedBy?: string | null;
  /**
   * ISO 8601: when it was last looked at in Linear, as far as the record knows. Written only with
   * a change that is written anyway: each copy of the function keeps its own looks in memory.
   */
  looked?: string;
  /** Something said it may have changed (a merge here, Linear's word): looked at in the next tick. */
  due?: true;
  /**
   * It was let go: when, why in words, and by whom when a person did. `claim` is the letting go's
   * own: two copies that let it go in the same second write different records, so only one of
   * the two writes lands (the bucket takes a write that finds what it writes already there).
   */
  released?: { at: string; why: string; by: string | null; claim: string };
  /**
   * Sent with others to "Let Autopilot decide": the batch, by its id. Held for it until their order
   * is worked out (or given up for Start them together), then looked at as any held ticket. Kept
   * once it was let go, so that a start of its label that comes late starts nothing more
   * (waitsForOrder).
   */
  batch?: string;
  /**
   * The batch it was sent in, once it left it with Start them together and no longer waits for its
   * order: its start is still the hold's to give, and a start of its label that comes late starts
   * nothing more (waitsForOrder).
   */
  sentIn?: string;
}

/** One ticket that held a held ticket, as the record keeps it. */
export type HeldEntryBlocker = HeldBlocker & { id: string; off?: string };

/** Whose Claude token a held ticket waits for: by GitHub id, with their login to say it. */
export interface TokenWait {
  person: number;
  login: string | null;
}

export interface HeldList {
  v: 1;
  tickets: HeldEntry[];
}

const EMPTY: HeldList = { v: 1, tickets: [] };

const str = (value: unknown): value is string => typeof value === "string";

function startOf(value: unknown): HeldStart | null {
  if (!isRecord(value) || !str(value.baseUrl)) return null;
  if (value.kind === "start") return { kind: "start", baseUrl: value.baseUrl };
  if (value.kind === "next" && str(value.planRunId) && str(value.chain) && typeof value.part === "number") {
    return { kind: "next", planRunId: value.planRunId, chain: value.chain, part: value.part, baseUrl: value.baseUrl };
  }
  return null;
}

function fromOf(value: unknown): WaitFrom | null {
  if (!isRecord(value)) return null;
  if (value.where === "linear") return { where: "linear" };
  if (value.where === "autopilot" && str(value.by) && str(value.at)) return { where: "autopilot", by: value.by, at: value.at };
  if (value.where === "ordered" && str(value.why) && str(value.at)) return { where: "ordered", why: value.why, at: value.at };
  return null;
}

function blockerOf(value: unknown): HeldEntryBlocker | null {
  if (!isRecord(value) || !str(value.id) || !str(value.key) || !str(value.title) || !str(value.url)) return null;
  if (value.waits !== "merge" && value.waits !== "done") return null;
  const from = fromOf(value.from);
  return {
    id: value.id,
    key: value.key,
    title: value.title,
    url: value.url,
    waits: value.waits,
    ...(from ? { from } : {}),
    ...(str(value.off) ? { off: value.off } : {}),
  };
}

function tokenWaitOf(value: unknown): TokenWait | null {
  if (!isRecord(value) || typeof value.person !== "number" || !Number.isSafeInteger(value.person) || value.person <= 0) return null;
  return { person: value.person, login: str(value.login) ? value.login : null };
}

function entryOf(value: unknown): HeldEntry | null {
  if (!isRecord(value)) return null;
  const { issueId, key, title, url, since } = value;
  const start = startOf(value.start);
  if (!str(issueId) || !str(key) || !str(title) || !str(url) || !str(since) || !start) return null;
  const blockers = Array.isArray(value.blockers) ? value.blockers.map(blockerOf).filter((b) => b !== null) : [];
  const token = tokenWaitOf(value.token);
  const turn = value.turn === "paused" || value.turn === "busy" || (value.turn === "token" && token !== null) ? value.turn : null;
  const released =
    isRecord(value.released) && str(value.released.at) && str(value.released.why)
      ? {
          at: value.released.at,
          why: value.released.why,
          by: str(value.released.by) ? value.released.by : null,
          claim: str(value.released.claim) ? value.released.claim : "",
        }
      : undefined;
  return {
    issueId,
    key,
    title,
    url,
    since,
    start,
    blockers,
    turn,
    ...(turn === "token" && token !== null ? { token } : {}),
    ...(str(value.cleared) ? { cleared: value.cleared } : {}),
    ...(str(value.clearedBy) || value.clearedBy === null ? { clearedBy: value.clearedBy } : {}),
    ...(str(value.looked) ? { looked: value.looked } : {}),
    ...(value.due === true ? { due: true as const } : {}),
    ...(released ? { released } : {}),
    ...(str(value.batch) && value.batch !== "" ? { batch: value.batch } : {}),
    ...(str(value.sentIn) && value.sentIn !== "" ? { sentIn: value.sentIn } : {}),
  };
}

/** The record as it is in the bucket. An entry that cannot be read is left out. */
export function heldListOf(value: unknown): HeldList {
  if (!isRecord(value) || !Array.isArray(value.tickets)) return { ...EMPTY, tickets: [] };
  return { v: 1, tickets: value.tickets.map(entryOf).filter((entry) => entry !== null) };
}

export const writesOf = (deps: Deps): TaggedObjects | null => deps.ui?.ops?.writes ?? null;

async function readTagged(writes: TaggedObjects): Promise<{ list: HeldList; etag: string | null }> {
  const got = await writes.getJsonTagged(HELD_KEY);
  return got ? { list: heldListOf(got.value), etag: got.etag } : { list: { ...EMPTY, tickets: [] }, etag: null };
}

/**
 * Changes the record: `change` is given it as it is now and answers it as it should be, or null
 * to leave it. Another copy that wrote in between makes it read and change again. Null when it
 * was left, or another copy kept writing; the record as written otherwise.
 */
export async function changeHeld(writes: TaggedObjects, change: (list: HeldList) => HeldList | null): Promise<HeldList | null> {
  for (let i = 0; i < TRIES; i++) {
    const { list, etag } = await readTagged(writes);
    const next = change(structuredClone(list));
    if (next === null) return null;
    const written = await writes.putJsonIf(HELD_KEY, next, etag === null ? { ifNoneMatch: "*" } : { ifMatch: etag });
    if (written !== null) return next;
  }
  return null;
}

/** The held tickets as the bucket has them, or none when it cannot be read: the screens go without them. */
export async function readHeld(deps: Deps): Promise<HeldEntry[]> {
  const writes = writesOf(deps);
  if (!writes) return [];
  try {
    return (await readTagged(writes)).list.tickets;
  } catch (error) {
    deps.recent.note("held tickets", `the record could not be read: ${safeReason(error)}`);
    return [];
  }
}

/** The held tickets as the bucket has them. None without the bucket. Throws when it cannot be read: for a caller that must not take that for none. */
export async function readHeldOrThrow(deps: Deps): Promise<HeldEntry[]> {
  const writes = writesOf(deps);
  if (!writes) return [];
  return (await readTagged(writes)).list.tickets;
}

/** Where a blocker stands: still holding, and what for; or no longer, and why. */
export type Fate = { holds: true; waits: "merge" | "done" } | { holds: false; why: "merged" | "done" | "cancelled" };

const DROPPED = ["canceled", "duplicate"];

/** Where one blocker stands: see the rules at the top of this file. */
export async function fateOf(blocker: BlockingIssue, deps: Deps): Promise<Fate> {
  if (DROPPED.includes(blocker.stateType)) return { holds: false, why: "cancelled" };
  const done = blocker.stateType === "completed";
  const said = await (await deps.linear()).commentBodies(blocker.id);
  const notes = readNotes(said);
  const ended = new Set(notes.flatMap((note) => (note?.state === "ended" ? [note.runId] : [])));
  const going = notes.some((note) => note?.state === "started" && !ended.has(note.runId));
  const newest = new Map<string, PullAsk>();
  for (const note of notes) {
    const ask = note?.kind === "pr_opened" ? readPullLink(note.prUrl) : null;
    if (ask) newest.set(`${ask.owner}/${ask.name}`.toLowerCase(), ask);
  }
  const chain = readChain(said, (await deps.secrets()).runTokenKey, blocker.id);
  const partsLeft = chain !== null && firstOpenPart(chain) !== null;
  const asks = [...newest.values()];
  // Autopilot has no record of it: Linear's word.
  if (asks.length === 0 && !going && !partsLeft) return done ? { holds: false, why: "done" } : { holds: true, waits: "done" };
  if (going || partsLeft) return { holds: true, waits: "merge" };
  const pulls = await askGitHub(asks, deps);
  const states = asks.map((ask) => pulls.get(pullKey(ask))?.state);
  if (states.some((state) => state !== "merged" && state !== "closed")) return { holds: true, waits: "merge" };
  if (states.every((state) => state === "merged")) return { holds: false, why: "merged" };
  return done ? { holds: false, why: "done" } : { holds: true, waits: "merge" };
}

/** What a blocker's fate does to the ticket it held, in words: "ENG-633 merged". */
const FATE_WORDS: Record<"merged" | "done" | "cancelled", (key: string) => string> = {
  merged: (key) => `${key} merged`,
  done: (key) => `${key} is done`,
  cancelled: (key) => `${key} was cancelled`,
};

interface Blocking {
  /** The tickets that hold it now. */
  holding: HeldEntryBlocker[];
  /** Why each of the others no longer does, by ticket id. */
  over: Map<string, string>;
}

/**
 * Where one ticket a ticket waits for stands. A wait set in Autopilot on a ticket Linear does not
 * have as a block is read from Linear first, for its state: one Linear no longer has is over.
 */
export async function fateOfWaited(waited: Pick<Waited, "id" | "linear">, deps: Deps): Promise<Fate> {
  if (waited.linear) return await fateOf(waited.linear, deps);
  const issue = await (await deps.linear()).getIssue(waited.id);
  if (!issue || issue.id !== waited.id) return { holds: false, why: "cancelled" };
  return await fateOf(asBlocking(issue), deps);
}

/**
 * The tickets one ticket waits for and where each stands: the one list of Linear's blocks and
 * Autopilot's waits (waits.ts). A ticket that cannot be looked at (Linear or GitHub does not
 * answer) holds it: the tick looks again within a minute. Throws when Linear cannot say what
 * blocks it, or the bucket what it waits for. `kept`: every ticket's waits, when the caller read
 * them already.
 */
async function blockingOf(
  issueId: string,
  deps: Deps,
  relations?: readonly BlockingIssue[],
  fates: Map<string, Promise<Fate>> = new Map(),
  kept?: readonly TicketWaits[],
): Promise<Blocking> {
  const [blockers, waits] = await Promise.all([
    relations ?? (async () => await (await deps.linear()).blockedBy(issueId))(),
    kept ?? readWaits(deps),
  ]);
  const mine = waits.find((entry) => entry.issueId === issueId);
  const holding: Blocking["holding"] = [];
  const over = new Map<string, string>();
  for (const waited of oneList(issueId, blockers, mine)) {
    // A ticket several held tickets wait for is looked at once a tick.
    let fated = fates.get(waited.id);
    if (!fated) {
      fated = fateOfWaited(waited, deps).catch((error: unknown): Fate => {
        deps.recent.note("held tickets", `${waited.key} could not be looked at: ${safeReason(error)}`);
        return { holds: true, waits: "merge" };
      });
      fates.set(waited.id, fated);
    }
    const fate = await fated;
    if (fate.holds) {
      holding.push({ id: waited.id, key: waited.key, title: waited.title, url: waited.url, waits: fate.waits, from: waited.from });
    } else {
      over.set(waited.id, FATE_WORDS[fate.why](waited.key));
    }
  }
  // A block set aside here no longer holds it: said as who set it aside.
  for (const aside of mine?.asides ?? []) if (!over.has(aside.id)) over.set(aside.id, setAsideWords(aside.by, aside.key));
  return { holding, over };
}

/** Why a ticket no longer waits for one of Linear's blocks: "octo-cat set aside the block by ENG-633 in Autopilot". */
export const setAsideWords = (by: string, key: string) => `${by} set aside the block by ${key} in Autopilot`;

/** Why a ticket no longer waits for one of Autopilot's waits: "octo-cat removed the wait for ENG-633 in Autopilot". */
export const removedWords = (by: string, key: string) => `${by} removed the wait for ${key} in Autopilot`;

/** "ENG-633", "ENG-633 and ENG-640", "ENG-633, ENG-640 and ENG-641". */
export function listed(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * Why it is held, true for both kinds of wait: "Linear has it as blocked by ENG-633", "it is set
 * in Autopilot to start after ENG-640 (by octo-cat)", or both.
 */
function heldWhy(blockers: readonly HeldBlocker[]): string {
  const linear = blockers.filter((b) => b.from === undefined || b.from.where === "linear").map((b) => b.key);
  const own = blockers.filter((b) => b.from?.where === "autopilot");
  const by = [...new Set(own.map((b) => (b.from?.where === "autopilot" ? b.from.by : "")))];
  const set = own.length > 0 ? `it is set in Autopilot to start after ${listed(own.map((b) => b.key))} (by ${listed(by)})` : "";
  // Set by Autopilot, when it worked out the order of the tickets sent with it: each with why.
  const ordered = blockers.flatMap((b) => (b.from?.where === "ordered" ? [`${b.key} (${b.from.why})`] : []));
  const found = ordered.length > 0 ? `Autopilot set it to start after ${listed(ordered)}, as it worked out the order of the tickets sent with it` : "";
  const parts = [linear.length > 0 ? `Linear has it as blocked by ${listed(linear)}` : "", set, found].filter((part) => part !== "");
  return parts.join(", and ");
}

/** What the ticket says once, when it is held. No run line: it is not a run, and names none. */
export function heldComment(blockers: readonly HeldBlocker[]): string {
  const merge = blockers.filter((b) => b.waits === "merge").map((b) => b.key);
  const done = blockers.filter((b) => b.waits === "done").map((b) => b.key);
  const waits = [
    ...(merge.length > 0 ? [`${listed(merge)} to merge`] : []),
    ...(done.length > 0 ? [`${listed(done)} to be done`] : []),
  ];
  return [
    `${NOTE_MARKER} is holding this ticket: ${heldWhy(blockers)}. It waits for ${waits.join(", and for ")}.`,
    "",
    "No run starts until then, and then it starts by itself. To start it before, use Start anyway on its page in Autopilot.",
  ].join("\n");
}

/** What the ticket says when it is let go. */
export const releasedComment = (why: string, by: string | null): string =>
  by === null
    ? `${NOTE_MARKER} started this ticket by itself: ${why}.`
    : `${NOTE_MARKER} started this ticket: ${by} pressed Start anyway in Autopilot. ${why}.`;

/**
 * Whether a start goes on with work already under way, which no block holds: a run AWS lost
 * that starts again (its delivery is named after it, restart.ts), or a session that picks up
 * with the person's answers (the ticket's newest run stopped with Claude's questions).
 */
export function goesOn(deliveryId: string | null, said: readonly string[]): boolean {
  if (deliveryId?.startsWith("restart-")) return true;
  const notes = readNotes(said);
  let at = notes.length - 1;
  while (at >= 0 && (notes[at] === null || notes[at]!.state === "did not start")) at--;
  const last = notes[at];
  return last?.state === "ended" && last.kind === "blocked" && questionsIn(said[at]!).length > 0;
}

/**
 * Called before a run starts on a ticket. Holds it when Linear has it as blocked by a ticket
 * that is not finished: the record names it, the ticket says so once, and the answer says why.
 * Null when nothing holds it, and the run goes ahead.
 */
export async function holdIfBlocked(
  deps: Deps,
  issue: Pick<LinearIssue, "id" | "identifier" | "title" | "url">,
  start: HeldStart,
  where: string,
  /**
   * Asked only once something holds it: whether the start follows up on work under way after
   * all, such as a pull request of the ticket that is still open. Then it is not held.
   */
  followsUp?: () => Promise<boolean>,
): Promise<string | null> {
  const writes = writesOf(deps);
  if (!writes) return null;
  let blocking: Blocking;
  try {
    blocking = await blockingOf(issue.id, deps);
  } catch (error) {
    deps.recent.note(where, `what blocks ${issue.identifier} could not be read, so it is not held: ${safeReason(error)}`);
    return null;
  }
  if (blocking.holding.length === 0) return null;
  if (followsUp && (await followsUp().catch(() => false))) {
    deps.recent.note(where, `${issue.identifier} is blocked in Linear, and follows up on its open pull request: not held`);
    return null;
  }

  const now = new Date(deps.now()).toISOString();
  let fresh = false;
  let written: HeldList | null;
  try {
    written = await changeHeld(writes, (list) => {
      const at = list.tickets.findIndex((entry) => entry.issueId === issue.id);
      const there = at === -1 ? undefined : list.tickets[at];
      fresh = there === undefined || there.released !== undefined;
      const entry: HeldEntry = {
        issueId: issue.id,
        key: issue.identifier,
        title: issue.title,
        url: issue.url,
        since: fresh || !there ? now : there.since,
        start,
        blockers: blocking.holding,
        turn: null,
        looked: now,
      };
      if (at === -1) list.tickets.push(entry);
      else list.tickets[at] = entry;
      return list;
    });
  } catch (error) {
    written = null;
    deps.recent.note(where, `${issue.identifier} could not be held: ${safeReason(error)}`);
  }
  // Not written down, nothing would let it go: it starts as before.
  if (written === null) return null;
  const keys = listed(blocking.holding.map((b) => b.key));
  if (fresh) {
    await (await deps.linear()).createComment(issue.id, heldComment(blocking.holding)).catch((error: unknown) => {
      deps.recent.note(where, `the hold could not be said on ${issue.identifier}: ${safeReason(error)}`);
    });
  }
  deps.recent.note(where, `held ${issue.identifier}: blocked by ${keys}`);
  return `held: blocked by ${keys}`;
}

/** What the ticket says once, when it waits for its person's Claude token. No run line: it names none. */
export function tokenHeldComment(login: string | null): string {
  return [
    `${NOTE_MARKER} is holding this ticket: runs on tickets assigned to ${login ?? "this person"} use their own Claude plan, and they have not added their Claude token yet.`,
    "",
    "It starts by itself once they add it in Autopilot's Settings, Your account.",
  ].join("\n");
}

/**
 * Called when a run would start, but its person has no Claude token of their own and the shared
 * one is not theirs (web/team/claude-token.ts): the ticket is held, waiting for their token, and
 * says so once. The tick lets it go once the token is there. Null when it could not be held (no
 * bucket, or the record would not take it): then the caller says what to do.
 */
export async function holdForToken(
  deps: Deps,
  issue: Pick<LinearIssue, "id" | "identifier" | "title" | "url">,
  start: HeldStart,
  token: TokenWait,
  where: string,
): Promise<string | null> {
  const writes = writesOf(deps);
  if (!writes) return null;
  const now = new Date(deps.now()).toISOString();
  let fresh = false;
  let written: HeldList | null;
  try {
    written = await changeHeld(writes, (list) => {
      const at = list.tickets.findIndex((entry) => entry.issueId === issue.id);
      const there = at === -1 ? undefined : list.tickets[at];
      const goes = there !== undefined && there.released === undefined;
      fresh = !goes || there.turn !== "token" || there.token?.person !== token.person;
      const entry: HeldEntry = {
        issueId: issue.id,
        key: issue.identifier,
        title: issue.title,
        url: issue.url,
        since: goes ? there.since : now,
        start,
        blockers: [],
        turn: "token",
        token,
        looked: now,
      };
      if (at === -1) list.tickets.push(entry);
      else list.tickets[at] = entry;
      return list;
    });
  } catch (error) {
    written = null;
    deps.recent.note(where, `${issue.identifier} could not be held for a Claude token: ${safeReason(error)}`);
  }
  if (written === null) return null;
  if (fresh) {
    await (await deps.linear()).createComment(issue.id, tokenHeldComment(token.login)).catch((error: unknown) => {
      deps.recent.note(where, `the hold could not be said on ${issue.identifier}: ${safeReason(error)}`);
    });
  }
  await moveStamp(deps);
  const whose = token.login ?? `person ${token.person}`;
  deps.recent.note(where, `held ${issue.identifier}: waits for ${whose}'s Claude token`);
  return `held: waits for ${whose}'s Claude token`;
}

/**
 * Holds a ticket sent into a batch (batches.ts), before its label goes on: no run of it starts
 * until the batch's order is known. Nothing is said on the ticket. True when held; false when the
 * record would not take it (no bucket, a write that failed): then the Send does not go out.
 */
export async function holdForBatch(
  deps: Deps,
  issue: Pick<LinearIssue, "id" | "identifier" | "title" | "url">,
  start: HeldStart,
  batch: string,
): Promise<boolean> {
  const writes = writesOf(deps);
  if (!writes) return false;
  const now = new Date(deps.now()).toISOString();
  try {
    const written = await changeHeld(writes, (list) => {
      const entry: HeldEntry = { issueId: issue.id, key: issue.identifier, title: issue.title, url: issue.url, since: now, start, blockers: [], turn: null, looked: now, batch };
      const at = list.tickets.findIndex((each) => each.issueId === issue.id);
      if (at === -1) list.tickets.push(entry);
      else list.tickets[at] = entry;
      return list;
    });
    if (written === null) return false;
  } catch (error) {
    deps.recent.note("POST /api/send", `${issue.identifier} could not be held for its batch: ${safeReason(error)}`);
    return false;
  }
  await moveStamp(deps);
  return true;
}

/** Takes back a hold for a batch whose Send did not go out after all. Never throws: what stays is dropped by its next look, as it has no label. */
export async function unholdForBatch(deps: Deps, issueId: string, batch: string): Promise<void> {
  const writes = writesOf(deps);
  if (!writes) return;
  await changeHeld(writes, (list) => {
    const at = list.tickets.findIndex((each) => each.issueId === issueId && each.batch === batch && each.released === undefined);
    if (at === -1) return null;
    list.tickets.splice(at, 1);
    return list;
  }).catch((error: unknown) => deps.recent.note("POST /api/send", `a hold for a batch could not be taken back: ${safeReason(error)}`));
}

/**
 * A start that reaches the function this long after its ticket was let go from a batch, or sooner,
 * is taken for the label's own, come late: a webhook that was slow, or the look at Linear a minute
 * on (linear-poll.ts).
 */
export const LATE_LABEL_MS = 2 * 60_000;

/**
 * Whether a start follows a person's press in Autopilot: the newest of the ticket's notes is their
 * post from the web app (Try again, Changes requested, an answer) or their start over, each written
 * before the label is moved (web/development/features.ts, postToTicket). A Send writes neither, so
 * the label's own start never reads as one.
 */
export function pressedInAutopilot(said: readonly string[]): boolean {
  const last = said.at(-1);
  if (last === undefined) return false;
  return startedOverBy(last) !== null || WEB_POST_HEAD.test(last.replace(/\r\n?/g, "\n").split("\n")[0]?.trim() ?? "");
}

/**
 * Whether a ticket's start is the batch's to give: it was sent into a batch and is held for it, or
 * left it with Start them together and waits for its next look, so its own start comes from the
 * hold. Asked before any other hold, by the start its label makes. Once the ticket was let go, only
 * the label's own start, come late, starts nothing more (LATE_LABEL_MS): work that goes on
 * (`goesOn`: a run AWS lost that starts again, a session that picks up with a person's answers), a
 * person's press in Autopilot (`pressed`: Try again, Start over) and a start made later are not the
 * batch's, and go their own way. Throws when the record cannot be read: a ticket of a batch must
 * never start because its hold could not be read.
 */
export async function waitsForOrder(deps: Deps, issueId: string, job: { receivedAt: number; goesOn: boolean; pressed: boolean }): Promise<boolean> {
  const writes = writesOf(deps);
  if (!writes) return false;
  const { list } = await readTagged(writes);
  return list.tickets.some((entry) => {
    if (entry.issueId !== issueId || (entry.batch === undefined && entry.sentIn === undefined)) return false;
    if (entry.released === undefined) return true;
    return !job.goesOn && !job.pressed && job.receivedAt <= Date.parse(entry.released.at) + LATE_LABEL_MS;
  });
}

/**
 * The tickets held for a batch, now that its order is settled or they leave it: `which` picks them
 * (null: all of the batch's). Each is looked at in the next tick; `leave` takes the batch off them,
 * so they are held only by what they wait for, with the words they then start with. The keys
 * changed. Throws what the bucket throws.
 */
export async function settleBatchHolds(deps: Deps, batch: string, which: ReadonlySet<string> | null, leave: string | null): Promise<string[]> {
  const writes = writesOf(deps);
  if (!writes) return [];
  const changed: string[] = [];
  await changeHeld(writes, (list) => {
    changed.length = 0;
    for (const entry of list.tickets) {
      if (entry.batch !== batch || entry.released !== undefined || (which !== null && !which.has(entry.key))) continue;
      // It leaves the batch: what the ticket says when it starts, with nothing holding it.
      // Looked at in Linear before it starts, as a ticket let go by itself: what it waits for still holds it.
      // Where it came from is kept: its label's start, should it come late, starts nothing more.
      if (leave !== null) {
        entry.sentIn = batch;
        delete entry.batch;
        entry.cleared = leave;
        entry.clearedBy = null;
      }
      entry.due = true;
      changed.push(entry.key);
    }
    return changed.length > 0 ? list : null;
  });
  if (changed.length > 0) await moveStamp(deps);
  return changed;
}

/** Why a ticket taken out of its batch with Start them together starts, once nothing holds it. */
export const togetherWords = (by: string): string => `${by} chose Start them together in Autopilot, and nothing holds it`;

/** Why a ticket of a batch starts, once nothing holds it: as the ticket says it. */
export function orderedWords(batch: Batch | undefined): string {
  if (batch?.state === "together" && batch.ended) return togetherWords(batch.ended.by);
  return "Autopilot worked out the order of the tickets sent with it, and nothing it waits for is left to merge";
}

/** The job that starts a held ticket once it is let go. Its delivery is the hold's own, so a second hand-over starts nothing more. */
function jobOf(entry: HeldEntry, now: number): StartJob | NextJob {
  if (entry.start.kind === "next") {
    const { planRunId, chain, part, baseUrl } = entry.start;
    return { kind: "next", issueId: entry.issueId, planRunId, chain, part, baseUrl, receivedAt: now, release: true, ...claimOf(entry) };
  }
  return {
    kind: "start",
    // The label was added when the ticket was held: the start job asks only that it is still on.
    candidate: { issueId: entry.issueId, action: "update" },
    deliveryId: `held-${entry.issueId}-${entry.since}`,
    baseUrl: entry.start.baseUrl,
    receivedAt: now,
    release: true,
    ...claimOf(entry),
  };
}

const claimOf = (entry: HeldEntry): { claim?: string } => (entry.released?.claim ? { claim: entry.released.claim } : {});

/**
 * A ticket that was let go, whose start then found every slot taken or Autopilot paused (another
 * run took the slot, or a person paused, between the tick and the start): it waits its turn
 * again, held since when it was, and the tick lets it go once there is room. Only the letting go
 * named by `claim`: a later one, or a ticket no longer in the record, is left as it is. True when
 * it is back on hold; false when it could not be, and the start says it is busy as it always did.
 */
export async function backOnHold(deps: Deps, issueId: string, claim: string, turn: "busy" | "paused" | "token", token?: TokenWait): Promise<boolean> {
  if (turn === "token" && token === undefined) return false;
  const writes = writesOf(deps);
  if (!writes) return false;
  try {
    const written = await changeHeld(writes, (list) => {
      const entry = list.tickets.find((each) => each.issueId === issueId && each.released?.claim === claim);
      if (!entry) return null;
      const { why, by } = entry.released!;
      delete entry.released;
      entry.blockers = [];
      entry.turn = turn;
      if (turn === "token") entry.token = token!;
      else delete entry.token;
      entry.cleared = why;
      entry.clearedBy = by;
      return list;
    });
    if (written === null) return false;
  } catch (error) {
    deps.recent.note("held tickets", `could not be held again: ${safeReason(error)}`);
    return false;
  }
  await moveStamp(deps);
  return true;
}

/**
 * Hands the run on for tickets this copy has just let go: the ticket says why, then the job
 * goes. A job that could not be handed on puts its ticket back on hold, to be let go again.
 */
async function handOn(deps: Deps, writes: TaggedObjects, gone: readonly HeldEntry[], where: string): Promise<string[]> {
  const started: string[] = [];
  const linear = await deps.linear();
  for (const entry of gone) {
    // Said first, so that the ticket reads in order: why it starts, then the run.
    await linear.createComment(entry.issueId, releasedComment(entry.released!.why, entry.released!.by)).catch((error: unknown) => {
      deps.recent.note(where, `why ${entry.key} starts could not be said on it: ${safeReason(error)}`);
    });
    try {
      await deps.enqueue(jobOf(entry, deps.now()));
    } catch (error) {
      deps.recent.note(where, `${entry.key} was not started: ${safeReason(error)}`);
      await changeHeld(writes, (list) => {
        const back = list.tickets.find((each) => each.issueId === entry.issueId && each.released?.claim === entry.released?.claim);
        if (!back) return null;
        delete back.released;
        return list;
      }).catch(() => null);
      continue;
    }
    started.push(entry.key);
  }
  return started;
}

/**
 * The circles among held tickets: each ticket that waits, through the held tickets that block it,
 * for itself. By key, each with its circle in order from it.
 */
export function circlesOf(entries: readonly HeldEntry[]): Map<string, string[]> {
  const waiting = entries.filter((entry) => entry.released === undefined);
  const byKey = new Map(waiting.map((entry) => [entry.key, entry]));
  const circles = new Map<string, string[]>();
  for (const entry of waiting) {
    // Depth first along held blockers, back to the ticket itself.
    const path: string[] = [entry.key];
    const seen = new Set<string>();
    const walk = (key: string): boolean => {
      for (const blocker of byKey.get(key)?.blockers ?? []) {
        if (blocker.off !== undefined) continue;
        if (blocker.key === entry.key) return true;
        if (seen.has(blocker.key) || !byKey.has(blocker.key)) continue;
        seen.add(blocker.key);
        path.push(blocker.key);
        if (walk(blocker.key)) return true;
        path.pop();
      }
      return false;
    };
    if (walk(entry.key)) circles.set(entry.key, path);
  }
  return circles;
}

/**
 * What the screens show of each held ticket, by key. A ticket that was let go is not held. A wait
 * taken off since the last look is not shown. `kept`: every ticket's waits, for the blocks in
 * Linear each was told not to wait for.
 */
export function heldWords(entries: readonly HeldEntry[], kept: readonly TicketWaits[] = [], batches: readonly Batch[] | null = null): Map<string, HeldWord> {
  const circles = circlesOf(entries);
  // Held for a batch whose order is not settled: being worked out, or not to be (failed, or a
  // batch no longer kept). Batches not read (null): it is said to be worked out, never failed on a guess.
  const orderingOf = (entry: HeldEntry): "working" | "failed" | null => {
    if (entry.batch === undefined) return null;
    if (batches === null) return "working";
    const batch = batches.find((each) => each.id === entry.batch);
    if (orderSettled(batch)) return null;
    return batch === undefined || batch.state === "failed" ? "failed" : "working";
  };
  const asidesOf = (issueId: string) =>
    (kept.find((each) => each.issueId === issueId)?.asides ?? []).map(({ key, title, url, by, at }) => ({ key, title, url, by, at }));
  return new Map(
    entries
      .filter((entry) => entry.released === undefined)
      .map((entry) => [
        entry.key,
        {
          blockers: entry.blockers
            .filter((blocker) => blocker.off === undefined)
            .map(({ key, title, url, waits, from }) => ({ key, title, url, waits, from: from ?? { where: "linear" as const } })),
          circle: circles.get(entry.key) ?? null,
          ...(asidesOf(entry.issueId).length > 0 ? { setAside: asidesOf(entry.issueId) } : {}),
          turn: entry.turn,
          ...(entry.turn === "token" && entry.token ? { token: { login: entry.token.login } } : {}),
          since: entry.since,
          ...(orderingOf(entry) !== null ? { ordering: orderingOf(entry)! } : {}),
        },
      ]),
  );
}

const CLOSED = ["completed", "canceled", "duplicate"];

/** How often a held ticket is looked at in Linear when nothing says it changed. */
export const LOOK_EVERY_MS = 5 * 60_000;

/** How many held tickets one tick looks at in Linear, at most. */
export const LOOKS_PER_TICK = 5;

/** After this long looking, a tick starts no other look: the function has a minute in all. */
export const LOOK_BUDGET_MS = 10_000;

/** When this copy of the function last looked at a held ticket, else what the record says. */
function lastLooked(deps: Deps, entry: HeldEntry): number {
  const mine = deps.webMemory.heldLooked?.get(entry.issueId);
  if (mine !== undefined) return mine;
  const kept = Date.parse(entry.looked ?? entry.since);
  return Number.isNaN(kept) ? 0 : kept;
}

/** Nothing blocks it any more, and it waits its turn. */
const waitsTurn = (entry: HeldEntry): boolean => entry.blockers.length === 0 && entry.turn !== null;

/**
 * Waiting its turn after it was let go by itself: it is looked at in Linear again before its turn
 * is given. Not one a person let go with Start anyway, nor one a record from before says nothing of.
 */
const looksFirst = (entry: HeldEntry): boolean => waitsTurn(entry) && entry.clearedBy === null;

const bySince = (a: HeldEntry, b: HeldEntry): number => Date.parse(a.since) - Date.parse(b.since);

/** The record without the time of its last look: whether a look changed anything else. */
const withoutLook = ({ looked: _looked, ...rest }: HeldEntry) => JSON.stringify(rest);

type Look = { drop: true } | { blocking: Blocking };

/**
 * The tick's part, once a minute: held tickets are looked at again, and the ones nothing blocks
 * any more are let go, while Autopilot is not paused and a slot is free. A ticket taken off
 * Autopilot, or closed, is no longer held. Never fails: what went wrong waits for the next
 * minute. Says what it did, or nothing.
 *
 * Linear allows its key so many requests an hour, for all of Autopilot, so a held ticket is
 * looked at sparingly: when something said it may have changed (`due`: Autopilot merged a
 * blocker's pull request, or Linear's webhook told of a change to it or to a blocker), and
 * otherwise every five minutes. At most five in one tick, the longest unlooked first, and none
 * once ten seconds went on looking. One look is one request for the ticket (its state, labels and
 * blockers) and one for each blocker's notes, which a tick asks once whatever many it holds. A
 * ticket that waits only for its turn needs no look to start.
 */
export async function letGoHeld(deps: Deps): Promise<string> {
  const where = "held tickets";
  const writes = writesOf(deps);
  if (!writes) return "";
  try {
    const { list } = await readTagged(writes);
    if (list.tickets.length === 0) return "";
    const nowMs = deps.now();
    const memory = (deps.webMemory.heldLooked ??= new Map());
    for (const id of memory.keys()) if (!list.tickets.some((entry) => entry.issueId === id)) memory.delete(id);

    const pending = list.tickets.filter((entry) => entry.released === undefined);
    // What each waits for in Autopilot, read once for the minute. Not read: nothing is let go
    // on a guess, and the next minute reads again (the catch below).
    const record = pending.length > 0 ? await readWaitsRecord(deps) : { tickets: [], batches: [] as Batch[] };
    const kept = record.tickets;
    // Held for a batch whose order is not settled: not looked at, and nothing lets it go (batches.ts).
    const batchById = new Map(record.batches.map((batch) => [batch.id, batch]));
    const forOrder = (entry: HeldEntry): boolean => entry.batch !== undefined && !orderSettled(batchById.get(entry.batch));
    // Waiting for a person's Claude token: which of those people have one now (claude-token.ts).
    // One that is not there yet holds the ticket as a blocker would: it starts no turn, and the
    // ticket is looked at in Linear now and then, so one closed or taken off Autopilot goes.
    const tokenPeople = [...new Set(pending.flatMap((entry) => (entry.turn === "token" && entry.token ? [entry.token.person] : [])))];
    let ready = new Set<number>();
    if (tokenPeople.length > 0) {
      try {
        ready = await readyForToken(deps, tokenPeople);
      } catch (error) {
        deps.recent.note(where, `whose Claude token is there could not be read: ${safeReason(error)}`);
      }
    }
    const needsToken = (entry: HeldEntry): boolean => entry.turn === "token" && !(entry.token !== undefined && ready.has(entry.token.person));
    const waitsNow = (entry: HeldEntry): boolean => waitsTurn(entry) && !needsToken(entry);
    const waitingTurn = pending.some(waitsNow);

    // Whether a run may start now, as any start asks: only when one could.
    let paused = false;
    let free = Number.POSITIVE_INFINITY;
    let gateRead = false;
    const readGate = async () => {
      gateRead = true;
      try {
        paused = (await readPause(deps.ui.store)).paused;
      } catch {
        paused = true;
      }
      if (!paused) {
        const limit = await runLimit(deps, where);
        if (limit !== null) free = limit - (await deps.launcher.countRunning());
      }
    };
    if (waitingTurn) await readGate();

    // Which to look at now: a ticket let go by itself whose turn may come now, oldest first, so a
    // block added while it waited holds it; then the ones said to be due, then the longest
    // unlooked; five at most.
    const turnComes = paused ? [] : pending.filter((entry) => looksFirst(entry) && !needsToken(entry)).sort(bySince).slice(0, Math.max(0, Math.min(free, LOOKS_PER_TICK)));
    const toLook = [
      ...turnComes,
      ...pending
        .filter((entry) => !waitsNow(entry) && !forOrder(entry))
        .filter((entry) => entry.due === true || nowMs - lastLooked(deps, entry) >= LOOK_EVERY_MS)
        .sort((a, b) => Number(b.due === true) - Number(a.due === true) || lastLooked(deps, a) - lastLooked(deps, b)),
    ].slice(0, LOOKS_PER_TICK);

    // Linear first, outside the write: it may take seconds.
    const looked = new Map<string, Look>();
    // Linear could not say what blocks these: as for any start, that holds nothing.
    const unsaid = new Set<string>();
    const fates = new Map<string, Promise<Fate>>();
    if (toLook.length > 0) {
      const linear = await deps.linear();
      for (const entry of toLook) {
        if (deps.now() - nowMs >= LOOK_BUDGET_MS) break;
        try {
          const ticket = await linear.ticketBlocks(entry.issueId);
          const labelled = ticket?.labels.some((name) => name.trim().toLowerCase() === TRIGGER_LABEL) === true;
          memory.set(entry.issueId, nowMs);
          if (!ticket || !labelled || CLOSED.includes(ticket.stateType)) {
            looked.set(entry.issueId, { drop: true });
            continue;
          }
          looked.set(entry.issueId, { blocking: await blockingOf(entry.issueId, deps, ticket.blockers, fates, kept) });
        } catch (error) {
          unsaid.add(entry.issueId);
          deps.recent.note(where, `${entry.key} could not be looked at: ${safeReason(error)}`);
        }
      }
    }
    const byId = new Map(pending.map((entry) => [entry.issueId, entry]));
    const mayGo = [...looked.entries()].some(
      ([id, look]) => "blocking" in look && look.blocking.holding.length === 0 && !(byId.has(id) && needsToken(byId.get(id)!)),
    );
    // Nothing looked at and nothing waiting its turn: nothing to write.
    if (looked.size === 0 && !waitingTurn && !list.tickets.some((entry) => entry.released !== undefined && nowMs - Date.parse(entry.released.at) >= RELEASED_KEPT_MS)) {
      return "";
    }

    if (mayGo && !gateRead) await readGate();

    const before = JSON.stringify(list);
    // Each entry as this tick read it, before its looks: one changed since is not judged on them.
    const asRead = new Map(list.tickets.map((entry) => [entry.issueId, JSON.stringify(entry)]));
    const claim = randomUUID();
    const lookedAt = new Date(nowMs).toISOString();
    const gone: HeldEntry[] = [];
    const dropped: string[] = [];
    // Waiting its turn, held again by a block added in Linear meanwhile: the ticket says so.
    const again: HeldEntry[] = [];
    const written = await changeHeld(writes, (now) => {
      gone.length = 0;
      dropped.length = 0;
      again.length = 0;
      let slots = free;
      const kept: HeldEntry[] = [];
      for (const entry of now.tickets.sort((a, b) => Date.parse(a.since) - Date.parse(b.since))) {
        if (entry.released !== undefined) {
          if (nowMs - Date.parse(entry.released.at) < RELEASED_KEPT_MS) kept.push(entry);
          continue;
        }
        // Its batch's order is not known yet: it stays as it is.
        if (forOrder(entry)) {
          kept.push(entry);
          continue;
        }
        const seen = looked.get(entry.issueId);
        // Changed since this tick read it (a wait added or taken off in the Queue, a start, a word
        // that it may have changed): what the look found may be out of date. It stays as it is,
        // marked to be looked at again in the next tick.
        if (seen && asRead.get(entry.issueId) !== JSON.stringify(entry)) {
          kept.push(entry.due === true ? entry : { ...entry, due: true });
          continue;
        }
        if (seen && "drop" in seen) {
          dropped.push(entry.key);
          continue;
        }
        const needs = needsToken(entry);
        const turnOnly = !seen && waitsTurn(entry);
        // Let go by itself and not looked at this minute: its turn waits for the look.
        // While it could not start anyway (paused, no slot), its turn's reason is all that changes.
        // Still waiting for its person's Claude token, and not looked at: nothing changes.
        if ((!seen && !turnOnly) || (!seen && needs) || (turnOnly && looksFirst(entry) && !unsaid.has(entry.issueId) && !paused && slots > 0)) {
          kept.push(entry);
          continue;
        }
        const holding = seen ? seen.blocking.holding : [];
        // A look writes its time only with a change that is written anyway.
        const after = (next: HeldEntry): HeldEntry => {
          const { due: _due, ...rest } = next;
          return withoutLook(rest) === withoutLook(entry) ? entry : { ...rest, looked: lookedAt };
        };
        if (holding.length > 0) {
          // Held for its batch until now: from here it is held by what it waits for, and says so once.
          const { cleared: _cleared, clearedBy: _clearedBy, token: _token, batch: _batch, ...rest } = entry;
          const next = after({ ...rest, blockers: holding, turn: null });
          if (waitsTurn(entry) || entry.batch !== undefined) again.push(next);
          kept.push(next);
          continue;
        }
        // Nothing blocks it, and it still waits for its person's Claude token: only the look is new.
        if (needs) {
          kept.push(after({ ...entry }));
          continue;
        }
        // Why, from what held it: each blocker that merged or was dropped, or whose block was taken off;
        // or, waiting for a Claude token, that it is there.
        const reasons = seen ? entry.blockers.map((b) => seen.blocking.over.get(b.id) ?? b.off ?? `the block by ${b.key} was removed`) : [];
        const why =
          entry.turn === "token"
            ? `${entry.token?.login ?? "its person"} has a Claude token now`
            : (entry.cleared ??
              (reasons.length > 0 ? listed(reasons) : entry.batch !== undefined ? orderedWords(batchById.get(entry.batch)) : "nothing blocks it any more"));
        // Who let it go: kept from the letting go it waits after, else this look, by itself.
        const by = entry.cleared === undefined ? { clearedBy: null } : entry.clearedBy === undefined ? {} : { clearedBy: entry.clearedBy };
        if (paused || slots <= 0) {
          const { token: _token, ...waiting } = entry;
          kept.push(after({ ...waiting, blockers: [], turn: paused ? "paused" : "busy", cleared: why, ...by }));
          continue;
        }
        slots--;
        const { cleared: _cleared, clearedBy: _clearedBy, due: _due, token: _token, ...rest } = entry;
        const let_go: HeldEntry = { ...rest, blockers: [], turn: null, looked: lookedAt, released: { at: lookedAt, why, by: entry.clearedBy ?? null, claim } };
        kept.push(let_go);
        gone.push(let_go);
      }
      const next = { v: 1 as const, tickets: kept };
      return JSON.stringify(next) === before ? null : next;
    });
    // Nothing changed, or another copy wrote first: it has this minute's work, and the next minute looks again.
    if (written === null) return "";
    for (const entry of again) {
      await (await deps.linear()).createComment(entry.issueId, heldComment(entry.blockers)).catch((error: unknown) => {
        deps.recent.note(where, `the hold could not be said on ${entry.key}: ${safeReason(error)}`);
      });
    }
    const started = await handOn(deps, writes, gone, where);
    await moveStamp(deps);
    const said = [
      ...(started.length > 0 ? [`started ${started.join(", ")}`] : []),
      ...(dropped.length > 0 ? [`no longer held: ${dropped.join(", ")}`] : []),
    ];
    if (said.length > 0) deps.recent.note(where, said.join("; "));
    return said.length > 0 ? `held tickets: ${said.join("; ")}` : "";
  } catch (error) {
    deps.recent.note(where, `failed: ${safeReason(error)}`);
    return "";
  }
}

/**
 * Marks held tickets to be looked at in the next tick: those `which` picks. Never fails: a ticket
 * that is not marked is looked at within five minutes anyway. One read of the bucket, and a write
 * only when one is picked.
 */
async function markDue(deps: Deps, which: (entry: HeldEntry) => boolean, why: string): Promise<void> {
  const writes = writesOf(deps);
  if (!writes) return;
  try {
    const { list } = await readTagged(writes);
    if (!list.tickets.some((entry) => entry.released === undefined && entry.due !== true && which(entry))) return;
    await changeHeld(writes, (now) => {
      let changed = false;
      for (const entry of now.tickets) {
        if (entry.released !== undefined || entry.due === true || !which(entry)) continue;
        entry.due = true;
        changed = true;
      }
      return changed ? now : null;
    });
  } catch (error) {
    deps.recent.note("held tickets", `${why}: not marked to be looked at: ${safeReason(error)}`);
  }
}

/** Autopilot merged a pull request of this ticket: the held tickets it blocks are looked at in the next tick. */
export const blockerMerged = (deps: Deps, key: string): Promise<void> =>
  markDue(deps, (entry) => entry.blockers.some((blocker) => blocker.key === key), `${key} merged`);

/**
 * Linear's webhook told of a change to a ticket, by its id: a held ticket itself (its label taken
 * off, closed) or a blocker of one (done, cancelled) is looked at in the next tick.
 */
export const ticketChanged = (deps: Deps, issueId: string): Promise<void> =>
  markDue(
    deps,
    (entry) => entry.issueId === issueId || entry.blockers.some((blocker) => blocker.id === issueId),
    `ticket ${issueId} changed`,
  );

/** Every agent slot is in use: as Send says it. */
const BUSY = "busy";

/**
 * POST /api/features/:key/start-anyway: a person starts a held ticket now, though what blocks it
 * has not merged. It waits its turn as Send does: refused while Autopilot is paused, or with every
 * agent slot in use. Sent again once it is let go, it says so and starts nothing more.
 */
export async function startAnyway(key: string, login: string, baseUrl: string | null, deps: Deps): Promise<HttpResponse> {
  const where = `POST /api/features/${key}/start-anyway`;
  const writes = writesOf(deps);
  if (!writes) return json(409, { error: "Autopilot holds no tickets without its bucket" });
  try {
    if ((await readPause(deps.ui.store)).paused) return json(409, { error: "Autopilot is paused" });
    const running = await deps.launcher.countRunning();
    const limit = await runLimit(deps, where);
    if (limit !== null && running >= limit) return json(409, { error: BUSY, running, limit });
  } catch (error) {
    deps.recent.note(where, `could not tell whether a run may start: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }

  let gone: HeldEntry | undefined;
  let already = false;
  let needsToken = false;
  let written: HeldList | null;
  try {
    written = await changeHeld(writes, (list) => {
      gone = undefined;
      const entry = list.tickets.find((each) => each.key === key);
      if (!entry) return null;
      if (entry.released !== undefined) {
        already = true;
        return null;
      }
      // It waits for a person's Claude token: starting it anyway would only hold it again.
      if (entry.turn === "token") {
        needsToken = true;
        return null;
      }
      const blockers = entry.blockers.map((b) => b.key);
      entry.released = {
        at: new Date(deps.now()).toISOString(),
        why:
          blockers.length > 0
            ? `It did not wait for ${listed(blockers)}`
            : entry.batch !== undefined && entry.due === undefined
              ? "It did not wait for Autopilot to work out the order of the tickets sent with it"
              : "Nothing blocked it any more",
        by: login,
        claim: randomUUID(),
      };
      // Where the run calls back: this copy's own address, when it knows it.
      if (baseUrl) entry.start = { ...entry.start, baseUrl };
      entry.turn = null;
      gone = { ...entry };
      return list;
    });
  } catch (error) {
    deps.recent.note(where, `the record could not be changed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (already) return json(200, { ok: true, already: true });
  if (needsToken) return json(409, { error: "it waits for a Claude token" });
  if (written === null || !gone) return json(404, { error: "the ticket is not held" });
  const started = await handOn(deps, writes, [gone], where);
  if (started.length === 0) return json(502, { error: "upstream", connector: "AWS" });
  deps.recent.note(where, `${login} started ${key} anyway`);
  return json(200, { ok: true });
}

/**
 * Home with its held tickets: each one shows as held (Queued, with what it waits for), and makes
 * no card in Needs you: there is nothing for a person to do. A run that goes is shown as going.
 */
export function withHeld<T extends HomeScreen>(home: T, entries: readonly HeldEntry[], batches: readonly Batch[] | null = null): T {
  const words = heldWords(entries, [], batches);
  if (words.size === 0) return home;
  const tickets = home.tickets.map((row): TicketRow => {
    const word = words.get(row.key);
    return word && row.status !== "agent_working" ? { ...row, status: "queued", actor: "agent", held: word } : row;
  });
  const held = new Set(tickets.filter((row) => row.held).map((row) => row.key));
  if (held.size === 0) return home;
  const gates = home.gates.filter((gate) => !held.has(gate.ticketKey));
  const cards = home.cards ? { ...home.cards } : undefined;
  if (cards) for (const gate of home.gates) if (held.has(gate.ticketKey)) delete cards[gate.id];
  return {
    ...home,
    tickets,
    gates,
    ...(cards ? { cards } : {}),
    pipeline: STATUS_ORDER.map((status) => ({ status, count: tickets.filter((row) => row.status === status).length })),
  };
}
