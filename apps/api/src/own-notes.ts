import { randomUUID } from "node:crypto";
import type { BoardIssue, BoardNote, LinearComment } from "@autopilot/connectors/linear";
import { refusedByLinear } from "@autopilot/connectors/linear";
import { HttpError } from "@autopilot/connectors/http";
import { safeReason } from "./errors";
import { autopilotWrote } from "./messages";
import type { LinearPort } from "./ports";
import type { Recent } from "./recent";
import type { FeatureComment, FeatureLinear } from "./web/development/linear";

/**
 * Autopilot's own record of what it writes on a ticket: each of its notes, and each post a person
 * makes from the web app. It is kept in Autopilot's storage (the bucket, or the volume), one
 * record a ticket, by Linear's id for the ticket, and it is what Autopilot reads to know where a
 * ticket stands. ("Ledger" is the ticket's history in history.ts: this is another record.)
 *
 * From Linear, Autopilot reads the ticket itself and what people write on it. Its own notes it
 * reads from here: a note on the ticket that is not in this record, such as one another install
 * of Autopilot wrote with the same key, or one edited or deleted in Linear, changes nothing.
 *
 * Writing: the note goes into the record first, then to Linear, under the same id, in the same
 * words and order. One Linear does not take is left pending, and the ticket goes on the list of
 * those with notes to post (config/notes/unposted.json): the tick posts them, in order, each
 * once. Where the ticket stands moves either way. Linear keeps one comment per id, so a note sent
 * again is never there twice; one Linear would only take under its own id is found again, when
 * sent again, by its words among the account's comments since it was kept (LinearClient.postNote).
 * A note Linear says no to is tried again for an hour, as a no may
 * pass, and then marked refused; one that has a short form (a plan's, refused for being too long)
 * is posted in its short form at the first no, and the record keeps the whole.
 *
 * The first time a ticket's record is touched, it is made from the ticket's notes in Linear: those
 * the key's account wrote that are Autopilot's writing, made before the cut-over (two minutes
 * after config/notes/since.json, when the first note was kept), or that the record already names
 * by id. A note named in the record that Linear does not have is void: Linear did not take it, and
 * it was not counted then. After the cut-over, only Autopilot's own ids count: another install's
 * notes never come in.
 *
 * A record that cannot be read or written fails what asked for it (a page says the storage could
 * not be reached): it never falls back to Linear's notes.
 */

export const SINCE_KEY = "config/notes/since.json";
export const UNPOSTED_KEY = "config/notes/unposted.json";

/** Where a ticket's record is kept. Null for an id that is not one of Linear's. */
export function ownNotesKey(issueId: string): string | null {
  return ISSUE_ID.test(issueId) ? `config/notes/tickets/${issueId}.json` : null;
}

/** An id Linear's tickets have: a UUID. Nothing a key could not hold. */
const ISSUE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** A ticket's key, such as ENG-42: never a record's name, so a ticket is never kept twice. */
const TICKET_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** After the first note was kept, how long notes in Linear still count as the record's: a copy of the version before may still be writing. */
export const CUT_OVER_MS = 2 * 60_000;

/** A record is read whole, up to this. Notes are short; a plan is the longest of them. */
const COPY_MAX_BYTES = 8_000_000;

/** Conditional writes made over a record that changed meanwhile, before giving up. */
const TRIES = 8;

/** Before each write tried again, a wait of up to this, times the tries so far, picked at random. */
const AGAIN_MS = 20;

/** How long one post to Linear may take, its look-up by id included. */
const POST_MS = 5_000;

/**
 * A note Linear said no to is tried again by the tick until it is this old: a no may pass, as an
 * error of Linear's own reads as one. Then the no is final, and the note is marked refused.
 */
export const REFUSED_AFTER_MS = 60 * 60_000;

/**
 * How long a write spends posting, the new note and any still pending before it, in all. What is
 * left waits for the tick: a backlog never holds the run or the page that wrote.
 */
export const WRITE_MS = 10_000;

/** A pending note older than this, seen by a read, puts its ticket on the list: its writer may have stopped. */
const PENDING_LISTED_MS = 60_000;

/** The tick's part: at most this many tickets, within this long. */
const MIRROR_TICKETS = 10;
const MIRROR_MS = 20_000;

/** Records read at once, and tickets made from Linear at once, for a page of many tickets. */
const READ_AT_ONCE = 8;
const IMPORT_AT_ONCE = 6;

/**
 * How long a page of many tickets spends making records from Linear for those that have none. The
 * rest show, this once, the notes that came with the page as the record would be made of them,
 * and are made on the next.
 */
export const IMPORT_MS = 20_000;

/** In a short form, where Linear's reason goes. */
export const REFUSAL_SLOT = "{{linear-refusal}}";

/** One note or post, as Autopilot wrote it. */
export interface OwnNote {
  /** Autopilot's id for it: the id of its comment in Linear. A note from before the record began has Linear's. */
  id: string;
  /** When it was kept: never before the entry above it. */
  at: string;
  body: string;
  /** When Linear took it. Left out, and neither refused nor void: still to post. */
  posted?: string;
  /** Linear's id for the comment, when Linear would not take Autopilot's. */
  linearId?: string;
  /** Linear took it in its short form: the record has the whole. */
  shortened?: true;
  /** The short form to post when Linear refuses it for being too long, its reason at REFUSAL_SLOT. */
  short?: string;
  /** When Linear refused it for good, and why. It stays the record's: it was written. */
  refused?: string;
  /** Written before the record was made from Linear, which could not be read then: it stands whatever Linear has. */
  early?: true;
  /** Not written: Linear did not take it when that was what counted. Never read. */
  void?: string;
  reason?: string;
}

export interface OwnNotesCopy {
  v: 1;
  issueId: string;
  /** Made from Linear's notes once: every read after that is the record's alone. */
  imported: boolean;
  entries: OwnNote[];
}

/** The storage's reads and conditional writes, as the record needs them. ObjectStore and FileStore have them. */
export interface CopyObjects {
  getJsonTagged(key: string, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<{ value: unknown; etag: string } | null>;
  putJsonIf(
    key: string,
    value: unknown,
    condition: { ifNoneMatch: "*" } | { ifMatch: string },
    options?: { signal?: AbortSignal },
  ): Promise<string | null>;
}

/** The record could not be read or written: the storage's failure, not Linear's. */
export class CopyUnreadable extends Error {
  constructor(override readonly cause: unknown) {
    super(`Autopilot's record of its notes could not be read or written: ${safeReason(cause)}`);
    this.name = "CopyUnreadable";
  }
}

export interface OwnNotes {
  /** The ticket's notes and posts, oldest first, void ones left out. Made from Linear the first time. */
  read(issueId: string): Promise<OwnNote[]>;
  /**
   * Many tickets' notes at once, each with the notes Linear gave with the page. With `make`, those
   * with no record yet are made from Linear a few at a time while `importMs` lasts. One not made
   * (past that, without `make`, or when Linear could not be read for it) has, this once, the notes
   * Linear gave as its record would be made of them: written before the cut-over, or named by its
   * entries. Nothing is written for it.
   */
  readMany(issues: readonly { id: string; notes: readonly BoardNote[] }[], make: boolean): Promise<Map<string, OwnNote[]>>;
  /** Writes a note: into the record, then to Linear. Throws only when the record cannot be written. */
  write(issueId: string, note: { id: string; body: string; short?: string }): Promise<void>;
  /** The tick's part: posts the notes Linear has not taken, in order. Says what it did; empty when nothing. */
  mirror(): Promise<string>;
}

export interface OwnNotesDeps {
  now(): number;
  recent: Recent;
  /** Linear's own port, under the record: what the record is made from and posted to. */
  linear(): Promise<LinearPort>;
}

/** A record as it was last read or written, and its version. Null etag: not there. */
interface Kept {
  key: string;
  copy: OwnNotesCopy;
  etag: string | null;
}

/** The record, for one process: it learns once when it began. */
export function ownNotes(objects: CopyObjects, deps: OwnNotesDeps, options: { importMs?: () => number; writeMs?: () => number } = {}): OwnNotes {
  let since: Promise<number> | null = null;
  /** Tickets this process put on the list of those with notes to post. */
  const listed = new Set<string>();
  /** Tickets named by their key, and their ids. */
  const ids = new Map<string, string>();
  const iso = () => new Date(deps.now()).toISOString();

  const store = {
    async get(key: string): Promise<{ value: unknown; etag: string } | null> {
      try {
        return await objects.getJsonTagged(key, { maxBytes: COPY_MAX_BYTES });
      } catch (error) {
        throw new CopyUnreadable(error);
      }
    },
    async put(key: string, value: unknown, etag: string | null): Promise<string | null> {
      try {
        return await objects.putJsonIf(key, value, etag === null ? { ifNoneMatch: "*" } : { ifMatch: etag });
      } catch (error) {
        throw new CopyUnreadable(error);
      }
    },
  };

  /** When the first note was kept. Written once, by whoever finds it missing first. */
  function began(): Promise<number> {
    since ??= (async () => {
      let there = await store.get(SINCE_KEY);
      if (there === null && (await store.put(SINCE_KEY, { v: 1, at: iso() }, null)) === null) there = await store.get(SINCE_KEY);
      return timeOf(there?.value) ?? deps.now();
    })().catch((error: unknown) => {
      since = null;
      throw error;
    });
    return since;
  }

  /** The cut-over, as far as it is known, writing nothing: none yet when no note was ever kept. */
  async function cutKnown(): Promise<number> {
    if (since) return (await since) + CUT_OVER_MS;
    const there = await store.get(SINCE_KEY);
    const at = timeOf(there?.value);
    return at === null ? Number.POSITIVE_INFINITY : at + CUT_OVER_MS;
  }

  /** A record not made yet, as it would be made of the notes Linear gave: in memory, never written. */
  function asMadeOf(kept: Kept, theirs: readonly BoardNote[], cut: number): OwnNote[] {
    return live({ ...kept.copy, entries: madeFrom(kept.copy.entries, theirs, cut, iso()) });
  }

  /** The ticket's id, for one given by its key: looked up once, and noted, so that the caller is put right. */
  async function idOf(issueId: string): Promise<string> {
    if (!TICKET_KEY.test(issueId)) return issueId;
    const known = ids.get(issueId);
    if (known) return known;
    const issue = await (await deps.linear()).getIssue(issueId);
    if (!issue) throw new Error(`Linear has no ticket ${issueId}`);
    deps.recent.note("own notes", `${issueId} was given in place of its id: its notes are kept under the id`);
    ids.set(issueId, issue.id);
    return issue.id;
  }

  async function readKept(issueId: string): Promise<Kept> {
    const key = ownNotesKey(issueId);
    if (!key) throw new CopyUnreadable(new Error("not a ticket's id"));
    const read = await store.get(key);
    if (read === null) return { key, copy: fresh(issueId), etag: null };
    const copy = readCopy(read.value);
    if (!copy) throw new CopyUnreadable(new Error("the record is not one this version reads"));
    return { key, copy, etag: read.etag };
  }

  /** The record made from Linear's notes, written; or the one another writer made meanwhile. */
  async function imported(issueId: string, first: Kept): Promise<Kept> {
    const cut = (await began()) + CUT_OVER_MS;
    const linear = await deps.linear();
    const theirs = linear.ownComments ? ((await linear.ownComments(issueId)) ?? []) : [];
    let kept = first;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      await waitBefore(attempt);
      if (attempt > 0) kept = await readKept(issueId);
      if (kept.copy.imported) return kept;
      const copy: OwnNotesCopy = { v: 1, issueId, imported: true, entries: madeFrom(kept.copy.entries, theirs, cut, iso()) };
      const etag = await store.put(kept.key, copy, kept.etag);
      if (etag !== null) return { key: kept.key, copy, etag };
    }
    throw new CopyUnreadable(new Error("the record kept changing"));
  }

  /** The ticket's record, made first when it has not been. */
  async function touch(issueId: string): Promise<Kept> {
    const kept = await readKept(issueId);
    const ready = kept.copy.imported ? kept : await imported(issueId, kept);
    await listIfStuck(issueId, ready.copy);
    return ready;
  }

  async function listIfStuck(issueId: string, copy: OwnNotesCopy): Promise<void> {
    if (listed.has(issueId)) return;
    const stuck = copy.entries.some((entry) => pending(entry) && deps.now() - Date.parse(entry.at) > PENDING_LISTED_MS);
    if (stuck) await list(issueId);
  }

  /** Puts a ticket on the list of those with notes to post. Never throws: the tick also finds it by a read. */
  async function list(issueId: string): Promise<void> {
    try {
      for (let attempt = 0; attempt < TRIES; attempt++) {
        await waitBefore(attempt);
        const read = await store.get(UNPOSTED_KEY);
        const tickets = ticketsOf(read?.value);
        if (issueId in tickets) break;
        if ((await store.put(UNPOSTED_KEY, { v: 1, tickets: { ...tickets, [issueId]: iso() } }, read?.etag ?? null)) !== null) break;
      }
      listed.add(issueId);
    } catch (error) {
      deps.recent.note("own notes", `${shown(issueId)} could not be put on the list of notes to post: ${safeReason(error)}`);
    }
  }

  /** Changes one entry over the version kept; when that changed, over the record as it is now. */
  async function mark(issueId: string, kept: Kept, id: string, change: (entry: OwnNote) => OwnNote): Promise<Kept> {
    let now = kept;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      await waitBefore(attempt);
      if (attempt > 0) now = await readKept(issueId);
      const entry = now.copy.entries.find((each) => each.id === id);
      if (!entry || !pending(entry)) return now;
      const copy: OwnNotesCopy = { ...now.copy, entries: now.copy.entries.map((each) => (each === entry ? change(entry) : each)) };
      const etag = await store.put(now.key, copy, now.etag);
      if (etag !== null) return { key: now.key, copy, etag };
    }
    throw new CopyUnreadable(new Error("the record kept changing"));
  }

  /**
   * Posts the ticket's pending notes to Linear, oldest first, each under its id, and marks each.
   * Stops at the first Linear does not take for now, and at `until`: the ones left wait for the
   * tick, so Linear's order is the record's. True when none is left. Never throws.
   */
  async function post(issueId: string, from: Kept, until: number): Promise<boolean> {
    let kept = from;
    const left = () => Math.min(POST_MS, until - Date.now());
    try {
      const linear = await deps.linear();
      for (;;) {
        const entry = kept.copy.entries.find(pending);
        if (!entry) return true;
        if (left() <= 0) {
          await list(issueId);
          return false;
        }
        let change: (entry: OwnNote) => OwnNote;
        try {
          const linearId = await within(left(), () => postTo(linear, issueId, entry.id, entry.body, entry.at));
          change = (each) => posted(each, iso(), linearId);
        } catch (error) {
          // A no may pass (an error of Linear's own reads as one), so the tick tries the note
          // again: the no is final once the note is REFUSED_AFTER_MS old. A short form is given at once.
          const old = deps.now() - Date.parse(entry.at) >= REFUSED_AFTER_MS;
          if (!forGood(error) || (entry.short === undefined && !old)) {
            await list(issueId);
            return false;
          }
          change = (each) => refused(each, iso(), safeReason(error));
          if (entry.short !== undefined) {
            try {
              const reason = safeReason(error).replace(/\s+/g, " ");
              const linearId = await within(Math.max(left(), 1), () => postTo(linear, issueId, entry.id, entry.short!.replace(REFUSAL_SLOT, reason), entry.at));
              change = (each) => ({ ...posted(each, iso(), linearId), shortened: true });
            } catch (second) {
              if (!forGood(second) || !old) {
                await list(issueId);
                return false;
              }
            }
          }
        }
        kept = await mark(issueId, kept, entry.id, change);
        const now = kept.copy.entries.find((each) => each.id === entry.id);
        if (now?.refused) deps.recent.note("own notes", `Linear refused a note on ${shown(issueId)} for good: ${now.reason ?? ""}`);
      }
    } catch (error) {
      deps.recent.note("own notes", `The notes on ${shown(issueId)} could not be posted to Linear yet: ${safeReason(error)}`);
      await list(issueId);
      return false;
    }
  }

  async function liveOf(issueId: string): Promise<OwnNote[]> {
    return live((await touch(await idOf(issueId))).copy);
  }

  return {
    read: liveOf,

    async readMany(issues, make) {
      const answers = new Map<string, OwnNote[]>();
      const unmade: { id: string; kept: Kept; theirs: readonly BoardNote[] }[] = [];
      await inTurns(issues, READ_AT_ONCE, async ({ id, notes: theirs }) => {
        const kept = await readKept(id);
        if (kept.copy.imported) {
          if (make) await listIfStuck(id, kept.copy);
          answers.set(id, live(kept.copy));
        } else unmade.push({ id, kept, theirs });
      });
      if (unmade.length === 0) return answers;
      const until = Date.now() + (options.importMs?.() ?? IMPORT_MS);
      let failed: unknown = null;
      if (make) {
        await inTurns(unmade, IMPORT_AT_ONCE, async ({ id, kept }) => {
          if (Date.now() >= until || failed !== null) return;
          try {
            answers.set(id, live((await imported(id, kept)).copy));
          } catch (error) {
            // The storage failing fails the page. Linear failing for one ticket leaves it as below, this once.
            if (error instanceof CopyUnreadable) failed = error;
            else deps.recent.note("own notes", `${shown(id)}'s notes could not be read from Linear to begin its record: ${safeReason(error)}`);
          }
        });
        if (failed !== null) throw failed;
      }
      const cut = make ? (await began()) + CUT_OVER_MS : await cutKnown();
      for (const { id, kept, theirs } of unmade) if (!answers.has(id)) answers.set(id, asMadeOf(kept, theirs, cut));
      return answers;
    },

    async write(issueId, note) {
      const id = await idOf(issueId);
      // A record Linear cannot be read to make still takes the note: it stands, whatever Linear has when the record is made.
      const ready = () =>
        touch(id).catch(async (error: unknown) => {
          if (error instanceof CopyUnreadable) throw error;
          return await readKept(id);
        });
      let kept = await ready();
      for (let attempt = 0; ; attempt++) {
        if (attempt >= TRIES) throw new CopyUnreadable(new Error("the record kept changing"));
        await waitBefore(attempt);
        if (attempt > 0) kept = await ready();
        // A post sent again is there once.
        if (kept.copy.entries.some((entry) => entry.id === note.id)) break;
        const last = kept.copy.entries[kept.copy.entries.length - 1];
        const entry: OwnNote = {
          id: note.id,
          at: latest(iso(), last?.at ?? null),
          body: note.body,
          ...(note.short !== undefined ? { short: note.short } : {}),
          ...(kept.copy.imported ? {} : { early: true as const }),
        };
        const copy: OwnNotesCopy = { ...kept.copy, entries: [...kept.copy.entries, entry] };
        const etag = await store.put(kept.key, copy, kept.etag);
        if (etag !== null) {
          kept = { key: kept.key, copy, etag };
          break;
        }
      }
      await post(id, kept, Date.now() + (options.writeMs?.() ?? WRITE_MS));
    },

    async mirror() {
      let read;
      try {
        read = await store.get(UNPOSTED_KEY);
      } catch (error) {
        deps.recent.note("own notes", `The list of notes to post could not be read: ${safeReason(error)}`);
        return "";
      }
      const tickets = ticketsOf(read?.value);
      const waiting = Object.entries(tickets)
        .sort((a, b) => a[1].localeCompare(b[1]))
        .slice(0, MIRROR_TICKETS)
        .map(([id]) => id);
      if (waiting.length === 0) return "";
      const until = Date.now() + MIRROR_MS;
      const done: string[] = [];
      const stuck: string[] = [];
      for (const id of waiting) {
        if (Date.now() >= until) break;
        try {
          (await post(id, await readKept(id), until) ? done : stuck).push(id);
        } catch (error) {
          stuck.push(id);
          deps.recent.note("own notes", `The notes on ${shown(id)} could not be read to post: ${safeReason(error)}`);
        }
      }
      if (done.length > 0 || stuck.length > 0) await relist(done, stuck);
      return `${done.length} of ${Object.keys(tickets).length} ticket(s) with notes to post now posted`;
    },
  };

  /**
   * Takes tickets whose notes are all posted off the list, and puts those tried and still not
   * posted at its back: the oldest few are tried each tick, so stuck ones never keep another waiting.
   *
   * A note kept on a ticket while it was being taken off, which Linear did not take, found the
   * ticket still listed, and left it so. So each ticket taken off is read again once the list is
   * written, and put back when a note of it waits: a note kept after that read lists its ticket
   * itself. Either way, a ticket with a note waiting is on the list.
   */
  async function relist(done: readonly string[], stuck: readonly string[]): Promise<void> {
    let off = false;
    try {
      for (let attempt = 0; attempt < TRIES && !off; attempt++) {
        await waitBefore(attempt);
        const read = await store.get(UNPOSTED_KEY);
        if (read === null) return;
        const tickets = { ...ticketsOf(read.value) };
        for (const id of done) {
          delete tickets[id];
          listed.delete(id);
        }
        for (const id of stuck) {
          if (!(id in tickets)) continue;
          // Last in the list as well as latest: equal times keep the list's order.
          delete tickets[id];
          tickets[id] = iso();
        }
        off = (await store.put(UNPOSTED_KEY, { v: 1, tickets }, read.etag)) !== null;
      }
    } catch (error) {
      deps.recent.note("own notes", `The list of notes to post could not be written: ${safeReason(error)}`);
    }
    if (!off) return;
    for (const id of done) {
      // A record that cannot be read may have one waiting: listed again, the next tick reads it.
      const waits = await readKept(id).then(
        (kept) => kept.copy.entries.some(pending),
        () => true,
      );
      if (waits) await list(id);
    }
  }
}

/** Linear's port, with Autopilot's own notes read from and written to the record. Everything else is Linear's, as it is. */
export function keepingNotes(linear: LinearPort, notes: OwnNotes): LinearPort {
  const own: Partial<LinearPort> = {
    async createComment(issueId, body, options) {
      await notes.write(issueId, { id: randomUUID(), body, ...(options?.short !== undefined ? { short: options.short } : {}) });
    },
    async commentBodies(issueId) {
      return (await notes.read(issueId)).map((entry) => entry.body);
    },
    async notes(issueId, marker) {
      return asNotes(await notes.read(issueId), marker);
    },
    async comments(issueId) {
      const [theirs, ours] = await Promise.all([linear.comments(issueId), notes.read(issueId)]);
      return byTime<LinearComment>([
        ...theirs.filter((comment) => !isOurs(comment.id, comment.body, comment.mine, ours)),
        ...ours.map((entry) => ({ id: entry.id, body: entry.body, createdAt: entry.at, mine: true })),
      ]);
    },
    async board(input) {
      // Asked for no notes, none are read: Linear is asked for one, as it may not take none.
      const issues = await linear.board({ ...input, notes: Math.max(1, input.notes) });
      if (input.notes <= 0) return issues.map((issue) => ({ ...issue, notes: [] }));
      const kept = await notes.readMany(issues, true);
      return issues.map((issue) => withNotes(issue, kept.get(issue.id) ?? [], input.marker, input.notes));
    },
  };
  if (linear.pastTickets) {
    const past = linear.pastTickets.bind(linear);
    // Insights' fill of the past: never makes a record, as it reads many old tickets once.
    own.pastTickets = async (input) => {
      const page = await past(input);
      const kept = await notes.readMany(page.issues, false);
      return { issues: page.issues.map((issue) => withNotes(issue, kept.get(issue.id) ?? [], input.marker, input.notes)), next: page.next };
    };
  }
  return new Proxy(linear, {
    get: (target, name, receiver) => (typeof name === "string" && name in own ? own[name as keyof LinearPort] : Reflect.get(target, name, receiver)),
  });
}

/** The web app's Linear, with Autopilot's own notes and posts read from and written to the record. */
export function keepingPosts(linear: FeatureLinear, notes: OwnNotes): FeatureLinear {
  const own: Partial<FeatureLinear> = {
    async feature(key) {
      const issue = await linear.feature(key);
      if (!issue) return null;
      const ours = await notes.read(issue.id);
      const me = issue.comments.find((comment) => comment.user?.me)?.user ?? { name: "Autopilot", avatarUrl: null, me: true };
      return {
        ...issue,
        comments: byTime<FeatureComment>([
          ...issue.comments.filter((comment) => !isOurs(comment.id, comment.body, comment.user?.me === true, ours)),
          ...ours.map((entry) => ({ id: entry.id, body: entry.body, createdAt: entry.at, user: me })),
        ]),
      };
    },
    async comment(id, issueId) {
      if (issueId === undefined) return await linear.comment(id);
      const entry = (await notes.read(issueId)).find((each) => each.id === id);
      return entry ? { issueId, createdAt: entry.at } : null;
    },
    async postComment(issueId, id, body) {
      await notes.write(issueId, { id, body });
    },
  };
  return new Proxy(linear, {
    get: (target, name, receiver) => (typeof name === "string" && name in own ? own[name as keyof FeatureLinear] : Reflect.get(target, name, receiver)),
  });
}

/** What the record is made of the first time: Linear's notes before the cut-over, and those whose ids it names. */
function madeFrom(entries: readonly OwnNote[], theirs: readonly BoardNote[], cut: number, now: string): OwnNote[] {
  const named = new Map<string, OwnNote>();
  for (const entry of entries) {
    named.set(entry.id, entry);
    if (entry.linearId) named.set(entry.linearId, entry);
  }
  const there = new Set<OwnNote>();
  const made: OwnNote[] = [];
  for (const comment of theirs) {
    if (!autopilotWrote(comment.body)) continue;
    const entry = named.get(comment.id);
    if (entry) {
      if (there.has(entry)) continue;
      there.add(entry);
      const { void: _void, reason: _reason, ...rest } = entry;
      made.push({ ...rest, posted: entry.posted ?? comment.createdAt });
    } else if (Date.parse(comment.createdAt) < cut) {
      made.push({ id: comment.id, at: comment.createdAt, body: comment.body, posted: comment.createdAt });
    }
  }
  // Named, and not in Linear: not taken when Linear's word counted. One written while Linear could not be read stands.
  for (const entry of entries) {
    if (there.has(entry)) continue;
    made.push(entry.void || entry.early ? entry : { ...entry, void: now, reason: entry.reason ?? "not in Linear when its record was made" });
  }
  return byTime(made, (entry) => entry.at);
}

/** Its notes, newest `count` of the marker's. */
function withNotes(issue: BoardIssue, kept: readonly OwnNote[], marker: string, count: number): BoardIssue {
  return { ...issue, notes: asNotes(kept, marker).slice(-count) };
}

/**
 * A comment in Linear that the record stands for, and so left out where the record's are put in:
 * one the record names by its id, whatever its words, or Autopilot's writing by the key's account.
 */
function isOurs(id: string, body: string, mine: boolean, ours: readonly OwnNote[]): boolean {
  return (mine && autopilotWrote(body)) || ours.some((entry) => entry.id === id || entry.linearId === id);
}

function asNotes(entries: readonly OwnNote[], marker: string): BoardNote[] {
  return entries.filter((entry) => entry.body.startsWith(marker)).map((entry) => ({ id: entry.id, body: entry.body, createdAt: entry.at }));
}

const pending = (entry: OwnNote) => !entry.posted && !entry.refused && !entry.void;
const live = (copy: OwnNotesCopy) => copy.entries.filter((entry) => !entry.void);
const fresh = (issueId: string): OwnNotesCopy => ({ v: 1, issueId, imported: false, entries: [] });

function posted(entry: OwnNote, at: string, linearId: string | void): OwnNote {
  const { short: _short, ...rest } = entry;
  return { ...rest, posted: at, ...(linearId && linearId !== entry.id ? { linearId } : {}) };
}

function refused(entry: OwnNote, at: string, reason: string): OwnNote {
  return { ...entry, refused: at, reason };
}

/** Linear said no, and saying it again would not help: not its key, not too many requests. */
function forGood(error: unknown): boolean {
  if (!refusedByLinear(error)) return false;
  if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return false;
  const said = error instanceof HttpError ? error.bodySnippet : error instanceof Error ? error.message : "";
  return !/rate.?limit|authenticat|unauthori[sz]ed/i.test(said);
}

/** `since`: when the note was kept. A post Linear took without its id, and the answer lost, is found from then on, not made twice. */
async function postTo(linear: LinearPort, issueId: string, id: string, body: string, since: string): Promise<string> {
  if (linear.postNote) return await linear.postNote(issueId, id, body, since);
  await linear.createComment(issueId, body);
  return id;
}

/** A record this version reads. Null for anything else, which is left as it is. */
export function readCopy(value: unknown): OwnNotesCopy | null {
  if (typeof value !== "object" || value === null) return null;
  const copy = value as Partial<OwnNotesCopy>;
  if (copy.v !== 1 || typeof copy.issueId !== "string" || typeof copy.imported !== "boolean" || !Array.isArray(copy.entries)) return null;
  const good = copy.entries.every(
    (entry: unknown) =>
      typeof entry === "object" && entry !== null && typeof (entry as OwnNote).id === "string" && typeof (entry as OwnNote).at === "string" && typeof (entry as OwnNote).body === "string",
  );
  return good ? (copy as OwnNotesCopy) : null;
}

function ticketsOf(value: unknown): Record<string, string> {
  const tickets = typeof value === "object" && value !== null ? (value as { tickets?: unknown }).tickets : undefined;
  if (typeof tickets !== "object" || tickets === null) return {};
  return Object.fromEntries(Object.entries(tickets).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
}

function timeOf(value: unknown): number | null {
  const at = typeof value === "object" && value !== null ? (value as { at?: unknown }).at : undefined;
  const time = typeof at === "string" ? Date.parse(at) : NaN;
  return Number.isNaN(time) ? null : time;
}

/** The later of two times. */
function latest(at: string, other: string | null): string {
  return other !== null && Date.parse(other) > Date.parse(at) ? other : at;
}

/** In time order; equal times keep the order they came in. */
function byTime<T extends { createdAt: string }>(items: readonly T[]): T[];
function byTime<T>(items: readonly T[], when: (item: T) => string): T[];
function byTime<T>(items: readonly T[], when: (item: T) => string = (item) => (item as { createdAt: string }).createdAt): T[] {
  return items
    .map((item, index) => ({ item, index, at: Date.parse(when(item)) || 0 }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
    .map(({ item }) => item);
}

/** The ticket's id as a line may show it. */
const shown = (issueId: string) => issueId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 40);

const waitBefore = (attempt: number) =>
  attempt === 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, Math.random() * AGAIN_MS * attempt));

/** Runs `work` on each, at most `atOnce` at a time. */
async function inTurns<T>(items: readonly T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const lane = async () => {
    while (next < items.length && failed === null) {
      const item = items[next++]!;
      try {
        await work(item);
      } catch (error) {
        failed ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, lane));
  if (failed !== null) throw failed;
}

/** Runs `work` for at most `ms`: then it fails, whatever it is doing. */
async function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Linear did not answer within ${ms / 1000} s`)), ms);
  });
  const doing = work();
  doing.catch(() => undefined);
  try {
    return await Promise.race([doing, late]);
  } finally {
    clearTimeout(timer);
  }
}
