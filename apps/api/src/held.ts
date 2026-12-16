import { randomUUID } from "node:crypto";
import { STATUS_ORDER, TRIGGER_LABEL, isRecord, type HeldBlocker, type HeldWord, type HomeScreen, type TicketRow } from "@autopilot/core";
import type { BlockingIssue, LinearIssue } from "@autopilot/connectors/linear";
import { firstOpenPart, readChain } from "./chain";
import { safeReason } from "./errors";
import { askGitHub, pullKey, questionsIn, readPullLink, type PullAsk } from "./home";
import { json, type HttpResponse } from "./http";
import { NOTE_MARKER, readNotes } from "./messages";
import type { Deps, NextJob, StartJob } from "./ports";
import { moveStamp } from "./stamp";
import { readPause } from "./store";
import type { TaggedObjects } from "./web/ops/port";
import { runLimit } from "./web/settings/runs-at-once";
import { readyForToken } from "./web/team/claude-token";

/**
 * Tickets Autopilot holds because Linear has them as blocked by other tickets.
 *
 * A ticket that needs another ticket's change (its tables, its endpoint) cannot be done before
 * that change is in. Linear says so with a "blocked by" relation. Before any run starts on a
 * ticket, by its label, Send, Create and start, Try again or the next part of a plan, the tickets
 * that block it are read (holdIfBlocked). While one of them is not finished, no run starts: the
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
 * (its blockers merged, were cancelled, or a person took the block off in Linear): it starts by
 * itself, once, and says why on the ticket ("Started by itself: ENG-633 merged."). While
 * Autopilot is paused, or every agent slot is in use, it waits its turn and starts when it can.
 * A block added in Linear while it is held holds it on that one too.
 *
 * Tickets that block one another in a circle never start by themselves: each shows the circle,
 * and a person starts one of them anyway (startAnyway). A person may do that for any held ticket.
 *
 * A run already going is never stopped by a block, and neither is one that goes on: a run AWS
 * lost that starts again (restart.ts), or a session that picks up with a person's answers.
 *
 * The record is one object in the bucket, config/held.json, changed only by conditional writes:
 * whoever lets a ticket go writes that first, and only the copy of the function whose write
 * lands hands the run on. So two copies of the function never start a held ticket twice. Without
 * the bucket, or when Linear cannot say what blocks a ticket, nothing is held: the run starts as
 * it did before.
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
  /** What held it when last looked at. */
  blockers: (HeldBlocker & { id: string })[];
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
}

/** Whose Claude token a held ticket waits for: by GitHub id, with their login to say it. */
export interface TokenWait {
  person: number;
  login: string | null;
}

interface HeldList {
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

function blockerOf(value: unknown): (HeldBlocker & { id: string }) | null {
  if (!isRecord(value) || !str(value.id) || !str(value.key) || !str(value.title) || !str(value.url)) return null;
  if (value.waits !== "merge" && value.waits !== "done") return null;
  return { id: value.id, key: value.key, title: value.title, url: value.url, waits: value.waits };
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
  };
}

/** The record as it is in the bucket. An entry that cannot be read is left out. */
export function heldListOf(value: unknown): HeldList {
  if (!isRecord(value) || !Array.isArray(value.tickets)) return { ...EMPTY, tickets: [] };
  return { v: 1, tickets: value.tickets.map(entryOf).filter((entry) => entry !== null) };
}

const writesOf = (deps: Deps): TaggedObjects | null => deps.ui?.ops?.writes ?? null;

async function readTagged(writes: TaggedObjects): Promise<{ list: HeldList; etag: string | null }> {
  const got = await writes.getJsonTagged(HELD_KEY);
  return got ? { list: heldListOf(got.value), etag: got.etag } : { list: { ...EMPTY, tickets: [] }, etag: null };
}

/**
 * Changes the record: `change` is given it as it is now and answers it as it should be, or null
 * to leave it. Another copy that wrote in between makes it read and change again. Null when it
 * was left, or another copy kept writing; the record as written otherwise.
 */
async function changeHeld(writes: TaggedObjects, change: (list: HeldList) => HeldList | null): Promise<HeldList | null> {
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
  holding: (HeldBlocker & { id: string })[];
  /** Why each of the others no longer does, by ticket id. */
  over: Map<string, string>;
}

/**
 * The tickets that block one ticket and where each stands. A blocker that cannot be looked at
 * (Linear or GitHub does not answer) holds it: the tick looks again within a minute. Throws when
 * Linear cannot say what blocks it.
 */
async function blockingOf(
  issueId: string,
  deps: Deps,
  relations?: readonly BlockingIssue[],
  fates: Map<string, Promise<Fate>> = new Map(),
): Promise<Blocking> {
  const blockers = relations ?? (await (await deps.linear()).blockedBy(issueId));
  const holding: Blocking["holding"] = [];
  const over = new Map<string, string>();
  for (const blocker of blockers) {
    if (blocker.id === issueId) continue;
    // A blocker of several held tickets is looked at once a tick.
    let fated = fates.get(blocker.id);
    if (!fated) {
      fated = fateOf(blocker, deps).catch((error: unknown): Fate => {
        deps.recent.note("held tickets", `${blocker.identifier} could not be looked at: ${safeReason(error)}`);
        return { holds: true, waits: "merge" };
      });
      fates.set(blocker.id, fated);
    }
    const fate = await fated;
    if (fate.holds) {
      holding.push({ id: blocker.id, key: blocker.identifier, title: blocker.title, url: blocker.url, waits: fate.waits });
    } else {
      over.set(blocker.id, FATE_WORDS[fate.why](blocker.identifier));
    }
  }
  return { holding, over };
}

/** "ENG-633", "ENG-633 and ENG-640", "ENG-633, ENG-640 and ENG-641". */
export function listed(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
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
    `${NOTE_MARKER} is holding this ticket: Linear has it as blocked by ${listed(blockers.map((b) => b.key))}. It waits for ${waits.join(", and for ")}.`,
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

/** What the screens show of each held ticket, by key. A ticket that was let go is not held. */
export function heldWords(entries: readonly HeldEntry[]): Map<string, HeldWord> {
  const circles = circlesOf(entries);
  return new Map(
    entries
      .filter((entry) => entry.released === undefined)
      .map((entry) => [
        entry.key,
        {
          blockers: entry.blockers.map(({ key, title, url, waits }) => ({ key, title, url, waits })),
          circle: circles.get(entry.key) ?? null,
          turn: entry.turn,
          ...(entry.turn === "token" && entry.token ? { token: { login: entry.token.login } } : {}),
          since: entry.since,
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
        .filter((entry) => !waitsNow(entry))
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
          looked.set(entry.issueId, { blocking: await blockingOf(entry.issueId, deps, ticket.blockers, fates) });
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
        const seen = looked.get(entry.issueId);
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
          const { cleared: _cleared, clearedBy: _clearedBy, token: _token, ...rest } = entry;
          const next = after({ ...rest, blockers: holding, turn: null });
          if (waitsTurn(entry)) again.push(next);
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
        const reasons = seen ? entry.blockers.map((b) => seen.blocking.over.get(b.id) ?? `the block by ${b.key} was removed`) : [];
        const why =
          entry.turn === "token"
            ? `${entry.token?.login ?? "its person"} has a Claude token now`
            : (entry.cleared ?? (reasons.length > 0 ? listed(reasons) : "nothing blocks it any more"));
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
        why: blockers.length > 0 ? `It did not wait for ${listed(blockers)}` : "Nothing blocked it any more",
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
export function withHeld<T extends HomeScreen>(home: T, entries: readonly HeldEntry[]): T {
  const words = heldWords(entries);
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
