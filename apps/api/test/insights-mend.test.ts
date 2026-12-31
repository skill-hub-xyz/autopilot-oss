import { describe, expect, it } from "vitest";
import { INSIGHTS_TICKETS_KEY, insightsOf, nextRev, readInsightsRows, readRunRecord, rowRunOf, runAnswered, runEnded, runRecordKey, runStarted, withRowMerge, withRowRun, type RunRecord } from "@autopilot/core";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { LABELLED_EVERY_MS, LABELLED_PAGE, LABELLED_PAGES, MEND_AFTER_MS, MEND_EVERY_MS, MEND_LATE_MS, MEND_PER_PASS, labelledTick, mendRowsTick, rowBehind } from "../src/insights-mend";
import { keepBoardDrops } from "../src/insights-rows";
import { keepRunAnswer, keepRunEnd, keepRunLost, keepRunStart } from "../src/run-record";
import type { Deps } from "../src/ports";
import { tick } from "../src/tick";
import { NOW, REPO, noted, setup, taggedObjects, type World } from "./world";

/**
 * Insights' rows mended from the runs' records: a run whose last write never reached its ticket's
 * row is put there by the tick, from what is stored. Every figure is made up.
 */

const MIN = 60_000;
const runIdOf = (n: number) => `${String(n).padStart(2, "0")}aa11bb22cc`;

function copy() {
  const made = setup();
  const bucket = taggedObjects();
  const gets: string[] = [];
  const puts: string[] = [];
  let rowsDown = false;
  let readsDown = false;
  const get = bucket.getJsonTagged;
  bucket.getJsonTagged = async (key, options) => {
    gets.push(key);
    if (readsDown) throw new Error("S3 is down");
    return await get(key, options);
  };
  const put = bucket.putJsonIf;
  bucket.putJsonIf = async (key, value, condition) => {
    puts.push(key);
    if (rowsDown && key === INSIGHTS_TICKETS_KEY) throw new Error("S3 is down");
    return await put(key, value, condition);
  };
  (made.deps.ui as { development: unknown }).development = { writes: bucket };
  let now = NOW;
  made.deps.now = () => now;
  return {
    deps: made.deps as Deps,
    world: made.world,
    asked: made.asked,
    bucket,
    gets,
    puts,
    rowsDown: (on: boolean) => (rowsDown = on),
    readsDown: (on: boolean) => (readsDown = on),
    later: (ms: number) => (now += ms),
    clear: () => {
      gets.length = 0;
      puts.length = 0;
    },
  };
}

type Copy = ReturnType<typeof copy>;

const begin = (w: Copy, runId: string, ticket: string) =>
  keepRunStart(w.deps, runId, { ticket, kind: "code", repos: [REPO], model: null, effort: null, sentBy: null, sentAt: null });
/** The run ends, and the write of its end to the rows fails after its tries. */
async function endLost(w: Copy, runId: string) {
  w.rowsDown(true);
  await keepRunEnd(w.deps, runId, [], [], { ending: { note: "no_changes", reason: "no_changes" } });
  w.rowsDown(false);
}
const rowRun = (w: Copy, ticket: string, runId: string) =>
  readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))?.rows.find((row) => row.key === ticket)?.runs.find((run) => run.runId === runId);
const record = (w: Copy, runId: string) => readRunRecord(w.bucket.saved.get(runRecordKey(runId)), runId)!;

describe("a run's end that never reached its row", () => {
  it("stays going on the row today, and the tick puts it there from the record", async () => {
    const w = copy();
    const run = runIdOf(1);
    await begin(w, run, "ENG-1");
    w.later(40 * MIN);
    await endLost(w, run);
    expect(record(w, run).endedAt).toBe(NOW + 40 * MIN);
    expect(rowRun(w, "ENG-1", run)).toMatchObject({ endedAt: null, rev: 1 });
    expect(noted(w.deps).some((line) => line.includes(`run ${run} was not put in ENG-1's row`))).toBe(true);

    // The same result handed in again changes no record, so nothing else ever writes the row.
    await keepRunEnd(w.deps, run, [], [], { ending: { note: "no_changes", reason: "no_changes" } });
    expect(rowRun(w, "ENG-1", run)!.endedAt).toBeNull();

    const outcome = await tick(w.deps, { timeLeft: () => 50_000 });
    expect(outcome.outcome).toContain("insights: 1 run mended");
    expect(rowRun(w, "ENG-1", run)).toMatchObject({ endedAt: NOW + 40 * MIN, reason: "no_changes", rev: record(w, run).rev });
    expect(noted(w.deps).some((line) => line.includes(`mended 1 run in the ticket rows from its record: ${run}`))).toBe(true);
  });

  it("costs a run still going one read of its record and no write", async () => {
    const w = copy();
    const run = runIdOf(1);
    await begin(w, run, "ENG-1");
    w.later(MEND_AFTER_MS + MIN);
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY, runRecordKey(run)]);
    expect(w.puts).toEqual([]);
  });

  it("leaves the newest runs to the live path, and looks at most once in 15 minutes by a copy", async () => {
    const w = copy();
    const first = runIdOf(1);
    const second = runIdOf(2);
    await begin(w, first, "ENG-1");
    await begin(w, second, "ENG-2");
    w.later(10 * MIN);
    await endLost(w, first);
    // Started ten minutes ago: the live path's still.
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY]);
    // Within 15 minutes of that look: nothing is read.
    w.later(MEND_EVERY_MS - MIN);
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY]);
    // 25 minutes after the start: still the live path's.
    w.later(MIN);
    expect(await mendRowsTick(w.deps)).toBe("");
    w.later(MEND_EVERY_MS);
    expect(await mendRowsTick(w.deps)).toBe("insights: 1 run mended");
    expect(rowRun(w, "ENG-1", first)!.endedAt).toBe(NOW + 10 * MIN);
    expect(rowRun(w, "ENG-2", second)!.endedAt).toBeNull();

    // The other run's end is lost too: the copy looks again only once 15 minutes have passed.
    await endLost(w, second);
    w.clear();
    w.later(MEND_EVERY_MS - MIN);
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([]);
    w.later(MIN);
    expect(await mendRowsTick(w.deps)).toBe("insights: 1 run mended");
    expect(rowRun(w, "ENG-2", second)!.endedAt).not.toBeNull();
    expect(MEND_EVERY_MS).toBe(15 * MIN);
    expect(MEND_AFTER_MS).toBe(30 * MIN);
  });

  it("reads at most six records a pass, and moves on so that none is starved", async () => {
    const w = copy();
    // Seven runs still going, and one behind that comes last in any order of their ids.
    for (let n = 1; n <= 7; n++) await begin(w, runIdOf(n), `ENG-${n}`);
    const behind = "zz99aa11bb22";
    await begin(w, behind, "ENG-9");
    w.later(MEND_AFTER_MS + MIN);
    await endLost(w, behind);
    let reads = 0;
    let passes = 0;
    while (rowRun(w, "ENG-9", behind)!.endedAt === null && passes < 3) {
      w.clear();
      await mendRowsTick(w.deps);
      const records = w.gets.filter((key) => key.startsWith("config/insights/runs/")).length;
      expect(records).toBeLessThanOrEqual(MEND_PER_PASS);
      reads += records;
      passes += 1;
      w.later(MEND_EVERY_MS);
    }
    expect(rowRun(w, "ENG-9", behind)!.endedAt).not.toBeNull();
    expect(passes).toBeLessThanOrEqual(2);
    expect(reads).toBeLessThanOrEqual(8);
    expect(MEND_PER_PASS).toBe(6);
  });

  it("mends a record and a row from before records counted their writes when the record says more, and only then", async () => {
    const w = copy();
    const run = runIdOf(1);
    const started = runStarted(run, NOW, "subscription", { ticket: "ENG-1", kind: "code", repos: [REPO], model: null, effort: null, sentBy: null, sentAt: null });
    // As kept before revisions: no count on either.
    const { rev: _none, ...old } = started;
    w.bucket.saved.set(INSIGHTS_TICKETS_KEY, withRowRun(null, "ENG-1", null, rowRunOf(started), NOW));
    w.bucket.saved.set(runRecordKey(run), old);
    w.later(MEND_AFTER_MS + MIN);
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.puts).toEqual([]);

    const ended = runEnded(started, run, NOW + MIN, { ending: { note: "no_changes", reason: "no_changes" } })!;
    const { rev: _also, ...oldEnded } = ended;
    w.bucket.saved.set(runRecordKey(run), oldEnded);
    w.later(MEND_EVERY_MS);
    expect(await mendRowsTick(w.deps)).toBe("insights: 1 run mended");
    expect(rowRun(w, "ENG-1", run)).toMatchObject({ endedAt: NOW + MIN, rev: 0 });
  });

  it("says a record is ahead by its count of writes, never by a row that is ahead of it, and leaves alone rows with an end and nothing still to come", async () => {
    const started = runStarted(runIdOf(1), NOW, "subscription", { ticket: "ENG-1", kind: "code", repos: [REPO], model: null, effort: null, sentBy: null, sentAt: null });
    const first: RunRecord = nextRev(null, started);
    const second: RunRecord = nextRev(first, { ...first, stoppedBy: "dev-a", stoppedAt: NOW + MIN });
    expect(rowBehind(rowRunOf(first), second)).toBe(true);
    expect(rowBehind(rowRunOf(second), first)).toBe(false);
    expect(rowBehind(rowRunOf(second), second)).toBe(false);
    // Counted alike, its summary is not compared: the count says they are the same write.
    expect(rowBehind({ ...rowRunOf(first), stoppedBy: "someone-else" }, first)).toBe(false);

    const w = copy();
    await begin(w, runIdOf(1), "ENG-1");
    await keepRunEnd(w.deps, runIdOf(1), [], [], { ending: { note: "no_changes", reason: "no_changes" } });
    w.later(MEND_AFTER_MS + MIN);
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY]);
  });

  it("fails nothing, and does nothing while the team is not known or with too little of the function's time left", async () => {
    const w = copy();
    const run = runIdOf(1);
    await begin(w, run, "ENG-1");
    w.later(MEND_AFTER_MS + MIN);
    await endLost(w, run);
    w.clear();
    expect(await mendRowsTick(w.deps, { teamKnown: false })).toBe("");
    expect(await mendRowsTick(w.deps, { timeLeft: () => 19_000 })).toBe("");
    expect(w.gets).toEqual([]);
    w.readsDown(true);
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(noted(w.deps).some((line) => /the ticket rows were not mended from the runs' records: Error: S3 is down/.test(line))).toBe(true);
    w.readsDown(false);
    w.later(MEND_EVERY_MS);
    expect(await mendRowsTick(w.deps)).toBe("insights: 1 run mended");
  });
});

describe("a write of a run's record after its end that never reached its row", () => {
  const DAY = 86_400_000;
  const ASK = "ask-1";
  /** The run ends having asked: its question or plan left for later, the person's turn open. */
  const endAsking = (w: Copy, runId: string, turn: "questions" | "plan" = "questions") =>
    keepRunEnd(w.deps, runId, [], [], {
      ending: { note: "questions", reason: "question" },
      steps: [
        { k: "claude", from: NOW, to: NOW + 20 * MIN },
        { k: "person", from: NOW + 20 * MIN, to: null, turn, askId: ASK },
      ],
    });
  const send = (w: Copy, runId: string, ticket: string) =>
    keepRunStart(w.deps, runId, { ticket, kind: "code", repos: [REPO], model: null, effort: null, sentBy: "dev-a", sentAt: NOW });
  /** The person answers, and the write of the answer to the rows fails after its tries. */
  async function answerLost(w: Copy, runId: string, turn: "questions" | "plan" = "questions") {
    w.rowsDown(true);
    await keepRunAnswer(w.deps, runId, { askId: ASK, turn, at: w.deps.now(), by: "dev-b", ...(turn === "plan" ? { verdict: "approved" as const } : {}) });
    w.rowsDown(false);
  }
  const rows = (w: Copy) => readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows;
  const personTurn = (w: Copy, ticket: string, runId: string) => rowRun(w, ticket, runId)!.stretches.find((one) => one.k === "person");

  it("mends a person's answer given after the run ended, which kept their turn open on Insights", async () => {
    const w = copy();
    const run = runIdOf(1);
    await send(w, run, "ENG-1");
    w.later(40 * MIN);
    await endAsking(w, run);
    expect(personTurn(w, "ENG-1", run)).toMatchObject({ to: null });
    w.later(3 * 60 * MIN);
    await answerLost(w, run);
    expect(record(w, run).answers).toHaveLength(1);
    expect(noted(w.deps).some((line) => line.includes(`run ${run} was not put in ENG-1's row`))).toBe(true);
    // The row has an end: today nothing looks at it again, and Insights keeps waiting on the person.
    const before = insightsOf({ rows: rows(w), days: null, query: { period: 30 }, login: "dev-a", nowMs: w.deps.now() });
    expect(before.you?.waitingNow).toEqual(["ENG-1"]);

    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("insights: 1 run mended");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY, runRecordKey(run), INSIGHTS_TICKETS_KEY]);
    expect(personTurn(w, "ENG-1", run)).toMatchObject({ to: NOW + 220 * MIN, who: "dev-b" });
    expect(rowRun(w, "ENG-1", run)!.rev).toBe(record(w, run).rev);
    const after = insightsOf({ rows: rows(w), days: null, query: { period: 30 }, login: "dev-a", nowMs: w.deps.now() });
    expect(after.you?.waitingNow ?? []).toEqual([]);
    // Mended: its turn is closed, and it is not looked at again.
    w.later(MEND_EVERY_MS);
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY]);
  });

  it("mends a plan approved after the run ended, with who approved it", async () => {
    const w = copy();
    const run = runIdOf(1);
    await send(w, run, "ENG-1");
    w.later(40 * MIN);
    await endAsking(w, run, "plan");
    w.later(DAY);
    await answerLost(w, run, "plan");
    expect(rowRun(w, "ENG-1", run)!.approvals).toEqual([]);
    expect(await mendRowsTick(w.deps)).toBe("insights: 1 run mended");
    expect(rowRun(w, "ENG-1", run)!.approvals).toEqual([{ by: "dev-b", at: NOW + 40 * MIN + DAY }]);
  });

  it("mends the result of a run found lost that came after it was found so", async () => {
    const w = copy();
    const run = runIdOf(1);
    await send(w, run, "ENG-1");
    w.later(40 * MIN);
    await keepRunLost(w.deps, run, "worker_quiet");
    expect(rowRun(w, "ENG-1", run)).toMatchObject({ endedAt: null, lostAt: NOW + 40 * MIN, reason: "lost" });
    // Its result was on its way: it lands, and its write to the rows fails.
    w.later(MIN);
    w.rowsDown(true);
    await keepRunEnd(w.deps, run, [], [], { ending: { note: "pr_opened", reason: "pr_opened" }, pr: { url: `https://github.com/${REPO}/pull/7`, openedAt: NOW + 30 * MIN, added: false } });
    w.rowsDown(false);
    expect(record(w, run).endedAt).toBe(NOW + 41 * MIN);
    expect(rowRun(w, "ENG-1", run)!.pr).toBeNull();

    expect(await mendRowsTick(w.deps)).toBe("insights: 1 run mended");
    expect(rowRun(w, "ENG-1", run)).toMatchObject({ endedAt: NOW + 41 * MIN, reason: "pr_opened", pr: { url: `https://github.com/${REPO}/pull/7` } });
  });

  it("costs an ended run whose row is not behind one read of its record and no write", async () => {
    const w = copy();
    const run = runIdOf(1);
    await send(w, run, "ENG-1");
    w.later(40 * MIN);
    await endAsking(w, run);
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY, runRecordKey(run)]);
    expect(w.puts).toEqual([]);
  });

  it("looks at an ended run only within 30 days of its end, as the ask is kept", async () => {
    const w = copy();
    const asked = runIdOf(1);
    const lost = runIdOf(2);
    await send(w, asked, "ENG-1");
    await send(w, lost, "ENG-2");
    w.later(40 * MIN);
    await endAsking(w, asked);
    await keepRunLost(w.deps, lost, "worker_quiet");
    // Still within the bound.
    w.later(MEND_LATE_MS - MIN);
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets.filter((key) => key !== INSIGHTS_TICKETS_KEY).sort()).toEqual([runRecordKey(asked), runRecordKey(lost)].sort());
    // Past it: nothing is read but the rows.
    w.later(MEND_EVERY_MS);
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY]);
    expect(MEND_LATE_MS).toBe(30 * DAY);
  });

  it("looks at the runs with no end first, in their turn, and at the ended ones in what they leave and in one place at least", async () => {
    const w = copy();
    // Four runs still going and four that ended with a person's turn open: more than a pass reads.
    const going = [1, 2, 3, 4].map(runIdOf);
    const ended = [5, 6, 7, 8].map(runIdOf);
    for (const [i, run] of [...going, ...ended].entries()) await send(w, run, `ENG-${i + 1}`);
    w.later(40 * MIN);
    for (const run of ended) await endAsking(w, run);
    const readIn = () => w.gets.filter((key) => key.startsWith("config/insights/runs/")).map((key) => key.slice("config/insights/runs/".length, -".json".length));
    w.clear();
    await mendRowsTick(w.deps);
    const first = readIn();
    expect(first).toHaveLength(MEND_PER_PASS);
    // Every run with no end in the first pass, as today, and the ended ones after them.
    expect(first.slice(0, 4).sort()).toEqual(going);
    expect(ended).toEqual(expect.arrayContaining(first.slice(4)));
    // The other ended ones in the next: none waits a second pass.
    w.later(MEND_EVERY_MS);
    w.clear();
    await mendRowsTick(w.deps);
    expect(new Set([...first, ...readIn()])).toEqual(new Set([...going, ...ended]));

    // Seven runs with no end, more than a pass reads by themselves: all seven are looked at in two
    // passes, as today, and an ended one still gets one place in each.
    const busy = copy();
    const many = [1, 2, 3, 4, 5, 6, 7].map(runIdOf);
    const two = [8, 9].map(runIdOf);
    for (const [i, run] of [...many, ...two].entries()) await send(busy, run, `ENG-${i + 1}`);
    busy.later(40 * MIN);
    for (const run of two) await endAsking(busy, run);
    const seen: string[] = [];
    for (let pass = 0; pass < 2; pass++) {
      busy.clear();
      await mendRowsTick(busy.deps);
      const read = busy.gets.filter((key) => key.startsWith("config/insights/runs/")).map((key) => key.slice("config/insights/runs/".length, -".json".length));
      expect(read).toHaveLength(MEND_PER_PASS);
      expect(read.filter((run) => two.includes(run))).toHaveLength(1);
      seen.push(...read);
      busy.later(MEND_EVERY_MS);
    }
    expect(new Set(seen)).toEqual(new Set([...many, ...two]));
  });

  it("mends an answer on a record and a row from before records counted their writes, and only when the record says more", async () => {
    const w = copy();
    const run = runIdOf(1);
    const started = runStarted(run, NOW, "subscription", { ticket: "ENG-1", kind: "code", repos: [REPO], model: null, effort: null, sentBy: "dev-a", sentAt: NOW });
    const ended = runEnded(started, run, NOW + 40 * MIN, {
      ending: { note: "questions", reason: "question" },
      steps: [{ k: "person", from: NOW + 20 * MIN, to: null, turn: "questions", askId: ASK }],
    })!;
    // As kept before revisions: no count on either.
    const { rev: _none, ...old } = ended;
    w.bucket.saved.set(INSIGHTS_TICKETS_KEY, withRowRun(null, "ENG-1", null, rowRunOf(ended), NOW + 40 * MIN));
    w.bucket.saved.set(runRecordKey(run), old);
    w.later(60 * MIN);
    w.clear();
    expect(await mendRowsTick(w.deps)).toBe("");
    expect(w.gets).toEqual([INSIGHTS_TICKETS_KEY, runRecordKey(run)]);
    expect(w.puts).toEqual([]);

    const answered = runAnswered(ended, run, { askId: ASK, turn: "questions", at: NOW + 50 * MIN, by: "dev-b" })!;
    const { rev: _also, ...oldAnswered } = answered;
    w.bucket.saved.set(runRecordKey(run), oldAnswered);
    w.later(MEND_EVERY_MS);
    expect(await mendRowsTick(w.deps)).toBe("insights: 1 run mended");
    expect(rowRun(w, "ENG-1", run)).toMatchObject({ rev: 0, endedAt: NOW + 40 * MIN });
    expect(personTurn(w, "ENG-1", run)).toMatchObject({ to: NOW + 50 * MIN, who: "dev-b" });
  });
});

describe("a ticket taken off Autopilot in Linear, behind 40 newer labelled tickets", () => {
  const DAY = 86_400_000;
  const ticket = (n: number, change: Partial<BoardIssue> = {}): BoardIssue => ({
    id: `issue-${n}`,
    identifier: `ENG-${n}`,
    title: `Ticket ${n}`,
    url: `https://linear.app/example/issue/ENG-${n}`,
    updatedAt: new Date(NOW - n * 60 * MIN).toISOString(),
    stateType: "started",
    notes: [],
    ...change,
  });
  /** 40 newer labelled tickets, each with no row. */
  const newer = Array.from({ length: 40 }, (_, i) => ticket(i + 1));
  /** A row for a ticket whose one run started and ended `endedAgo` ago, with a pull request when `pull` is given. */
  function withRow(w: Copy, key: string, runId: string, endedAgo: number | null, pull?: number) {
    const started = nextRev(null, runStarted(runId, NOW - (endedAgo ?? 0) - 30 * MIN, "subscription", { ticket: key, kind: "code", repos: [REPO], model: null, effort: null, sentBy: null, sentAt: null }));
    const pr = pull === undefined ? {} : { pr: { url: `https://github.com/${REPO}/pull/${pull}`, openedAt: null, added: false } };
    const record = endedAgo === null ? started : nextRev(started, runEnded(started, runId, NOW - endedAgo, { ending: { note: "pr_opened", reason: "pr_opened" }, ...pr })!);
    const doc = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY)) ?? null;
    w.bucket.saved.set(INSIGHTS_TICKETS_KEY, withRowRun(doc, key, null, rowRunOf(record), NOW - (endedAgo ?? 0)));
  }
  const rowOf = (w: Copy, key: string) => readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY))!.rows.find((row) => row.key === key)!;
  function labelledCopy(change: Partial<World> = {}) {
    const w = copy();
    Object.assign(w.world, { board: newer, ...change });
    return w;
  }

  it("is never judged by Home's board today, and is dropped at its last sign once the whole list is read", async () => {
    const w = labelledCopy();
    withRow(w, "ENG-100", runIdOf(1), 10 * DAY);
    // Home's board: its 40 newest, so not whole, and the row is older than all of them.
    await keepBoardDrops(w.deps, newer, false);
    expect(rowOf(w, "ENG-100").dropped).toBeNull();

    expect(await labelledTick(w.deps)).toBe("insights: 1 ticket row judged by the labelled tickets");
    expect(rowOf(w, "ENG-100").dropped).toEqual({ at: NOW - 10 * DAY });
    expect(w.asked.filter((one) => one.startsWith("linear labelled"))).toEqual(["linear labelled ENG autopilot page 0"]);
    expect(noted(w.deps).some((line) => line.includes("the 40 labelled tickets changed 1 ticket row: ENG-100"))).toBe(true);
    // Once an hour by a copy.
    w.later(LABELLED_EVERY_MS - MIN);
    expect(await labelledTick(w.deps)).toBe("");
    expect(w.asked.filter((one) => one.startsWith("linear labelled"))).toHaveLength(1);
    expect(LABELLED_EVERY_MS).toBe(60 * MIN);
  });

  it("follows the pages to the end, and judges nothing when a page fails or the pages run past eight", async () => {
    const paged = labelledCopy({ labelledPage: 10 });
    withRow(paged, "ENG-100", runIdOf(1), 10 * DAY);
    expect(await labelledTick(paged.deps)).toBe("insights: 1 ticket row judged by the labelled tickets");
    expect(paged.asked.filter((one) => one.startsWith("linear labelled"))).toHaveLength(4);

    const failing = labelledCopy({ labelledPage: 10, labelledError: { page: 2, error: new Error("Linear said 500") } });
    withRow(failing, "ENG-100", runIdOf(1), 10 * DAY);
    expect(await labelledTick(failing.deps)).toBe("");
    expect(rowOf(failing, "ENG-100").dropped).toBeNull();
    expect(noted(failing.deps).some((line) => /the labelled tickets were not read, so no row is judged by them this hour: Error: Linear said 500/.test(line))).toBe(true);

    const long = labelledCopy({ labelledPage: 4 });
    withRow(long, "ENG-100", runIdOf(1), 10 * DAY);
    expect(await labelledTick(long.deps)).toBe("");
    expect(long.asked.filter((one) => one.startsWith("linear labelled"))).toHaveLength(LABELLED_PAGES);
    expect(rowOf(long, "ENG-100").dropped).toBeNull();
    expect(noted(long.deps).some((line) => line.includes("the labelled tickets were not read to their end (32 read)"))).toBe(true);
    expect([LABELLED_PAGE, LABELLED_PAGES]).toEqual([250, 8]);
  });

  it("leaves alone a row still on the list and open, one merged, and one with a run going", async () => {
    const w = labelledCopy({ labelled: [...newer, ticket(101, { updatedAt: new Date(NOW - 20 * DAY).toISOString() })] });
    withRow(w, "ENG-101", runIdOf(1), 20 * DAY);
    withRow(w, "ENG-102", runIdOf(2), 9 * DAY, 7);
    const merged = readInsightsRows(w.bucket.saved.get(INSIGHTS_TICKETS_KEY));
    w.bucket.saved.set(INSIGHTS_TICKETS_KEY, withRowMerge(merged, "ENG-102", { url: `https://github.com/${REPO}/pull/7`, at: NOW - 8 * DAY, by: "dev-a", how: "github" }, NOW - 8 * DAY));
    withRow(w, "ENG-103", runIdOf(3), null);
    w.clear();
    expect(await labelledTick(w.deps)).toBe("");
    for (const key of ["ENG-101", "ENG-102", "ENG-103"]) expect(rowOf(w, key).dropped).toBeNull();
    expect(w.puts).toEqual([]);
  });

  it("asks nothing while the team is not known, or with too little of the function's time left, and is in the tick", async () => {
    const w = labelledCopy();
    withRow(w, "ENG-100", runIdOf(1), 10 * DAY);
    expect(await labelledTick(w.deps, { teamKnown: false })).toBe("");
    expect(await labelledTick(w.deps, { timeLeft: () => 19_000 })).toBe("");
    expect(w.asked.filter((one) => one.startsWith("linear labelled"))).toEqual([]);
    expect((await tick(w.deps, { timeLeft: () => 50_000 })).outcome).toContain("insights: 1 ticket row judged by the labelled tickets");
    expect(rowOf(w, "ENG-100").dropped).toEqual({ at: NOW - 10 * DAY });
  });
});
