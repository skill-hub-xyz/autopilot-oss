/**
 * The Queue (Development) and the waits a person sets in Autopilot: which ticket starts after
 * which. Browser-safe: types only.
 */
import type { RepoKey, SetAsideWait, WaitFrom } from "../web";

/**
 * Where a ticket in the Queue stands, in the app's own words: held (waiting for tickets to
 * merge), its turn (nothing holds it but a free slot, a resume or its person's Claude token),
 * working, needs a person, ready to merge, merged, done (closed in Linear without a merge, or
 * cancelled), not sent (a ticket one waits for that Autopilot has not been given), and ordering
 * (sent with others to "Let Autopilot decide", while Autopilot works out their order).
 */
export type QueueStands = "held" | "turn" | "working" | "needs_you" | "ready" | "merged" | "done" | "not_sent" | "ordering";

/** One ticket another ticket starts after, and where that wait was set. */
export interface QueueWait {
  key: string;
  from: WaitFrom;
}

/** One box of the Queue. */
export interface QueueTicket {
  key: string;
  title: string;
  url: string;
  repo: RepoKey | null;
  stands: QueueStands;
  /** A few words after the state: what it waits for, the step it is in, what it needs, its pull request. */
  detail: string;
  /** The tickets it starts after, each once (a block in Linear and a wait set here on one ticket count once). */
  after: QueueWait[];
  /** Blocks in Linear it does not wait for, as a person said here. */
  setAside: SetAsideWait[];
  /** It has not started, so its waits may change and it may be started anyway. */
  canChange: boolean;
  /** It waits for others that wait for it: none of them starts by itself. */
  circle: boolean;
}

/**
 * Tickets sent together with "Let Autopilot decide" (a batch): one short task reads them, the
 * code and the tickets in flight, and Autopilot keeps the waits it finds. Working: none has
 * started. Ordered: the waits are kept, and those nothing holds start. Failed: none has started,
 * and nothing starts by itself.
 */
export interface QueueOrdering {
  /** The batch's id: what Try again and Start them together name, and what a dismissed line is remembered by. */
  id: string;
  /** Its tickets, in the order they were sent. */
  keys: string[];
  state: "working" | "ordered" | "failed";
  /** Who sent them, by login, and when (ISO 8601). */
  by: string;
  sentAt: string;
  /** Ordered: how many of them started, and how many wait for a merge. */
  started?: number;
  waiting?: number;
  /** Failed: why, in plain words. */
  why?: string;
  /** Whether the person looking may Try again and Start them together: it is theirs, or they are an admin. */
  canAct: boolean;
}

/** GET /api/queue: every ticket waiting to start, every ticket one of them waits for, the runs going, and the pull requests to merge. */
export interface QueuePage {
  tickets: QueueTicket[];
  /** Tickets sent together whose order Autopilot works out, could not, or worked out within the day. Left out when none. */
  orderings?: QueueOrdering[];
  generatedAt: string;
}

/** POST /api/queue/batches: the batch made, for each Send of its tickets to name. */
export interface BatchMade {
  id: string;
}

/**
 * POST /api/queue/batches/:id: `sent` (the page sent every ticket it could: the order is worked
 * out now), `again` (a new check after one failed), or `together` (the tickets start as if sent
 * Together; an answer that comes later is ignored).
 */
export type BatchAct = "sent" | "again" | "together";

/** What an act answers. `left`: tickets of the batch the person may not start, which stay as they are. */
export interface BatchActed {
  ok: true;
  left?: string[];
}

/** A ticket a wait may name, as the picker lists it: GET /api/queue/candidates?for=KEY. */
export interface WaitCandidate {
  key: string;
  title: string;
  repo: RepoKey | null;
  /** Where it stands, in the app's words: "Agent working", "Held", "Ready to merge", "Not sent". */
  state: string;
  /** Why it cannot be picked for this ticket; left out when it can. */
  refused?: string;
}

/** GET /api/queue/candidates */
export interface WaitCandidates {
  tickets: WaitCandidate[];
  generatedAt: string;
}

/**
 * POST /api/features/:key/waits: one change to what a ticket that has not started waits for.
 * `add` and `remove` are Autopilot's own waits; `setAside` tells it not to wait for a block in
 * Linear, and `takeBack` to wait for it again. Nothing is written to Linear.
 */
export type WaitChange = { add: string } | { remove: string } | { setAside: string } | { takeBack: string };

/** What a change answers. `letGo`: nothing it waits for is left unfinished, so it starts by itself within a minute. */
export interface WaitChanged {
  ok: true;
  letGo?: true;
}

/** The most tickets a Send may name for its ticket to start after, and the most a sheet sends in one go. */
export const MAX_WAITS = 20;
