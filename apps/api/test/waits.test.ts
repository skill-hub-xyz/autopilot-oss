import { describe, expect, it } from "vitest";
import { signSession, type HomeScreen, type QueuePage, type TicketRow, type WaitCandidates } from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { BlockingIssue, LinearIssue } from "@autopilot/connectors/linear";
import { handle } from "../src/handler";
import { HELD_KEY, LOOK_EVERY_MS, heldListOf, letGoHeld, type HeldEntry } from "../src/held";
import * as say from "../src/messages";
import type { Deps, StartJob } from "../src/ports";
import type { StartOutcome } from "../src/start";
import { WAITS_KEY, oneList, waitsListOf, type TicketWaits } from "../src/waits";
import { QUEUE_ROUTES } from "../src/web/queue/routes";
import { queueTickets, waitCandidates } from "../src/web/queue/page";
import { BASE, ISSUE, ISSUE_ID, NOW, RUN_KEY, http, httpEvent, setup, taggedObjects, type World } from "./world";

/**
 * Waits set in Autopilot (waits.ts): a ticket starts after other tickets, as a person said on the
 * Send sheet, the ticket's page or the Queue; and a block in Linear set aside. They hold and let
 * go by the same code as Linear's blocks (held.ts). Every name here is made up.
 */

const ORIGIN = "https://autopilot.example.test";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const session = signSession({ v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
const BACKEND = "acme/api";

const ticket = (n: number, change: Partial<LinearIssue> = {}): LinearIssue => ({
  id: `issue-uuid-${n}`,
  identifier: `ENG-${n}`,
  title: `[BE] Part ${n} of the orders work`,
  description: "Done when the orders work.",
  url: `https://linear.app/acme/issue/ENG-${n}`,
  teamKey: "ENG",
  labels: [{ id: "label-auto", name: "Autopilot" }],
  stateType: "started",
  ...change,
});
const blocking = (issue: LinearIssue): BlockingIssue => ({
  id: issue.id,
  identifier: issue.identifier,
  title: issue.title,
  url: issue.url,
  teamKey: issue.teamKey,
  stateType: issue.stateType ?? "started",
});
const T633 = ticket(633);
const T640 = ticket(640);

const pullUrl = (number: number) => `https://github.com/${BACKEND}/pull/${number}`;
const pull = (number: number, state: PullState["state"], mergedBy: string | null = state === "merged" ? "octo-cat" : null): PullState => ({
  number,
  url: pullUrl(number),
  state,
  endedAt: state === "open" ? null : new Date(NOW - 60_000).toISOString(),
  mergedBy,
});
/** A ticket's notes: a run that opened pull request `number`. */
const opened = (issue: LinearIssue, number: number): string[] => {
  const runId = `b10c4e${String(number).padStart(6, "0")}`;
  const branch = `autopilot/${issue.identifier.toLowerCase()}-orders`;
  return [
    say.startedComment({ repo: BACKEND, branch, runId, taskId: `task${number}` }),
    say.resultComment(
      { v: 1, runId, issueId: issue.id, issueKey: issue.identifier, repo: BACKEND, branch, exp: NOW / 1000 + 600 },
      { status: "pr_opened", summary: "Done.", prUrl: pullUrl(number), prNumber: number },
    ),
  ];
};

const startJob = (): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId: "delivery-1",
  baseUrl: BASE,
  receivedAt: NOW,
});
const run = async (event: unknown, deps: Deps) => (await handle(event, deps)) as StartOutcome;

/**
 * ENG-42, not sent yet; ENG-633 and ENG-640 each with an open pull request (#31, #40). Linear has
 * no blocks unless a test says.
 */
function scene(change: Partial<World> = {}) {
  const made = setup({
    web: WEB_ON,
    issue: { ...structuredClone(ISSUE), labels: [{ id: "label-bug", name: "Bug" }], stateType: "backlog" },
    others: { [T633.id]: structuredClone(T633), [T640.id]: structuredClone(T640) },
    notesOf: { [T633.id]: opened(T633, 31), [T640.id]: opened(T640, 40) },
    pulls: { 31: pull(31, "open"), 40: pull(40, "open") },
    ...change,
  });
  const bucket = made.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const response = await http(
      httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
        origin: ORIGIN,
        authorization: `Bearer ${session}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      }),
      made.deps,
    );
    return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
  };
  const held = () => heldListOf(bucket.saved.get(HELD_KEY)).tickets;
  const waits = () => waitsListOf(bucket.saved.get(WAITS_KEY)).tickets;
  /** Sent with Start after, and its start held. */
  const sentAfter = async (after: string[]) => {
    expect(await call("POST", "/api/send", { ticket: "ENG-42", after })).toEqual({ status: 200, body: { ok: true, waits: after } });
    return await run(startJob(), made.deps);
  };
  /** Sent with nothing to start after, and its start: held only by what Linear says. */
  const sentPlain = async () => {
    expect(await call("POST", "/api/send", { ticket: "ENG-42" })).toEqual({ status: 200, body: { ok: true } });
    return await run(startJob(), made.deps);
  };
  /** Five minutes on, and the tick's part: held tickets looked at again. */
  const tickOn = () => {
    const at = made.deps.now() + LOOK_EVERY_MS;
    made.deps.now = () => at;
    return letGoHeld(made.deps);
  };
  const change_ = (body: unknown) => call("POST", "/api/features/ENG-42/waits", body);
  return { ...made, bucket, call, held, waits, sentAfter, sentPlain, tickOn, changeWaits: change_ };
}

describe("the waits' record", () => {
  it("reads nothing kept, or a record it cannot read, as no waits, and leaves out an entry it cannot read", () => {
    expect(waitsListOf(undefined)).toEqual({ v: 1, tickets: [], batches: [] });
    expect(waitsListOf({ v: 2, tickets: [] })).toEqual({ v: 1, tickets: [], batches: [] });
    expect(waitsListOf("broken")).toEqual({ v: 1, tickets: [], batches: [] });
    const good: TicketWaits = { issueId: "issue-uuid-1", key: "ENG-42", waits: [{ id: T633.id, key: "ENG-633", title: "t", url: "u", by: "octo-cat", at: "2027-01-01T00:00:00.000Z" }], asides: [] };
    expect(waitsListOf({ v: 1, tickets: [{ key: "ENG-1" }, { ...good, waits: [...good.waits, { key: "ENG-9" }] }] })).toEqual({ v: 1, tickets: [good], batches: [] });
  });

  it("holds a ticket by nothing kept: a broken record holds no start", async () => {
    const made = scene();
    made.bucket.saved.set(WAITS_KEY, { v: 1, tickets: "nonsense" });
    expect(await made.call("POST", "/api/send", { ticket: "ENG-42" })).toEqual({ status: 200, body: { ok: true } });
    expect((await run(startJob(), made.deps)).outcome).toBe("started");
  });

  it("keeps both of two changes made at the same moment: each write is conditional", async () => {
    const made = scene();
    made.world.blockedBy[ISSUE_ID] = [blocking(T640)];
    expect((await made.sentPlain()).outcome).toBe("rejected");
    const [a, b] = await Promise.all([made.changeWaits({ add: "ENG-633" }), made.changeWaits({ setAside: "ENG-640" })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(made.waits()).toEqual([
      expect.objectContaining({
        key: "ENG-42",
        waits: [expect.objectContaining({ key: "ENG-633", by: "octo-cat" })],
        asides: [expect.objectContaining({ key: "ENG-640", by: "octo-cat" })],
      }),
    ]);
  });

  it("keeps only the first of two waits added at once that close a circle between them: the second is checked again on the record it writes", async () => {
    const made = scene();
    const T700 = ticket(700);
    made.world.others[T700.id] = T700;
    const entry = (issue: { id: string; identifier: string; title: string; url: string }) => ({
      issueId: issue.id, key: issue.identifier, title: issue.title, url: issue.url, since: new Date(NOW).toISOString(), start: { kind: "start", baseUrl: BASE }, blockers: [], turn: "busy",
    });
    made.bucket.saved.set(HELD_KEY, { v: 1, tickets: [entry(ISSUE as LinearIssue), entry(T700)] });
    // ENG-42 after ENG-700 is checked; before it is written, ENG-700 after ENG-42 is checked and written.
    const put = made.bucket.putJsonIf;
    let crossed: { status: number; body: unknown } | null = null;
    made.bucket.putJsonIf = async (key, value, condition) => {
      if (key === WAITS_KEY && crossed === null) {
        crossed = { status: 0, body: null };
        crossed = await made.call("POST", "/api/features/ENG-700/waits", { add: "ENG-42" });
      }
      return await put(key, value, condition);
    };
    const first = await made.changeWaits({ add: "ENG-700" });
    expect(crossed).toEqual({ status: 200, body: { ok: true } });
    expect(first).toEqual({ status: 409, body: { error: "circle: ENG-42 → ENG-700 → ENG-42" } });
    expect(made.waits().map((each) => [each.key, each.waits.map((wait) => wait.key)])).toEqual([["ENG-700", ["ENG-42"]]]);
  });

  it("keeps only the first of two Sends at once that would wait for each other", async () => {
    const made = scene();
    const T700 = ticket(700, { labels: [], stateType: "backlog" });
    made.world.others[T700.id] = T700;
    const put = made.bucket.putJsonIf;
    let crossed: { status: number; body: unknown } | null = null;
    made.bucket.putJsonIf = async (key, value, condition) => {
      if (key === WAITS_KEY && crossed === null) {
        crossed = { status: 0, body: null };
        crossed = await made.call("POST", "/api/send", { ticket: "ENG-700", after: ["ENG-42"] });
      }
      return await put(key, value, condition);
    };
    const first = await made.call("POST", "/api/send", { ticket: "ENG-42", after: ["ENG-700"] });
    expect(crossed).toEqual({ status: 200, body: { ok: true, waits: ["ENG-42"] } });
    expect(first).toEqual({ status: 409, body: { error: "circle: ENG-42 → ENG-700 → ENG-42" } });
    expect(made.waits().map((each) => [each.key, each.waits.map((wait) => wait.key)])).toEqual([["ENG-700", ["ENG-42"]]]);
    expect(made.labelled).toEqual([T700.id]);
  });

  it("never drops by age the waits of another ticket still held: only those of one no longer held go after 14 days", async () => {
    const made = scene();
    const old = new Date(NOW - 15 * 24 * 3_600_000).toISOString();
    const T700 = ticket(700);
    const T800 = ticket(800);
    // ENG-700 has waited for ENG-633 for 15 days, and still does; ENG-800 started long ago.
    made.bucket.saved.set(WAITS_KEY, {
      v: 1,
      tickets: [
        { issueId: T700.id, key: "ENG-700", waits: [{ id: T633.id, key: "ENG-633", title: "t", url: "u", by: "qa-tester", at: old }], asides: [] },
        { issueId: T800.id, key: "ENG-800", waits: [{ id: T633.id, key: "ENG-633", title: "t", url: "u", by: "qa-tester", at: old }], asides: [] },
      ],
    });
    made.bucket.saved.set(HELD_KEY, {
      v: 1,
      tickets: [
        { issueId: T700.id, key: "ENG-700", title: T700.title, url: T700.url, since: old, start: { kind: "start", baseUrl: BASE }, blockers: [{ id: T633.id, key: "ENG-633", title: "t", url: "u", waits: "merge" }], turn: null },
      ],
    });
    // Another ticket sent with Start after: the send writes the record.
    expect((await made.sentAfter(["ENG-633"])).outcome).toBe("rejected");
    expect(made.waits().map((each) => each.key)).toEqual(["ENG-700", "ENG-42"]);
    // And a change of its waits from the Queue writes it again.
    expect((await made.changeWaits({ add: "ENG-640" })).status).toBe(200);
    expect(made.waits().map((each) => each.key)).toEqual(["ENG-700", "ENG-42"]);
    expect(made.waits()[0]?.waits.map((wait) => wait.key)).toEqual(["ENG-633"]);
  });
});

describe("a Send with Start after", () => {
  it("keeps the waits first, then puts the label on: the start holds the ticket until they merge", async () => {
    const made = scene();
    expect((await made.sentAfter(["ENG-633"])).outcome).toBe("rejected");
    expect(made.waits()).toEqual([
      { issueId: ISSUE_ID, key: "ENG-42", waits: [{ id: T633.id, key: "ENG-633", title: T633.title, url: T633.url, by: "octo-cat", at: new Date(NOW).toISOString() }], asides: [] },
    ]);
    expect(made.held()).toMatchObject([
      { key: "ENG-42", blockers: [{ key: "ENG-633", waits: "merge", from: { where: "autopilot", by: "octo-cat", at: new Date(NOW).toISOString() } }], turn: null },
    ]);
    // The words are true for a wait set in Autopilot: not "Linear has it as blocked".
    expect(made.comments.at(-1)?.split("\n")[0]).toBe(
      "**Autopilot** is holding this ticket: it is set in Autopilot to start after ENG-633 (by octo-cat). It waits for ENG-633 to merge.",
    );
    expect(made.launches).toHaveLength(0);

    // ENG-633 merged, by whoever: the next look starts ENG-42 by itself, once.
    made.world.pulls[31] = pull(31, "merged", "autopilot[bot]");
    expect(await made.tickOn()).toBe("held tickets: started ENG-42");
    expect(made.comments.at(-1)).toBe("**Autopilot** started this ticket by itself: ENG-633 merged.");
  });

  it("starts at once when each ticket it starts after has merged already", async () => {
    const made = scene({ pulls: { 31: pull(31, "merged"), 40: pull(40, "merged") } });
    expect((await made.sentAfter(["ENG-633", "ENG-640"])).outcome).toBe("started");
    expect(made.held()).toEqual([]);
  });

  it("is not refused with every agent slot in use: it waits in the Queue, where a send without waits is refused", async () => {
    const made = scene({ running: 2 });
    expect((await made.call("POST", "/api/send", { ticket: "ENG-42" })).body).toMatchObject({ error: "busy" });
    expect((await made.sentAfter(["ENG-633"])).outcome).toBe("rejected");
  });

  it("refuses, keeping nothing and labelling nothing: itself, a ticket Linear does not have or not the team's, and a circle", async () => {
    const made = scene();
    made.world.others["issue-uuid-77"] = ticket(77, { identifier: "OPS-77", teamKey: "OPS" });
    expect(await made.call("POST", "/api/send", { ticket: "ENG-42", after: ["ENG-42"] })).toEqual({ status: 400, body: { error: "itself" } });
    expect(await made.call("POST", "/api/send", { ticket: "ENG-42", after: ["ENG-999"] })).toEqual({ status: 404, body: { error: "no such ticket to start after", ticket: "ENG-999" } });
    expect((await made.call("POST", "/api/send", { ticket: "ENG-42", after: ["OPS-77"] })).status).toBe(400);
    expect((await made.call("POST", "/api/send", { ticket: "ENG-42", after: Array.from({ length: 21 }, (_, i) => `ENG-${i + 100}`) })).status).toBe(400);
    // ENG-640 is blocked in Linear by ENG-633, which is blocked by ENG-42: a circle through Linear's blocks.
    made.world.blockedBy[T640.id] = [blocking(T633)];
    made.world.blockedBy[T633.id] = [blocking(ISSUE as LinearIssue)];
    expect(await made.call("POST", "/api/send", { ticket: "ENG-42", after: ["ENG-640"] })).toEqual({
      status: 409,
      body: { error: "circle: ENG-42 → ENG-640 → ENG-633 → ENG-42" },
    });
    expect(made.waits()).toEqual([]);
    expect(made.labelled).toEqual([]);
  });

  it("drops waits a ticket had from before when it is sent without any: it starts now, as it says", async () => {
    const made = scene();
    made.bucket.saved.set(WAITS_KEY, {
      v: 1,
      tickets: [{ issueId: ISSUE_ID, key: "ENG-42", waits: [{ id: T633.id, key: "ENG-633", title: "t", url: "u", by: "qa-tester", at: new Date(NOW).toISOString() }], asides: [] }],
    });
    expect(await made.call("POST", "/api/send", { ticket: "ENG-42" })).toEqual({ status: 200, body: { ok: true } });
    expect(made.waits()).toEqual([]);
    expect((await run(startJob(), made.deps)).outcome).toBe("started");
  });
});

describe("one list of what a ticket waits for", () => {
  it("is Linear's blocks less those set aside, and Autopilot's waits, each ticket once", () => {
    const kept: TicketWaits = {
      issueId: ISSUE_ID,
      key: "ENG-42",
      waits: [{ id: T640.id, key: "ENG-640", title: T640.title, url: T640.url, by: "octo-cat", at: "2027-01-01T00:00:00.000Z" }],
      asides: [{ id: T633.id, key: "ENG-633", title: T633.title, url: T633.url, by: "qa-tester", at: "2027-01-01T00:00:00.000Z" }],
    };
    const T700 = ticket(700);
    const list = oneList(ISSUE_ID, [blocking(T633), blocking(T640), blocking(T700)], kept);
    expect(list.map((each) => [each.key, each.from.where])).toEqual([
      ["ENG-640", "autopilot"],
      ["ENG-700", "linear"],
    ]);
    // Linear's word on a ticket in both: its state comes with it.
    expect(list[0]?.linear?.stateType).toBe("started");
    expect(oneList(ISSUE_ID, [], undefined)).toEqual([]);
  });

  it("holds a ticket in Linear and in Autopilot once, until both kinds have merged", async () => {
    const made = scene();
    made.world.blockedBy[ISSUE_ID] = [blocking(T640)];
    expect((await made.sentAfter(["ENG-633", "ENG-640"])).outcome).toBe("rejected");
    expect(made.held()[0]?.blockers.map((b) => b.key)).toEqual(["ENG-640", "ENG-633"]);
    made.world.pulls[31] = pull(31, "merged");
    expect(await made.tickOn()).toBe("");
    expect(made.held()[0]?.blockers.map((b) => b.key)).toEqual(["ENG-640"]);
    made.world.pulls[40] = pull(40, "merged");
    expect(await made.tickOn()).toBe("held tickets: started ENG-42");
    expect(made.comments.at(-1)).toBe("**Autopilot** started this ticket by itself: ENG-640 merged.");
  });

  it("says where each wait was set when it holds for both kinds", async () => {
    const made = scene();
    made.world.blockedBy[ISSUE_ID] = [blocking(T640)];
    await made.sentAfter(["ENG-633"]);
    expect(made.comments.at(-1)?.split("\n")[0]).toBe(
      "**Autopilot** is holding this ticket: Linear has it as blocked by ENG-640, and it is set in Autopilot to start after ENG-633 (by octo-cat). It waits for ENG-640 and ENG-633 to merge.",
    );
  });
});

describe("changing what a held ticket waits for", () => {
  /** ENG-42 sent to start after ENG-633, and held. */
  async function heldAfter633(change: Partial<World> = {}) {
    const made = scene(change);
    expect((await made.sentAfter(["ENG-633"])).outcome).toBe("rejected");
    return made;
  }

  it("adds a wait that holds it at once, and refuses itself, a ticket Linear does not have, and a circle, keeping nothing", async () => {
    const made = await heldAfter633();
    expect(await made.changeWaits({ add: "ENG-640" })).toEqual({ status: 200, body: { ok: true } });
    expect(made.held()[0]?.blockers.map((b) => [b.key, b.from?.where])).toEqual([
      ["ENG-633", "autopilot"],
      ["ENG-640", "autopilot"],
    ]);
    const before = structuredClone(made.waits());
    expect(await made.changeWaits({ add: "ENG-42" })).toEqual({ status: 400, body: { error: "itself" } });
    expect(await made.changeWaits({ add: "ENG-999" })).toEqual({ status: 404, body: { error: "no such ticket" } });
    expect((await made.changeWaits({ add: "not a key" })).status).toBe(400);
    expect((await made.changeWaits({ add: "ENG-640", remove: "ENG-633" })).status).toBe(400);
    // ENG-700 starts after ENG-42 in Autopilot's waits: ENG-42 cannot start after ENG-700.
    const T700 = ticket(700);
    made.world.others[T700.id] = T700;
    made.bucket.saved.set(WAITS_KEY, {
      v: 1,
      tickets: [...made.waits(), { issueId: T700.id, key: "ENG-700", waits: [{ id: ISSUE_ID, key: "ENG-42", title: "t", url: "u", by: "qa-tester", at: new Date(NOW).toISOString() }], asides: [] }],
    });
    const withSeven = structuredClone(made.waits());
    expect(await made.changeWaits({ add: "ENG-700" })).toEqual({ status: 409, body: { error: "circle: ENG-42 → ENG-700 → ENG-42" } });
    expect(made.waits()).toEqual(withSeven);
    expect(before).toHaveLength(1);
  });

  it("refuses a change on a ticket that is not waiting to start: its run is going, or it was never sent", async () => {
    const made = scene();
    expect(await made.changeWaits({ add: "ENG-633" })).toEqual({ status: 409, body: { error: "not waiting" } });
    expect((await made.sentPlain()).outcome).toBe("started");
    expect(await made.changeWaits({ add: "ENG-633" })).toEqual({ status: 409, body: { error: "not waiting" } });
    expect(made.waits()).toEqual([]);
  });

  it("lets it go when its last wait is removed: it starts by itself in the next tick, naming who removed it", async () => {
    const made = await heldAfter633();
    // A block in Linear is not removed here: it is set aside.
    made.world.blockedBy[ISSUE_ID] = [blocking(T640)];
    expect(await made.changeWaits({ remove: "ENG-640" })).toEqual({ status: 409, body: { error: "linear" } });
    made.world.blockedBy[ISSUE_ID] = [];
    expect(await made.changeWaits({ remove: "ENG-633" })).toEqual({ status: 200, body: { ok: true, letGo: true } });
    // The screens no longer show it as a wait.
    expect(made.held()[0]?.blockers[0]?.off).toBe("octo-cat removed the wait for ENG-633 in Autopilot");
    expect(await letGoHeld(made.deps)).toBe("held tickets: started ENG-42");
    expect(made.comments.at(-1)).toBe("**Autopilot** started this ticket by itself: octo-cat removed the wait for ENG-633 in Autopilot.");
  });

  it("sets a block in Linear aside, writing nothing to Linear, and lets it go; taken back, it waits for it again", async () => {
    const made = scene();
    made.world.blockedBy[ISSUE_ID] = [blocking(T633)];
    expect((await made.sentPlain()).outcome).toBe("rejected");
    expect(await made.changeWaits({ setAside: "ENG-633" })).toEqual({ status: 200, body: { ok: true, letGo: true } });
    expect(await made.changeWaits({ takeBack: "ENG-633" })).toEqual({ status: 200, body: { ok: true } });
    expect(made.held()[0]?.blockers).toMatchObject([{ key: "ENG-633", from: { where: "linear" } }]);
    expect(made.held()[0]?.blockers[0]?.off).toBeUndefined();
    expect(await letGoHeld(made.deps)).toBe("");

    expect(await made.changeWaits({ setAside: "ENG-633" })).toEqual({ status: 200, body: { ok: true, letGo: true } });
    // Linear still has the block: Autopilot only reads it.
    expect(made.world.blockedBy[ISSUE_ID]?.map((b) => b.identifier)).toEqual(["ENG-633"]);
    expect(await letGoHeld(made.deps)).toBe("held tickets: started ENG-42");
    expect(made.comments.at(-1)).toBe("**Autopilot** started this ticket by itself: octo-cat set aside the block by ENG-633 in Autopilot.");
    // Neither kind of refusal mixes up the two: a wait of Autopilot's is removed, not set aside.
    const other = await heldAfter633();
    expect(await other.changeWaits({ setAside: "ENG-633" })).toEqual({ status: 409, body: { error: "autopilot" } });
    expect(await other.changeWaits({ setAside: "ENG-640" })).toEqual({ status: 409, body: { error: "not in linear" } });
  });

  it("breaks a circle of Linear's blocks once one of them is set aside", async () => {
    const made = scene();
    made.world.blockedBy[ISSUE_ID] = [blocking(T633)];
    made.world.blockedBy[T633.id] = [blocking(ISSUE as LinearIssue)];
    expect((await made.sentPlain()).outcome).toBe("rejected");
    // The other end of the circle is held too, as the Queue and Home show it.
    const list = heldListOf(made.bucket.saved.get(HELD_KEY));
    list.tickets.push({ ...structuredClone(list.tickets[0]!), issueId: T633.id, key: "ENG-633", blockers: [{ id: ISSUE_ID, key: "ENG-42", title: "t", url: "u", waits: "merge" }] } as HeldEntry);
    made.bucket.saved.set(HELD_KEY, list);
    const queue = queueTickets(home([]), made.held(), made.waits(), []);
    expect(queue.filter((box) => box.circle).map((box) => box.key)).toEqual(["ENG-42", "ENG-633"]);
    await made.changeWaits({ setAside: "ENG-633" });
    const after = queueTickets(home([]), made.held(), made.waits(), []);
    expect(after.filter((box) => box.circle)).toEqual([]);
  });

  it("starts anyway, and waits its turn with every slot in use, as a ticket blocked in Linear does", async () => {
    const made = await heldAfter633();
    expect((await made.call("POST", "/api/features/ENG-42/start-anyway", {})).status).toBe(200);
    expect(made.comments.at(-1)).toBe("**Autopilot** started this ticket: octo-cat pressed Start anyway in Autopilot. It did not wait for ENG-633.");

    const busy = await heldAfter633();
    busy.world.pulls[31] = pull(31, "merged");
    busy.world.running = 2;
    expect(await busy.tickOn()).toBe("");
    expect(busy.held()[0]).toMatchObject({ blockers: [], turn: "busy", cleared: "ENG-633 merged" });
    busy.world.running = 0;
    expect(await busy.tickOn()).toBe("held tickets: started ENG-42");
  });

  it("does not let it go on a look made before a wait was added: the next look holds it by the new wait", async () => {
    const made = await heldAfter633();
    made.world.pulls[31] = pull(31, "merged");
    // While the tick looks at ENG-42 in Linear, a person adds a wait for ENG-640 in the Queue.
    const linear = made.deps.linear;
    let added: { status: number; body: unknown } | null = null;
    made.deps.linear = async () =>
      new Proxy(await linear(), {
        get: (port, name, receiver) => {
          if (name !== "ticketBlocks" || added !== null) return Reflect.get(port, name, receiver);
          return async (id: string) => {
            added = { status: 0, body: null };
            added = await made.changeWaits({ add: "ENG-640" });
            return await port.ticketBlocks!(id);
          };
        },
      });
    expect(await made.tickOn()).toBe("");
    expect(added).toEqual({ status: 200, body: { ok: true } });
    expect(made.held()[0]).toMatchObject({ blockers: [{ key: "ENG-633" }, { key: "ENG-640" }] });
    expect(made.held()[0]?.released).toBeUndefined();
    made.deps.linear = linear;
    expect(await letGoHeld(made.deps)).toBe("");
    expect(made.held()[0]).toMatchObject({ blockers: [{ key: "ENG-640" }] });
    expect(made.held()[0]?.released).toBeUndefined();
  });

  it("holds again a ticket waiting its turn when a wait is added that holds it", async () => {
    const made = await heldAfter633();
    made.world.pulls[31] = pull(31, "merged");
    made.world.running = 2;
    await made.tickOn();
    expect(made.held()[0]).toMatchObject({ turn: "busy" });
    expect((await made.changeWaits({ add: "ENG-640" })).status).toBe(200);
    expect(made.held()[0]).toMatchObject({ turn: null, blockers: [{ key: "ENG-640" }] });
    made.world.running = 0;
    expect(await made.tickOn()).toBe("");
  });

  it("is open to whoever may start the ticket anyway: the same door", () => {
    const route = QUEUE_ROUTES.find((each) => each.method === "POST" && each.path === "/api/features/:key/waits");
    expect(route?.ticket).toBe("key");
    expect(route?.admin).toBeUndefined();
  });
});

/** Home's board, as loadHome keeps it, with the rows given. */
const home = (tickets: TicketRow[], backlog: HomeScreen["backlog"] = []): HomeScreen => ({
  running: true,
  gates: [],
  pipeline: [],
  tickets,
  activity: [],
  generatedAt: new Date(NOW).toISOString(),
  backlog,
});
const row = (key: string, status: TicketRow["status"], change: Partial<TicketRow> = {}): TicketRow => ({
  key,
  title: `Ticket ${key}`,
  url: `https://linear.app/acme/issue/${key}`,
  repo: "api",
  status,
  updatedAt: new Date(NOW).toISOString(),
  actor: "agent",
  pull: null,
  ...change,
});
const heldEntry = (key: string, blockers: HeldEntry["blockers"], change: Partial<HeldEntry> = {}): HeldEntry => ({
  issueId: `id-${key}`,
  key,
  title: `Ticket ${key}`,
  url: `https://linear.app/acme/issue/${key}`,
  since: new Date(NOW).toISOString(),
  start: { kind: "start", baseUrl: BASE },
  blockers,
  turn: null,
  ...change,
});
const blockerOn = (key: string, from: "linear" | "autopilot" = "linear") => ({
  id: `id-${key}`,
  key,
  title: `Ticket ${key}`,
  url: `https://linear.app/acme/issue/${key}`,
  waits: "merge" as const,
  from: from === "linear" ? { where: "linear" as const } : { where: "autopilot" as const, by: "octo-cat", at: new Date(NOW).toISOString() },
});
const keptOn = (key: string, on: string[]): TicketWaits => ({
  issueId: `id-${key}`,
  key,
  waits: on.map((each) => ({ id: `id-${each}`, key: each, title: `Ticket ${each}`, url: `https://linear.app/acme/issue/${each}`, by: "octo-cat", at: new Date(NOW).toISOString() })),
  asides: [],
});

describe("the Queue", () => {
  it("holds what waits, what it waits for, the runs going and the pull requests to merge; not the history", () => {
    const pullRef = (number: number, state: "open" | "merged") => ({ repo: "acme/api", number, url: pullUrl(number), state });
    const board = home([
      row("ENG-940", "merged", { pull: pullRef(38, "merged") }),
      row("ENG-941", "agent_working"),
      row("ENG-942", "queued"),
      row("ENG-902", "needs_you", { pull: pullRef(31, "open") }),
      row("ENG-904", "needs_you"),
      row("ENG-800", "merged", { pull: pullRef(12, "merged") }),
      row("ENG-801", "failed"),
    ]);
    const entries = [heldEntry("ENG-942", [blockerOn("ENG-941", "autopilot")]), heldEntry("ENG-930", [blockerOn("ENG-902"), blockerOn("ENG-904", "autopilot")])];
    const kept = [keptOn("ENG-941", ["ENG-940"]), keptOn("ENG-942", ["ENG-941"]), keptOn("ENG-930", ["ENG-904"])];
    const live = [{ runId: "r1", kind: "run", ticketKey: "ENG-941", phase: 3 }] as unknown as Parameters<typeof queueTickets>[3];
    const queue = queueTickets(board, entries, kept, live);
    const by = new Map(queue.map((box) => [box.key, box]));
    expect([...by.keys()].sort()).toEqual(["ENG-902", "ENG-904", "ENG-930", "ENG-940", "ENG-941", "ENG-942"]);
    expect(by.get("ENG-940")).toMatchObject({ stands: "merged", detail: "api #38", after: [], canChange: false });
    expect(by.get("ENG-941")).toMatchObject({ stands: "working", detail: "Implementing", after: [{ key: "ENG-940", from: { where: "autopilot" } }] });
    expect(by.get("ENG-942")).toMatchObject({ stands: "held", detail: "Waits for ENG-941", canChange: true });
    expect(by.get("ENG-902")).toMatchObject({ stands: "ready", detail: "api #31" });
    expect(by.get("ENG-904")).toMatchObject({ stands: "needs_you" });
    expect(by.get("ENG-930")).toMatchObject({
      stands: "held",
      detail: "Waits for ENG-902 and ENG-904",
      after: [
        { key: "ENG-902", from: { where: "linear" } },
        { key: "ENG-904", from: { where: "autopilot" } },
      ],
    });
  });

  it("names a ticket off Home's board as what it is: not sent, or finished", () => {
    const board = home([], [{ key: "ENG-960", title: "Ticket ENG-960", url: "u", repo: null, priority: 0, updatedAt: "", readiness: "ready", reason: "" } as never]);
    const entries = [heldEntry("ENG-961", [blockerOn("ENG-960"), blockerOn("ENG-962")], { turn: null })];
    const kept = [keptOn("ENG-961", ["ENG-963"])];
    const by = new Map(queueTickets(board, entries, kept, []).map((box) => [box.key, box]));
    expect(by.get("ENG-960")).toMatchObject({ stands: "not_sent", detail: "Not sent to Autopilot" });
    expect(by.get("ENG-962")).toMatchObject({ stands: "not_sent", detail: "Not done yet" });
    expect(by.get("ENG-963")).toMatchObject({ stands: "done", detail: "Finished" });
    const turn = queueTickets(home([]), [heldEntry("ENG-970", [], { turn: "busy" })], [], []);
    expect(turn[0]).toMatchObject({ stands: "turn", detail: "Starts when an agent slot is free" });
  });

  it("is empty with nothing in flight, and answers on its route", async () => {
    const made = scene();
    const answer = await made.call("GET", "/api/queue");
    expect(answer.status).toBe(200);
    expect((answer.body as unknown as QueuePage).tickets).toEqual([]);
  });

  it("lists the tickets a wait may name, never itself nor one over, and greys one that waits for it already", async () => {
    const board = home(
      [row("ENG-941", "agent_working"), row("ENG-940", "merged"), row("ENG-942", "queued")],
      [{ key: "ENG-950", title: "Ticket ENG-950", url: "u", repo: null, priority: 0, updatedAt: "", readiness: "ready", reason: "" } as never],
    );
    const entries = [heldEntry("ENG-942", [blockerOn("ENG-941", "autopilot")])];
    const kept = [keptOn("ENG-942", ["ENG-941"]), keptOn("ENG-950", ["ENG-942"])];
    const list = waitCandidates(board, entries, kept, "ENG-941");
    expect(list.map((each) => [each.key, each.state, each.refused ?? null])).toEqual([
      ["ENG-942", "Held", "It starts after ENG-941 already."],
      ["ENG-950", "Not sent", "It starts after ENG-941 already, through ENG-942."],
    ]);
    const made = scene();
    const answer = await made.call("GET", "/api/queue/candidates?for=ENG-42");
    expect(answer.status).toBe(200);
    expect((answer.body as unknown as WaitCandidates).tickets).toEqual([]);
  });
});
