import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileStore } from "@autopilot/connectors/file-store";
import { HttpError, type FetchLike } from "@autopilot/connectors/http";
import { LinearClient, type BoardNote } from "@autopilot/connectors/linear";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CUT_OVER_MS,
  CopyUnreadable,
  REFUSED_AFTER_MS,
  SINCE_KEY,
  UNPOSTED_KEY,
  keepingNotes,
  keepingPosts,
  ownNotes,
  ownNotesKey,
  readCopy,
  type CopyObjects,
} from "../src/own-notes";
import { autopilotWrote } from "../src/messages";
import type { LinearPort } from "../src/ports";
import { postComment, type PostKind } from "../src/web/development/features";
import { recentDecisions } from "../src/recent";
import { FeatureLinearClient } from "../src/web/development/linear";
import { NOW, taggedObjects } from "./world";

/**
 * Autopilot's own record of its notes (own-notes.ts): what it reads to know where a ticket stands.
 * Linear is given each note in the same words and order, and is its timeline only.
 */

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ap-own-notes-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const TICKET = "0b6c8a1e-5d2f-4c3a-9e7b-1f2d3c4b5a69";
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = NOW - 60 * 60_000;

/** A made-up Linear: the key's own comments by ticket, each under the id it was posted with, once. */
function madeUpLinear() {
  const own = new Map<string, BoardNote[]>();
  const calls: string[] = [];
  const state: { down: Error | null; refuse: ((body: string) => Error | null) | null; downOn: ((issueId: string) => boolean) | null; slowMs: number } = {
    down: null,
    refuse: null,
    downOn: null,
    slowMs: 0,
  };
  const on = (issueId: string) => own.get(issueId) ?? own.set(issueId, []).get(issueId)!;
  const port = {
    getIssue: async (key: string) => {
      calls.push(`issue ${key}`);
      return { id: TICKET, identifier: key, title: "", description: "", url: "", teamKey: "ENG", labels: [] };
    },
    ownComments: async (issueId: string) => {
      calls.push(`own ${issueId}`);
      return structuredClone(own.get(issueId) ?? []);
    },
    postNote: async (issueId: string, id: string, body: string) => {
      calls.push(`post ${id}`);
      if (state.slowMs > 0) await new Promise((resolve) => setTimeout(resolve, state.slowMs));
      if (state.down) throw state.down;
      if (state.downOn?.(issueId)) throw new HttpError("Linear", 503, "unavailable");
      const refused = state.refuse?.(body);
      if (refused) throw refused;
      // As Linear does: one comment per id; the same id again finds it there.
      if (!on(issueId).some((comment) => comment.id === id)) on(issueId).push({ id, body, createdAt: iso(NOW + on(issueId).length * 1_000) });
      return id;
    },
    comments: async (issueId: string) => (own.get(issueId) ?? []).map((comment) => ({ id: comment.id, body: comment.body, createdAt: comment.createdAt, mine: true })),
    commentBodies: async () => {
      throw new Error("read from Linear");
    },
    createComment: async () => {
      throw new Error("written to Linear directly");
    },
  } as unknown as LinearPort;
  return { port, own, calls, state };
}

function scene(store: CopyObjects, linear = madeUpLinear(), now = () => NOW, writeMs?: number) {
  const recent = recentDecisions(now);
  const notes = ownNotes(store, { now, recent, linear: async () => linear.port }, { importMs: () => 50, ...(writeMs !== undefined ? { writeMs: () => writeMs } : {}) });
  return { linear, notes, recent, port: keepingNotes(linear.port, notes) };
}

const lines = (recent: ReturnType<typeof recentDecisions>) => recent.list().map((d) => `${d.what} | ${d.outcome}`);

async function recordOf(store: CopyObjects, issueId = TICKET) {
  const read = await store.getJsonTagged(ownNotesKey(issueId)!);
  return read === null ? null : readCopy(read.value);
}

const stores: [string, () => CopyObjects][] = [
  ["in memory", () => taggedObjects()],
  ["on a volume", () => new FileStore({ root: path.join(dir, "objects"), signingKey: Buffer.alloc(32, 3), serviceBase: "http://api:8080", now: () => NOW })],
];

describe.each(stores)("Autopilot's record of its notes, %s", (_name, makeStore) => {
  it("keeps each note first, posts it to Linear under the same id in the same order, and reads it back asking Linear nothing", async () => {
    const store = makeStore();
    const { port, linear, recent } = scene(store);
    await port.createComment(TICKET, "**Autopilot** started on this ticket.");
    await port.createComment(TICKET, "**Autopilot** opened a pull request.");
    const record = await recordOf(store);
    expect(record).toMatchObject({ v: 1, issueId: TICKET, imported: true });
    expect(record!.entries.map((entry) => [entry.id, entry.body, entry.posted !== undefined])).toEqual(
      linear.own.get(TICKET)!.map((comment) => [comment.id, comment.body, true]),
    );
    linear.calls.length = 0;
    expect(await port.commentBodies(TICKET)).toEqual(["**Autopilot** started on this ticket.", "**Autopilot** opened a pull request."]);
    expect((await port.notes(TICKET, "**Autopilot**")).map((note) => note.id)).toEqual(record!.entries.map((entry) => entry.id));
    expect(linear.calls).toEqual([]);
    expect(lines(recent)).toEqual([]);
  });

  it("is made once from Linear's notes before the cut-over and those it names, and never takes in another install's", async () => {
    const store = makeStore();
    await store.putJsonIf(SINCE_KEY, { v: 1, at: iso(T0) }, { ifNoneMatch: "*" });
    // Step A kept two notes: Linear took one, and the other never reached it.
    await store.putJsonIf(ownNotesKey(TICKET)!, {
      v: 1,
      issueId: TICKET,
      imported: false,
      entries: [
        { id: "kept-1", at: iso(T0 + 5 * 60_000), body: "**Autopilot** started on this ticket.\n\nRun aaaaaaaaaaaa started.", posted: iso(T0 + 5 * 60_000) },
        { id: "kept-2", at: iso(T0 + 6 * 60_000), body: "**Autopilot** finished.\n\nRun aaaaaaaaaaaa ended." },
      ],
    }, { ifNoneMatch: "*" });
    const linear = madeUpLinear();
    linear.own.set(TICKET, [
      { id: "old-1", body: "**Autopilot** started on this ticket.\n\nRun 000000000000 started.", createdAt: iso(T0 - 86_400_000) },
      { id: "person-own", body: "A comment typed with the key's account.", createdAt: iso(T0 - 3_600_000) },
      { id: "late-old", body: "**Autopilot** finished.\n\nRun 000000000000 ended.", createdAt: iso(T0 + CUT_OVER_MS - 1_000) },
      { id: "kept-1", body: "**Autopilot** started on this ticket.\n\nRun aaaaaaaaaaaa started.", createdAt: iso(T0 + 5 * 60_000) },
      // Another install, with the same key, after the cut-over.
      { id: "theirs-1", body: "**Autopilot** is checking which repository this ticket is for.\n\nRun bbbbbbbbbbbb started.", createdAt: iso(T0 + 7 * 60_000) },
    ]);
    const { notes } = scene(store, linear);
    const other = scene(store, linear);
    // Two copies of the function make it at once: one record.
    const [read, again] = await Promise.all([notes.read(TICKET), other.notes.read(TICKET)]);
    expect(read.map((entry) => entry.id)).toEqual(["old-1", "late-old", "kept-1"]);
    expect(again).toEqual(read);
    const record = (await recordOf(store))!;
    expect(record.imported).toBe(true);
    expect(record.entries.find((entry) => entry.id === "kept-2")).toMatchObject({ void: iso(NOW) });
    // Read again: Linear is not asked, and a note edited or deleted there changes nothing.
    linear.calls.length = 0;
    linear.own.set(TICKET, []);
    expect((await notes.read(TICKET)).map((entry) => entry.id)).toEqual(["old-1", "late-old", "kept-1"]);
    expect(linear.calls).toEqual([]);
    // A ticket with no notes gets an empty record.
    expect(await notes.read("ticket-with-none")).toEqual([]);
    expect((await recordOf(store, "ticket-with-none"))!.imported).toBe(true);
  });

  it("keeps a note Linear does not take, and the tick posts it then, in order and once; the next tick posts nothing", async () => {
    const store = makeStore();
    const { port, notes, linear, recent } = scene(store);
    linear.state.down = new HttpError("Linear", 503, "unavailable");
    await port.createComment(TICKET, "**Autopilot** started on this ticket.");
    await port.createComment(TICKET, "**Autopilot** finished.");
    // Where the ticket stands moves: the record has both.
    expect(await port.commentBodies(TICKET)).toEqual(["**Autopilot** started on this ticket.", "**Autopilot** finished."]);
    expect(linear.own.get(TICKET) ?? []).toEqual([]);
    expect(((await store.getJsonTagged(UNPOSTED_KEY))!.value as { tickets: object }).tickets).toHaveProperty(TICKET);
    linear.state.down = null;
    linear.calls.length = 0;
    expect(await notes.mirror()).toBe("1 of 1 ticket(s) with notes to post now posted");
    expect(linear.own.get(TICKET)!.map((comment) => comment.body)).toEqual(["**Autopilot** started on this ticket.", "**Autopilot** finished."]);
    expect(linear.calls.filter((call) => call.startsWith("post"))).toHaveLength(2);
    expect(await notes.mirror()).toBe("");
    expect(((await store.getJsonTagged(UNPOSTED_KEY))!.value as { tickets: object }).tickets).toEqual({});
    expect(lines(recent)).toEqual([]);
  });

  it("keeps both of two notes written at once, and a note posted by two copies of the function at once is one comment", async () => {
    const store = makeStore();
    const linear = madeUpLinear();
    const one = scene(store, linear);
    const two = scene(store, linear);
    await one.notes.read(TICKET);
    linear.state.down = new HttpError("Linear", 502, "bad gateway");
    await Promise.all([one.port.createComment(TICKET, "a"), two.port.createComment(TICKET, "b")]);
    expect((await one.notes.read(TICKET)).map((entry) => entry.body).sort()).toEqual(["a", "b"]);
    linear.state.down = null;
    await Promise.all([one.notes.mirror(), two.notes.mirror()]);
    expect(linear.own.get(TICKET)!.map((comment) => comment.body).sort()).toEqual(["a", "b"]);
  });

  it("writes when the record began once, whichever of two copies of the function gets there first", async () => {
    const store = makeStore();
    const linear = madeUpLinear();
    const one = scene(store, linear, () => NOW);
    const two = scene(store, linear, () => NOW + 1_000);
    await Promise.all([one.notes.read(TICKET), two.notes.read("another-ticket")]);
    const since = (await store.getJsonTagged(SINCE_KEY))!.value as { at: string };
    expect([iso(NOW), iso(NOW + 1_000)]).toContain(since.at);
    await scene(store, linear, () => NOW + 60_000).notes.read("a-third");
    expect(((await store.getJsonTagged(SINCE_KEY))!.value as { at: string }).at).toBe(since.at);
  });
});

describe("the record's beginning", () => {
  it("with no since.json yet, the first touch writes it, and every note Linear has from before comes in", async () => {
    const store = taggedObjects();
    const { notes, linear } = scene(store);
    linear.own.set(TICKET, [
      { id: "old-1", body: "**Autopilot** started on this ticket.", createdAt: iso(T0 - 3 * 3_600_000) },
      { id: "old-2", body: "**Answer** by octo-cat from the web app:\n\nThe second.", createdAt: iso(T0 - 2 * 3_600_000) },
      { id: "old-3", body: "**Autopilot** opened a pull request.", createdAt: iso(T0) },
    ]);
    expect(await store.getJsonTagged(SINCE_KEY)).toBeNull();
    expect((await notes.read(TICKET)).map((entry) => entry.id)).toEqual(["old-1", "old-2", "old-3"]);
    expect(((await store.getJsonTagged(SINCE_KEY))!.value as { at: string }).at).toBe(iso(NOW));
  });
});

describe("posting to Linear", () => {
  it("never holds a write for a backlog: it posts for a short while in all, and leaves the rest to the tick, in order", async () => {
    const store = taggedObjects();
    const linear = madeUpLinear();
    const { port, notes } = scene(store, linear, () => NOW, 250);
    linear.state.down = new HttpError("Linear", 503, "unavailable");
    for (let n = 1; n <= 5; n++) await port.createComment(TICKET, `**Autopilot** note ${n}.`);
    expect(linear.own.get(TICKET) ?? []).toEqual([]);
    // Linear is back, and slow.
    linear.state.down = null;
    linear.state.slowMs = 100;
    const started = Date.now();
    await port.createComment(TICKET, "**Autopilot** note 6.");
    expect(Date.now() - started).toBeLessThan(1_000);
    const kept = await notes.read(TICKET);
    const taken = kept.filter((entry) => entry.posted !== undefined).length;
    expect(taken).toBeGreaterThan(0);
    expect(taken).toBeLessThan(6);
    // Those taken are the oldest: the rest wait, and the ticket is on the tick's list.
    expect(kept.map((entry) => entry.posted !== undefined)).toEqual(kept.map((_, i) => i < taken));
    expect(((await store.getJsonTagged(UNPOSTED_KEY))!.value as { tickets: object }).tickets).toHaveProperty(TICKET);
    await notes.mirror();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(linear.own.get(TICKET)!.map((comment) => comment.body)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `**Autopilot** note ${n}.`));
  });

  it("puts a ticket whose notes still cannot be posted at the back of the list, so ten stuck ones never keep an eleventh waiting", async () => {
    const store = taggedObjects();
    const linear = madeUpLinear();
    let now = NOW;
    const { port, notes } = scene(store, linear, () => now);
    const tickets = Array.from({ length: 11 }, (_, i) => `ticket-${String(i + 1).padStart(2, "0")}`);
    linear.state.down = new HttpError("Linear", 503, "unavailable");
    for (const ticket of tickets) {
      await port.createComment(ticket, `**Autopilot** finished ${ticket}.`);
      now += 1_000;
    }
    // Linear takes notes again, but not on the ten oldest.
    linear.state.down = null;
    linear.state.downOn = (issueId) => tickets.slice(0, 10).includes(issueId);
    now += 60_000;
    expect(await notes.mirror()).toBe("0 of 11 ticket(s) with notes to post now posted");
    now += 60_000;
    expect(await notes.mirror()).toBe("1 of 11 ticket(s) with notes to post now posted");
    expect(linear.own.get("ticket-11")!.map((comment) => comment.body)).toEqual(["**Autopilot** finished ticket-11."]);
    const listed = ((await store.getJsonTagged(UNPOSTED_KEY))!.value as { tickets: Record<string, string> }).tickets;
    expect(Object.keys(listed).sort()).toEqual(tickets.slice(0, 10));
  });

  it("keeps a ticket on the list when a note Linear does not take comes in just as the tick takes the ticket off", async () => {
    const memory = taggedObjects();
    /** Runs once, just before the next write of the list. */
    let beforeList: (() => Promise<void>) | null = null;
    const store: CopyObjects = {
      getJsonTagged: memory.getJsonTagged,
      putJsonIf: async (key, value, condition, options) => {
        const first = key === UNPOSTED_KEY ? beforeList : null;
        if (first) {
          beforeList = null;
          await first();
        }
        return await memory.putJsonIf(key, value, condition, options);
      },
    };
    const listed = async () => ((await store.getJsonTagged(UNPOSTED_KEY))?.value as { tickets: Record<string, string> } | undefined)?.tickets ?? {};
    const linear = madeUpLinear();
    // Two copies of the function: the tick's, and a page's that writes on the ticket.
    const tick = scene(store, linear);
    const page = scene(store, linear);
    linear.state.down = new HttpError("Linear", 503, "unavailable");
    await page.port.createComment(TICKET, "**Autopilot** first.");
    expect(await listed()).toHaveProperty(TICKET);
    linear.state.down = null;
    // The tick posts the first note. As it takes the ticket off the list, the page keeps a second
    // that Linear does not take for now: the page finds the ticket still listed.
    beforeList = async () => {
      linear.state.down = new HttpError("Linear", 503, "unavailable");
      await page.port.createComment(TICKET, "**Autopilot** second.");
    };
    expect(await tick.notes.mirror()).toBe("1 of 1 ticket(s) with notes to post now posted");
    expect(await listed()).toHaveProperty(TICKET);
    // The next tick posts it, and the ticket comes off the list for good.
    linear.state.down = null;
    expect(await tick.notes.mirror()).toBe("1 of 1 ticket(s) with notes to post now posted");
    expect(linear.own.get(TICKET)!.map((comment) => comment.body)).toEqual(["**Autopilot** first.", "**Autopilot** second."]);
    expect(await listed()).toEqual({});
  });
});

describe("Autopilot's own writing", () => {
  it("is every kind of post the web app makes, with words and without", () => {
    for (const kind of ["answer", "changes", "retry"] satisfies PostKind[]) {
      expect(autopilotWrote(postComment(kind, "octo-cat", "The second."))).toBe(true);
      expect(autopilotWrote(postComment(kind, "octo-cat", ""))).toBe(true);
    }
    expect(autopilotWrote("Please also cover the empty state.")).toBe(false);
  });

  it("is left out of Linear's comments wherever the record's are put in, by its id whatever its words now are", async () => {
    const store = taggedObjects();
    const { port, linear } = scene(store);
    await port.createComment(TICKET, "**Autopilot** started on this ticket.");
    // Edited in Linear: no longer in Autopilot's words, still its comment.
    linear.own.get(TICKET)![0]!.body = "Started, edited by a person.";
    expect((await port.comments(TICKET)).map((comment) => comment.body)).toEqual(["**Autopilot** started on this ticket."]);
  });
});

describe("a note Linear refuses for good", () => {
  it("is posted in its short form when it has one, Linear's reason in it, and the record keeps the whole", async () => {
    const store = taggedObjects();
    const { port, notes, linear } = scene(store);
    linear.state.refuse = (body) => (body.startsWith("**Autopilot** picked") ? new HttpError("Linear", 400, "body is too long") : null);
    await port.createComment(TICKET, "**Autopilot** picked 2 repositories: a long plan.", { short: "**Autopilot** could not finish this run.\n\n{{linear-refusal}}" });
    expect(linear.own.get(TICKET)!.map((comment) => comment.body)).toEqual(["**Autopilot** could not finish this run.\n\nLinear answered 400: body is too long"]);
    const [kept] = await notes.read(TICKET);
    expect(kept).toMatchObject({ body: "**Autopilot** picked 2 repositories: a long plan.", shortened: true });
    expect(kept!.posted).toBeDefined();
  });

  it("is tried again by the tick while it has none and is under an hour old, as a no may pass, then is marked refused, stays the record's, and is never posted again", async () => {
    const store = taggedObjects();
    let now = NOW;
    const { port, notes, linear, recent } = scene(store, madeUpLinear(), () => now);
    linear.state.refuse = () => new HttpError("Linear", 400, "Entity not found: Issue");
    await port.createComment(TICKET, "**Autopilot** finished.");
    expect((await notes.read(TICKET))[0]).toMatchObject({ body: "**Autopilot** finished." });
    expect((await notes.read(TICKET))[0]!.refused).toBeUndefined();
    expect(lines(recent)).toEqual([]);
    // Half an hour on, the tick tries it once more, and it still waits.
    now = NOW + REFUSED_AFTER_MS / 2;
    linear.calls.length = 0;
    expect(await notes.mirror()).toBe("0 of 1 ticket(s) with notes to post now posted");
    expect(linear.calls.filter((call) => call.startsWith("post "))).toHaveLength(1);
    expect((await notes.read(TICKET))[0]!.refused).toBeUndefined();
    // An hour on, Linear's no is final.
    now = NOW + REFUSED_AFTER_MS;
    expect(await notes.mirror()).toBe("1 of 1 ticket(s) with notes to post now posted");
    expect((await notes.read(TICKET))[0]).toMatchObject({ body: "**Autopilot** finished.", refused: iso(now) });
    expect(lines(recent)).toEqual([`own notes | Linear refused a note on ${TICKET} for good: Linear answered 400: Entity not found: Issue`]);
    linear.calls.length = 0;
    expect(await notes.mirror()).toBe("");
    expect(linear.calls).toEqual([]);
  });

  it("is posted by the tick, whole, when Linear's no passes within the hour", async () => {
    const store = taggedObjects();
    const { port, notes, linear, recent } = scene(store);
    // An error of Linear's own, answered as a no.
    linear.state.refuse = () => new Error("Linear: Internal server error");
    await port.createComment(TICKET, "**Autopilot** finished.");
    expect(linear.own.get(TICKET) ?? []).toEqual([]);
    expect(await port.commentBodies(TICKET)).toEqual(["**Autopilot** finished."]);
    linear.state.refuse = null;
    expect(await notes.mirror()).toBe("1 of 1 ticket(s) with notes to post now posted");
    expect(linear.own.get(TICKET)!.map((comment) => comment.body)).toEqual(["**Autopilot** finished."]);
    const [kept] = await notes.read(TICKET);
    expect(kept!.posted).toBeDefined();
    expect(kept!.refused).toBeUndefined();
    expect(lines(recent)).toEqual([]);
  });

  it("with a short form Linear refuses too, waits the hour as well before it is marked refused", async () => {
    const store = taggedObjects();
    let now = NOW;
    const { port, notes, linear } = scene(store, madeUpLinear(), () => now);
    linear.state.refuse = () => new HttpError("Linear", 400, "Entity not found: Issue");
    await port.createComment(TICKET, "**Autopilot** picked 2 repositories: a long plan.", { short: "**Autopilot** picked 2 repositories.\n\n{{linear-refusal}}" });
    expect((await notes.read(TICKET))[0]!.refused).toBeUndefined();
    now = NOW + REFUSED_AFTER_MS;
    await notes.mirror();
    expect((await notes.read(TICKET))[0]).toMatchObject({ body: "**Autopilot** picked 2 repositories: a long plan.", refused: iso(now) });
  });
});

describe("a ticket named by its key", () => {
  it("is kept under its id, never in a second record, and the recent decisions say so", async () => {
    const store = taggedObjects();
    const { port, recent } = scene(store);
    await port.createComment("ENG-42", "**Autopilot** started on this ticket.");
    expect(await recordOf(store, "ENG-42")).toBeNull();
    expect((await recordOf(store))!.entries.map((entry) => entry.body)).toEqual(["**Autopilot** started on this ticket."]);
    expect(await port.commentBodies("ENG-42")).toEqual(["**Autopilot** started on this ticket."]);
    expect(lines(recent)).toEqual(["own notes | ENG-42 was given in place of its id: its notes are kept under the id"]);
  });
});

describe("the storage failing", () => {
  it("fails the write and the read as the storage's, and never reads Linear's notes in their place", async () => {
    const failing: CopyObjects = {
      getJsonTagged: async () => {
        throw new Error("S3 answered 503: Slow Down");
      },
      putJsonIf: async () => {
        throw new Error("S3 answered 503: Slow Down");
      },
    };
    const { port, linear } = scene(failing);
    await expect(port.createComment(TICKET, "x")).rejects.toBeInstanceOf(CopyUnreadable);
    await expect(port.commentBodies(TICKET)).rejects.toBeInstanceOf(CopyUnreadable);
    expect(linear.calls).toEqual([]);
  });
});

describe("Linear's own clients under the record", () => {
  /** Linear's API, made up: one ticket, its comments, and what is posted. */
  function linearApi() {
    const comments: { id: string; body: string; createdAt: string; user: { isMe: boolean; name: string; displayName: string; avatarUrl: null } }[] = [
      { id: "c-1", body: "**Autopilot** started on this ticket.", createdAt: iso(NOW - 2_000), user: { isMe: true, name: "Autopilot", displayName: "Autopilot", avatarUrl: null } },
      { id: "c-2", body: "Please also cover the empty state.", createdAt: iso(NOW - 1_000), user: { isMe: false, name: "A Person", displayName: "a-person", avatarUrl: null } },
    ];
    const sent: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      sent.push(query.split("(")[0]!.trim());
      const reply = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
      if (query.includes("commentCreate")) {
        const input = (variables.input ?? variables) as { id: string; body: string };
        comments.push({ id: input.id, body: input.body, createdAt: iso(NOW), user: { isMe: true, name: "Autopilot", displayName: "Autopilot", avatarUrl: null } });
        return reply({ commentCreate: { success: true, comment: { id: input.id } } });
      }
      if (query.includes("AutopilotOwnComments")) return reply({ issue: { comments: { nodes: comments.filter((c) => c.user.isMe) } } });
      return reply({
        issue: {
          id: TICKET,
          identifier: "ENG-42",
          title: "Show the total",
          description: "",
          url: "https://linear.app/acme/issue/ENG-42",
          updatedAt: iso(NOW),
          team: { key: "ENG" },
          state: { name: "In Progress", type: "started" },
          labels: { nodes: [] },
          comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      });
    };
    return { fetchImpl, comments, sent };
  }

  it("reads and writes through the real classes: the note, the post, the ticket page's thread", async () => {
    const api = linearApi();
    const store = taggedObjects();
    const recent = recentDecisions(() => NOW);
    const client = new LinearClient("made-up-key", api.fetchImpl);
    const notes = ownNotes(store, { now: () => NOW, recent, linear: async () => client });
    const linear = keepingNotes(client, notes);
    const feature = keepingPosts(new FeatureLinearClient("made-up-key", api.fetchImpl, () => NOW), notes);

    await linear.createComment(TICKET, "**Autopilot** opened a pull request.");
    await feature.postComment(TICKET, "8f14e45f-ceea-467a-9575-6b1d3c4b5a69", "**Answer** by octo-cat from the web app:\n\nThe second.");
    expect(await linear.commentBodies(TICKET)).toEqual([
      "**Autopilot** started on this ticket.",
      "**Autopilot** opened a pull request.",
      "**Answer** by octo-cat from the web app:\n\nThe second.",
    ]);
    expect(api.comments.map((comment) => comment.body).slice(2)).toEqual(["**Autopilot** opened a pull request.", "**Answer** by octo-cat from the web app:\n\nThe second."]);
    const issue = (await feature.feature("ENG-42"))!;
    expect(issue.comments.map((comment) => [comment.body.split("\n")[0], comment.user?.me])).toEqual([
      ["**Autopilot** started on this ticket.", true],
      ["Please also cover the empty state.", false],
      ["**Autopilot** opened a pull request.", true],
      ["**Answer** by octo-cat from the web app:", true],
    ]);
    expect(await feature.comment("8f14e45f-ceea-467a-9575-6b1d3c4b5a69", TICKET)).toEqual({ issueId: TICKET, createdAt: iso(NOW) });
    // A note edited in Linear is still the record's, by its id: never shown twice, never in its new words.
    api.comments[0]!.body = "Started, edited by a person.";
    expect((await feature.feature("ENG-42"))!.comments.map((comment) => comment.body.split("\n")[0])).toEqual([
      "**Autopilot** started on this ticket.",
      "Please also cover the empty state.",
      "**Autopilot** opened a pull request.",
      "**Answer** by octo-cat from the web app:",
    ]);
    expect((await linear.comments(TICKET)).map((comment) => comment.body.split("\n")[0])).toEqual([
      "**Autopilot** started on this ticket.",
      "Please also cover the empty state.",
      "**Autopilot** opened a pull request.",
      "**Answer** by octo-cat from the web app:",
    ]);
    expect(lines(recent)).toEqual([]);
  });

  it("posts a note Linear took under its own id, its answer lost, once: the tick finds it among the account's comments", async () => {
    // A Linear that will not take Autopilot's ids. The first post without one gets there, and its answer is lost.
    const comments: { id: string; body: string; createdAt: string }[] = [];
    let lose = true;
    const fetchImpl: FetchLike = async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { input?: { id?: string; body: string } } };
      const reply = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
      if (query.includes("AutopilotCommentById")) return new Response(JSON.stringify({ errors: [{ message: "Entity not found: Comment" }] }), { status: 200 });
      if (query.includes("AutopilotOwnComments")) return reply({ issue: { comments: { nodes: comments } } });
      if (!query.includes("commentCreate")) throw new Error(`unexpected ${query}`);
      if (variables.input!.id !== undefined) return new Response(JSON.stringify({ errors: [{ message: "Argument Validation Error" }] }), { status: 400 });
      comments.push({ id: `linears-${comments.length + 1}`, body: variables.input!.body, createdAt: iso(NOW + 1_000) });
      if (lose) {
        lose = false;
        return new Response("bad gateway", { status: 502 });
      }
      return reply({ commentCreate: { success: true, comment: { id: comments.at(-1)!.id } } });
    };
    const store = taggedObjects();
    const client = new LinearClient("made-up-key", fetchImpl);
    const notes = ownNotes(store, { now: () => NOW, recent: recentDecisions(() => NOW), linear: async () => client });
    await keepingNotes(client, notes).createComment(TICKET, "**Autopilot** opened a pull request.");
    expect((await recordOf(store))!.entries[0]).not.toHaveProperty("posted");
    expect(await notes.mirror()).toBe("1 of 1 ticket(s) with notes to post now posted");
    expect(comments.map((comment) => comment.id)).toEqual(["linears-1"]);
    expect((await recordOf(store))!.entries[0]).toMatchObject({ posted: iso(NOW), linearId: "linears-1" });
  });
});
