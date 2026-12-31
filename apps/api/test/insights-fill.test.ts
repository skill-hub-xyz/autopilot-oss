import { describe, expect, it } from "vitest";
import {
  INSIGHTS_DAYS_KEY,
  INSIGHTS_TICKETS_KEY,
  pullMergeKey,
  readInsightsRows,
  readRunRecord,
  runRecordKey,
  type CodeClaims,
} from "@autopilot/core";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import type { PullState } from "@autopilot/connectors/github";
import { FILL_BACKOFF_MS, FILL_KEY, FILL_TRIES, WATCH_EVERY_MS, fillTick, readFill } from "../src/insights-fill";
import { assigneeAtStart, changeRows } from "../src/insights-rows";
import { keepMerge } from "../src/insights-days";
import { keepRunAnswer, keepRunEnd, keepRunStart } from "../src/run-record";
import * as say from "../src/messages";
import type { Deps, LinearPort } from "../src/ports";
import { keepingNotes, ownNotesKey } from "../src/own-notes";
import { BRANCH, NOW, REPO, setup, taggedObjects, type World } from "./world";

/**
 * Insights' fill of the past (part 2): runs from before records began get records from their
 * notes, their log group's events and their pull requests, a slice a tick, within budgets, and
 * never over what a record already says. Every figure is made up.
 */

const MIN = 60_000;
const DAY = 86_400_000;
const PR = (n: number) => `https://github.com/${REPO}/pull/${n}`;

function ticketWithRun(n: number, runId: string, taskId: string, endedAgo: number | null, pull: number | null, startedAgo = (endedAgo ?? 0) + 30 * MIN): BoardIssue {
  const claims: CodeClaims = { v: 1, runId, issueId: `issue-${n}`, issueKey: `ENG-${n}`, repo: REPO, branch: BRANCH, exp: NOW / 1000 };
  const result = pull === null ? { status: "no_changes" as const, summary: "Nothing to change." } : { status: "pr_opened" as const, summary: "Made it.", prUrl: PR(pull), prNumber: pull };
  const notes: BoardNote[] = [{ id: `${n}a`, body: say.startedComment({ repo: REPO, branch: BRANCH, runId, taskId }), createdAt: new Date(NOW - startedAgo).toISOString() }];
  if (endedAgo !== null) notes.push({ id: `${n}b`, body: say.resultComment(claims, result), createdAt: new Date(NOW - endedAgo).toISOString() });
  return { id: `issue-${n}`, identifier: `ENG-${n}`, title: `Ticket ${n}`, url: `https://linear.app/example/issue/ENG-${n}`, updatedAt: new Date(NOW - (endedAgo ?? startedAgo)).toISOString(), stateType: "completed", notes };
}

function world(pages: BoardIssue[][], pulls: Record<number, PullState> = {}, change: Partial<World> = {}) {
  const made = setup({ pulls, ...change });
  const bucket = taggedObjects();
  const puts: string[] = [];
  const gets: string[] = [];
  const get = bucket.getJsonTagged;
  bucket.getJsonTagged = async (key) => {
    gets.push(key);
    return get(key);
  };
  const put = bucket.putJsonIf;
  bucket.putJsonIf = async (key, value, condition) => {
    puts.push(key);
    return put(key, value, condition);
  };
  (made.deps.ui as { development: unknown }).development = { writes: bucket };
  const asked: (string | null)[] = [];
  let refuse = false;
  const linear = made.deps.linear;
  const pastTickets: NonNullable<LinearPort["pastTickets"]> = async (input) => {
    asked.push(input.after);
    if (refuse) throw new Error("Linear said 429");
    const at = input.after === null ? 0 : Number(input.after);
    return { issues: structuredClone(pages[at] ?? []), next: at + 1 < pages.length ? String(at + 1) : null };
  };
  // Through Autopilot's own record of its notes, as the API has it, or Linear's alone.
  made.deps.linear = change.notesSince !== undefined
    ? async () => keepingNotes({ ...made.linearFake, pastTickets }, made.notes)
    : async () => ({ ...(await linear()), pastTickets });
  let now = NOW;
  made.deps.now = () => now;
  return {
    deps: made.deps as Deps,
    bucket,
    puts,
    gets,
    asked,
    own: made.own,
    refuse: (on: boolean) => (refuse = on),
    later: (ms: number) => (now += ms),
  };
}

const TASK = (n: number) => String(n).padStart(32, "a");

describe("the fill of the past", () => {
  it("gives each run its notes name a record, a page a tick, writing the rows once a tick, and ends by itself", async () => {
    const pages = [
      [ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, 11), ticketWithRun(2, "aaaaaaaaaaa2", TASK(2), 40 * DAY, null)],
      [ticketWithRun(3, "aaaaaaaaaaa3", TASK(3), 50 * DAY, null)],
      [ticketWithRun(4, "aaaaaaaaaaa4", TASK(4), 60 * DAY, null)],
      [ticketWithRun(5, "aaaaaaaaaaa5", TASK(5), 70 * DAY, null)],
    ];
    const w = world(pages, { 11: { number: 11, url: PR(11), state: "merged", endedAt: new Date(NOW - 39 * DAY).toISOString(), mergedBy: "dev-two", openedAt: new Date(NOW - 40 * DAY - 10 * MIN).toISOString() } });
    const said = await fillTick(w.deps);
    expect(said).toContain("runs filled");
    // Three requests of Linear's a tick: three pages.
    expect(w.asked).toEqual([null, "1", "2"]);
    expect(w.puts.filter((key) => key === INSIGHTS_TICKETS_KEY)).toHaveLength(1);
    const one = readRunRecord(w.bucket.saved.get(runRecordKey("aaaaaaaaaaa1")), "aaaaaaaaaaa1")!;
    expect(one).toMatchObject({ ticket: "ENG-1", ending: { note: "pr_opened", reason: "pr_opened" }, endedAt: NOW - 40 * DAY });
    // GitHub, in the same tick: when it opened, and who merged it on GitHub.
    expect(one.pr).toEqual({ url: PR(11), openedAt: NOW - 40 * DAY - 10 * MIN, added: false });
    const rows = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!;
    expect(rows.rows.map((row) => row.key).sort()).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4"]);
    expect(rows.rows.find((row) => row.key === "ENG-1")!.merges).toEqual([{ url: PR(11), at: NOW - 39 * DAY, by: "dev-two", how: "github" }]);
    expect(w.bucket.saved.get(pullMergeKey(REPO.split("/")[0]!, REPO.split("/")[1]!, 11)!)).toMatchObject({ how: "github", mergedBy: "dev-two" });
    // Runs gone from the log group are not read for.
    expect(readFill(w.bucket.saved.get(FILL_KEY), NOW).logs).toEqual([]);

    // The listing's end, then once more from when it began, for tickets changed meanwhile.
    await fillTick(w.deps);
    expect(w.asked).toEqual([null, "1", "2", "3", null, "1"]);
    expect(readFill(w.bucket.saved.get(FILL_KEY), NOW).linear).toMatchObject({ pass: 2, since: new Date(NOW).toISOString() });
    await fillTick(w.deps);
    expect(w.asked).toEqual([null, "1", "2", "3", null, "1", "2", "3"]);
    expect(readFill(w.bucket.saved.get(FILL_KEY), NOW).doneAt).toBe(NOW);
    // Done: Linear is not asked again, and nothing written is changed by another tick.
    const before = JSON.stringify(w.bucket.saved.get(INSIGHTS_TICKETS_KEY));
    await fillTick(w.deps);
    expect(w.asked).toHaveLength(8);
    expect(JSON.stringify(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))).toBe(before);
  });

  it("never takes in another install's notes on a ticket whose record is not made yet, and makes no record for it", async () => {
    const ours = ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, null);
    // Another install, with the same key, ran on the ticket after Autopilot's record began.
    const theirs = ticketWithRun(1, "ffffffffffff", TASK(9), 20 * DAY, 12);
    const page = [{ ...ours, notes: [...ours.notes, ...theirs.notes.map((note) => ({ ...note, id: `their-${note.id}` }))] }];
    const w = world([page], {}, { notesSince: new Date(NOW - 30 * DAY).toISOString() });
    await fillTick(w.deps);
    expect(readRunRecord(w.bucket.saved.get(runRecordKey("aaaaaaaaaaa1")), "aaaaaaaaaaa1")).toMatchObject({ ticket: "ENG-1", ending: { note: "no_changes" } });
    expect(w.bucket.saved.has(runRecordKey("ffffffffffff"))).toBe(false);
    expect(w.own.saved.has(ownNotesKey("issue-1")!)).toBe(false);
  });

  it("stops on a refusal, waits out the back-off, and carries on where it was", async () => {
    const pages = [[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, null)], [ticketWithRun(2, "aaaaaaaaaaa2", TASK(2), 40 * DAY, null)]];
    const w = world(pages);
    w.refuse(true);
    expect(await fillTick(w.deps)).toBe("");
    expect(w.asked).toEqual([null]);
    expect(readFill(w.bucket.saved.get(FILL_KEY), NOW).retry.linear).toBe(NOW + FILL_BACKOFF_MS);
    expect(w.deps.recent.list().some((one) => /linear refused or failed/.test(one.outcome))).toBe(true);
    w.refuse(false);
    w.later(MIN);
    await fillTick(w.deps);
    expect(w.asked).toEqual([null]);
    w.later(FILL_BACKOFF_MS);
    await fillTick(w.deps);
    expect(w.asked).toEqual([null, null, "1", null]);
    expect(readFill(w.bucket.saved.get(FILL_KEY), NOW).linear).toMatchObject({ pass: 2, after: "1" });
  });

  it("fills in whose each row's ticket is from Linear, its assignee and creator, unassigned included, each ticket asked once, and then stops asking", async () => {
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, null), ticketWithRun(2, "aaaaaaaaaaa2", TASK(2), 40 * DAY, null)]]);
    const asked: string[][] = [];
    const linear = w.deps.linear;
    w.deps.linear = async () => ({
      ...(await linear()),
      ticketPeople: async (_team: string, keys: readonly string[]) => {
        asked.push([...keys]);
        return new Map([
          ["ENG-1", { assignee: { id: "lin-one", name: "Dev One" }, creator: "lin-two" }],
          ["ENG-2", { assignee: null, creator: "lin-one" }],
        ]);
      },
    });
    const said: string[] = [];
    for (let tick = 0; tick < 5; tick++) said.push(await fillTick(w.deps));
    expect(asked.flat().sort()).toEqual(["ENG-1", "ENG-2"]);
    expect(said.some((one) => one.includes("whose 2 tickets are known"))).toBe(true);
    const rows = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows;
    expect(rows.map((row) => [row.key, row.assignee, row.creator]).sort()).toEqual([
      ["ENG-1", "lin-one", "lin-two"],
      ["ENG-2", null, "lin-one"],
    ]);
    expect(readFill(w.bucket.saved.get(FILL_KEY), NOW).assigneesAt).not.toBeNull();
    // Done: a row that comes later is Home's board's to fill, not another question of Linear's.
    await fillTick(w.deps);
    expect(asked).toHaveLength(1);
  });

  it("does nothing while the team is not known", async () => {
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, null)]]);
    expect(await fillTick(w.deps, { teamKnown: false })).toBe("");
    expect(w.asked).toEqual([]);
    expect(w.bucket.saved.size).toBe(0);
  });

  it("never changes what a run's own record says", async () => {
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, 11)]]);
    const own = {
      ...readRunRecord({ v: 1, runId: "aaaaaaaaaaa1" }, "aaaaaaaaaaa1")!,
      ticket: "ENG-1",
      startedAt: NOW - 41 * DAY,
      endedAt: NOW - 41 * DAY + 5 * MIN,
      ending: { note: "no_changes", reason: "no_changes" },
    };
    w.bucket.saved.set(runRecordKey("aaaaaaaaaaa1"), own);
    await fillTick(w.deps);
    const record = readRunRecord(w.bucket.saved.get(runRecordKey("aaaaaaaaaaa1")), "aaaaaaaaaaa1")!;
    expect(record).toMatchObject({ startedAt: NOW - 41 * DAY, endedAt: NOW - 41 * DAY + 5 * MIN, ending: { note: "no_changes" } });
    // What it lacked is filled in.
    expect(record.pr?.url).toBe(PR(11));
  });

  it("reads a run's events from the log group, the oldest first, into steps and waits by hour", async () => {
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 3 * DAY, null), ticketWithRun(2, "aaaaaaaaaaa2", TASK(2), 5 * DAY, null)]]);
    const read: string[] = [];
    const line = (runId: string, seq: number, at: number, title: string, step?: string) => ({
      message: JSON.stringify({ v: 1, runId, seq, ts: new Date(at).toISOString(), phase: 4, kind: "run", title, doing: "", ...(step ? { step } : {}) }),
      at,
    });
    (w.deps.ui as { runs: unknown }).runs = {
      logs: {
        read: async (taskId: string) => {
          read.push(taskId);
          const runId = taskId === TASK(1) ? "aaaaaaaaaaa1" : "aaaaaaaaaaa2";
          const from = taskId === TASK(1) ? NOW - 3 * DAY - 30 * MIN : NOW - 5 * DAY - 30 * MIN;
          return {
            lines: [
              line(runId, 1, from, "Reading the ticket"),
              line(runId, 2, from + 5 * MIN, "Waiting on the usage limit", "limit_start"),
              line(runId, 3, from + 15 * MIN, "The usage limit reset", "limit_end"),
              { message: JSON.stringify({ v: 1, runId, seq: 4, ts: new Date(from + 30 * MIN).toISOString(), phase: 9, kind: "end", title: "Done", doing: "" }), at: from + 30 * MIN },
            ],
            next: null,
          };
        },
        findTask: async () => null,
      },
      tasks: {},
    };
    await fillTick(w.deps);
    expect(read).toEqual([TASK(2), TASK(1)]);
    const two = readRunRecord(w.bucket.saved.get(runRecordKey("aaaaaaaaaaa2")), "aaaaaaaaaaa2")!;
    expect(two.stepsFrom).toBe("log");
    expect(two.waits).toHaveLength(1);
    const rows = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows;
    const hours = rows.flatMap((row) => row.runs).reduce((sum, one) => sum + one.limitHours, 0);
    expect(hours).toBeCloseTo(20 / 60, 3);
    expect(w.puts.filter((key) => key === INSIGHTS_TICKETS_KEY)).toHaveLength(1);
    // The daily lines keep no hours on the limit.
    expect(w.bucket.saved.has(INSIGHTS_DAYS_KEY)).toBe(false);
  });
});

describe("merges made on GitHub, once the past is done", () => {
  it("looks at the rows' open pull requests in turn; a merge by the App's bot was a press of Merge whose person is not known", async () => {
    const pulls: Record<number, PullState> = { 21: { number: 21, url: PR(21), state: "open", endedAt: null, mergedBy: null } };
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, 21)]], pulls);
    await fillTick(w.deps);
    await fillTick(w.deps);
    expect(readFill(w.bucket.saved.get(FILL_KEY), NOW).doneAt).not.toBeNull();
    expect(readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows[0]!.merges).toEqual([]);
    pulls[21] = { number: 21, url: PR(21), state: "merged", endedAt: new Date(NOW).toISOString(), mergedBy: "autopilot[bot]" };
    // Looked at a moment ago: not again for a while, and the fill reads its place and nothing else.
    w.gets.length = 0;
    w.puts.length = 0;
    w.later(MIN);
    await fillTick(w.deps);
    expect(w.gets).toEqual([FILL_KEY]);
    expect(w.puts).toEqual([]);
    w.later(WATCH_EVERY_MS);
    await fillTick(w.deps);
    expect(readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows[0]!.merges).toEqual([{ url: PR(21), at: NOW, by: null, how: "autopilot" }]);
  });
});

describe("two writers of the rows", () => {
  it("both changes land: the second is tried again over the first", async () => {
    const w = world([]);
    const { withRowMerge } = await import("@autopilot/core");
    const merge = (n: number) => ({ url: PR(n), at: NOW, by: "dev-one", how: "autopilot" as const });
    await Promise.all([changeRows(w.deps, (doc) => withRowMerge(doc, "ENG-1", merge(1), NOW)), changeRows(w.deps, (doc) => withRowMerge(doc, "ENG-2", merge(2), NOW))]);
    const rows = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!;
    expect(rows.rows.map((row) => row.key).sort()).toEqual(["ENG-1", "ENG-2"]);
  });

  it("keeps an unreadable document aside before starting again", async () => {
    const w = world([]);
    w.bucket.saved.set(INSIGHTS_TICKETS_KEY, { v: 9 });
    const { withRowMerge } = await import("@autopilot/core");
    await changeRows(w.deps, (doc) => withRowMerge(doc, "ENG-1", { url: PR(1), at: NOW, by: null, how: "github" }, NOW));
    expect([...w.bucket.saved.keys()].some((key) => key.startsWith("config/insights/tickets-unreadable-"))).toBe(true);
    expect(readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows).toHaveLength(1);
  });
});

describe("the rows kept as things happen", () => {
  it("puts each change of a run's record in its ticket's row, and a ticket's merges; a merge of no ticket has no row", async () => {
    const w = world([]);
    const run = "aaaaaaaaaaa7";
    await keepRunStart(w.deps, run, { ticket: "ENG-7", title: "Ticket 7", kind: "code", repos: ["example-org/web"], model: "opus", effort: "max", sentBy: "dev-one", sentAt: NOW - MIN });
    expect(readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows[0]!.runs[0]!.endedAt).toBeNull();
    w.later(30 * MIN);
    const waits = [{ step: "work" as const, from: NOW + 5 * MIN, to: NOW + 15 * MIN, window: null }];
    await keepRunEnd(w.deps, run, [], waits);
    await keepRunEnd(w.deps, run, [], waits);
    const row = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows[0]!;
    expect(row.runs).toHaveLength(1);
    expect(row.runs[0]).toMatchObject({ endedAt: NOW + 30 * MIN, limitHours: expect.closeTo(10 / 60, 4) });
    expect(w.bucket.saved.has(INSIGHTS_DAYS_KEY)).toBe(false);
    await keepMerge(w.deps, { owner: "example-org", name: "web", number: 4, ticket: "ENG-7", by: "dev-two", how: "autopilot" });
    await keepMerge(w.deps, { owner: "example-org", name: "web", number: 5, ticket: null, by: "dev-two", how: "autopilot" });
    const rows = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.merges).toEqual([{ url: "https://github.com/example-org/web/pull/4", at: NOW + 30 * MIN, by: "dev-two", how: "autopilot" }]);
  });
});

describe("the fill and the live path", () => {
  it("leaves a run that ended under 30 minutes ago, or is going and started under 2 days ago; takes one going for longer", async () => {
    const w = world([
      [
        ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 10 * MIN, null),
        ticketWithRun(2, "aaaaaaaaaaa2", TASK(2), null, null, 60 * MIN),
        ticketWithRun(3, "aaaaaaaaaaa3", TASK(3), null, null, 3 * DAY),
      ],
    ]);
    (w.deps.ui as { runs: unknown }).runs = { logs: { read: async () => null, findTask: async () => null }, tasks: {} };
    await fillTick(w.deps);
    expect(w.bucket.saved.has(runRecordKey("aaaaaaaaaaa1"))).toBe(false);
    expect(w.bucket.saved.has(runRecordKey("aaaaaaaaaaa2"))).toBe(false);
    expect(readRunRecord(w.bucket.saved.get(runRecordKey("aaaaaaaaaaa3")), "aaaaaaaaaaa3")!.startedAt).toBe(NOW - 3 * DAY);
    const fill = readFill(w.bucket.saved.get(FILL_KEY), NOW);
    expect(fill.logs.map((one) => one.runId)).not.toContain("aaaaaaaaaaa2");
    expect(fill.partial?.runId).not.toBe("aaaaaaaaaaa2");
  });

  it("never lets a copy written earlier undo a newer one in the row: live, and through the fill's slice", async () => {
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 3 * DAY, null)]]);
    // The fill reads the record, and before its one write of the rows a person's answer lands.
    let once = true;
    const get = w.bucket.getJsonTagged;
    w.bucket.getJsonTagged = async (key) => {
      if (key === INSIGHTS_TICKETS_KEY && once) {
        once = false;
        await keepRunAnswer(w.deps, "aaaaaaaaaaa1", { askId: "q1", turn: "questions", at: NOW, by: "dev-one" });
      }
      return get(key);
    };
    await fillTick(w.deps);
    const record = readRunRecord(w.bucket.saved.get(runRecordKey("aaaaaaaaaaa1")), "aaaaaaaaaaa1")!;
    expect(record.rev).toBe(2);
    const run = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows[0]!.runs[0]!;
    expect(run.rev).toBe(2);

    // Live: the end is written, then the copy from the answer before it arrives.
    const live = world([]);
    const id = "aaaaaaaaaaa9";
    await keepRunStart(live.deps, id, { ticket: "ENG-9", title: "Ticket 9", kind: "code", repos: ["example-org/web"], model: "opus", effort: "max", sentBy: "dev-one", sentAt: NOW });
    await keepRunAnswer(live.deps, id, { askId: "q1", turn: "questions", at: NOW, by: "dev-one" });
    const answered = readRunRecord(live.bucket.saved.get(runRecordKey(id)), id)!;
    await keepRunEnd(live.deps, id, [], []);
    const { keepRowRun } = await import("../src/insights-rows");
    await keepRowRun(live.deps, answered);
    const row = readInsightsRows(live.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows[0]!.runs[0]!;
    expect(row).toMatchObject({ rev: 3, endedAt: NOW });
  });
});

describe("whose the ticket was as a run started", () => {
  const shared = { whose: "shared" } as const;

  it("is said of nobody only by a start recorded as it happened", () => {
    const record = { owner: null, plan: shared, startedAt: NOW, filledAt: null };
    expect(assigneeAtStart(record)).toBeNull();
    expect(assigneeAtStart({ ...record, owner: { linear: "lin-two", person: 2, login: "dev-two" } })).toBe("lin-two");
    // Begun at its end, its start's write having failed: the plan is the worker's.
    expect(assigneeAtStart({ ...record, startedAt: null })).toBeUndefined();
    // Its start taken from the notes by the fill of the past.
    expect(assigneeAtStart({ ...record, filledAt: NOW })).toBeUndefined();
    // From before owners were recorded.
    expect(assigneeAtStart({ ...record, plan: null })).toBeUndefined();
  });

  it("never takes a run whose start was not recorded as the ticket having had nobody", async () => {
    // ENG-1's notes name a second run, whose start was never written; its first run was dev-two's.
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa2", TASK(2), 3 * DAY, null)]]);
    const facts = { ticket: "ENG-1", title: "Ticket 1", kind: "code" as const, repos: [REPO], model: "opus", effort: "max", sentBy: null, sentAt: null, plan: shared };
    await keepRunStart(w.deps, "aaaaaaaaaaa1", { ...facts, owner: { linear: "lin-two", person: 2, login: "dev-two" } });
    const assignee = () => readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows.find((row) => row.key === "ENG-1")!.assignee;
    expect(assignee()).toBe("lin-two");
    // Its result lands: a record begun at the end, of no ticket yet, with the worker's plan.
    await keepRunEnd(w.deps, "aaaaaaaaaaa2", [], [], { plan: shared });
    expect(readRunRecord(w.bucket.saved.get(runRecordKey("aaaaaaaaaaa2")), "aaaaaaaaaaa2")).toMatchObject({ ticket: null, startedAt: null, owner: null, plan: shared });
    // The fill gives it its ticket and its start from the notes, and a person's answer lands
    // before the fill's one write of the rows.
    let once = true;
    const get = w.bucket.getJsonTagged;
    w.bucket.getJsonTagged = async (key) => {
      if (key === INSIGHTS_TICKETS_KEY && once && w.bucket.saved.has(runRecordKey("aaaaaaaaaaa2")) && readRunRecord(w.bucket.saved.get(runRecordKey("aaaaaaaaaaa2")), "aaaaaaaaaaa2")!.ticket !== null) {
        once = false;
        await keepRunAnswer(w.deps, "aaaaaaaaaaa2", { askId: "q1", turn: "questions", at: NOW, by: "dev-two" });
      }
      return get(key);
    };
    await fillTick(w.deps);
    expect(once).toBe(false);
    const row = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows.find((one) => one.key === "ENG-1")!;
    expect(row.runs.map((run) => run.runId).sort()).toEqual(["aaaaaaaaaaa1", "aaaaaaaaaaa2"]);
    // What the row knew stays.
    expect(assignee()).toBe("lin-two");
  });
});

describe("the fill and what goes wrong", () => {
  it("leaves out a pull request that fails three times running, and the past still ends", async () => {
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, 11)]]);
    (w.deps as unknown as { repo: Deps["repo"] }).repo = () => ({ pull: async () => { throw new Error("GitHub said 403"); } }) as never;
    for (let i = 0; i < FILL_TRIES; i++) {
      await fillTick(w.deps);
      w.later(FILL_BACKOFF_MS + MIN);
    }
    const fill = readFill(w.bucket.saved.get(FILL_KEY), NOW);
    expect(fill.pulls).toEqual([]);
    expect(fill.doneAt).not.toBeNull();
    expect(w.deps.recent.list().some((one) => /left out https:.*pull\/11 after 3 failures/.test(one.outcome))).toBe(true);
  });

  it("starts nothing with under 20 s of the function left, and puts the rest of a page aside when time runs out", async () => {
    const w = world([[ticketWithRun(1, "aaaaaaaaaaa1", TASK(1), 40 * DAY, null), ticketWithRun(2, "aaaaaaaaaaa2", TASK(2), 40 * DAY, null), ticketWithRun(3, "aaaaaaaaaaa3", TASK(3), 40 * DAY, null)]]);
    expect(await fillTick(w.deps, { timeLeft: () => 19_000 })).toBe("");
    expect(w.gets).toEqual([]);
    // Time for the page and its first ticket only.
    let asks = 0;
    await fillTick(w.deps, { timeLeft: () => (++asks <= 3 ? 30_000 : 5_000) });
    expect(w.asked).toEqual([null]);
    expect(w.bucket.saved.has(runRecordKey("aaaaaaaaaaa1"))).toBe(true);
    expect(w.bucket.saved.has(runRecordKey("aaaaaaaaaaa2"))).toBe(false);
    expect(readFill(w.bucket.saved.get(FILL_KEY), NOW).notes.map((one) => one.key)).toEqual(["ENG-2", "ENG-3"]);
    await fillTick(w.deps);
    // Read from what the page brought: no request of Linear's for them.
    expect(w.bucket.saved.has(runRecordKey("aaaaaaaaaaa3"))).toBe(true);
  });
});
