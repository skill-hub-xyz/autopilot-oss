import { describe, expect, it, vi } from "vitest";
import {
  INSIGHTS_DAYS_KEY,
  USAGE_ROLLUP_KEY,
  pullMergeKey,
  readInsightsDays,
  readPullMerge,
  readRunRecord,
  readUsageRollup,
  runRecordKey,
  RESULT_STEPS_SHARE,
  WORKER_BODY_MAX_BYTES,
  fitResultSteps,
  signRunToken,
  type CodeClaims,
  type RunResult,
  type RunStep,
} from "@autopilot/core";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import { handle } from "../src/handler";
import { HOME_DAY_RETRY_MS, HOME_DAY_TICK_MS, homeDayByTick, keepBusiest, keepHomeDay, keepMerge } from "../src/insights-days";
import { START_KEEPING_MS, launchTask } from "../src/launch";
import * as say from "../src/messages";
import type { Deps, StartJob } from "../src/ports";
import { keepRunAnswer, keepRunEnd, keepRunLost, keepRunStart, keepRunStop } from "../src/run-record";
import { BASE, BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, noted, setup, taggedObjects } from "./world";

/**
 * What Insights keeps as it happens (part 1): how a run ended, its pull request and steps with
 * its result; who stopped it, its worker found gone, and each answer, as they happen; who pressed
 * Merge; Home's four numbers once a day; the most runs at once. Every figure is made up.
 */

const RUN = "39319cefdfcc";
const TASK = "d1a03248dd314679b794e2cea585524b";
const MIN = 60_000;

function withBucket(deps: Deps, bucket: ReturnType<typeof taggedObjects>) {
  (deps.ui as { development: unknown }).development = { writes: bucket };
}

const claims: CodeClaims = { v: 1, runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: BRANCH, exp: NOW / 1000 + 3600 };

async function report(result: unknown, bucket: ReturnType<typeof taggedObjects>, given: CodeClaims = claims) {
  const notes: BoardNote[] = [{ id: "n1", body: say.startedComment({ repo: REPO, branch: BRANCH, runId: RUN, taskId: TASK }), createdAt: new Date(NOW - 30 * MIN).toISOString() }];
  const ticket: BoardIssue = {
    id: ISSUE_ID,
    identifier: "ENG-42",
    title: "[FE-web] Debounce the search box",
    url: "https://linear.app/example/issue/ENG-42/debounce-the-search-box",
    updatedAt: new Date(NOW - MIN).toISOString(),
    stateType: "started",
    notes,
  };
  const made = setup({ board: [ticket], recentTasks: [{ taskId: TASK, startedBy: "autopilot/eng-42", lastStatus: "RUNNING", runId: RUN }] });
  withBucket(made.deps, bucket);
  made.comments.push(...notes.map((one) => one.body));
  const token = signRunToken(given, RUN_KEY);
  return await http(httpEvent("POST", "/runs/result", JSON.stringify(result), { authorization: `Bearer ${token}` }), made.deps);
}

const recordOf = (bucket: ReturnType<typeof taggedObjects>) => readRunRecord(bucket.saved.get(runRecordKey(RUN)), RUN)!;

describe("a run's result, kept for Insights", () => {
  const steps: RunStep[] = [
    { k: "claude", from: NOW - 30 * MIN, to: NOW - 20 * MIN },
    { k: "limit", from: NOW - 20 * MIN, to: NOW - 15 * MIN },
    { k: "claude", from: NOW - 15 * MIN, to: NOW - 10 * MIN },
    { k: "pr_opened", from: NOW - 11 * MIN },
    { k: "codex", from: NOW - 10 * MIN, to: NOW - 5 * MIN, role: "code", round: 1, verdict: "approved" },
  ];

  it("keeps how it ended, its pull request with when it opened, and its steps without the limit's", async () => {
    const bucket = taggedObjects();
    const result = { status: "pr_opened", summary: "Made it.", prUrl: `https://github.com/${REPO}/pull/7`, steps, stepsCut: 3 };
    expect((await report(result, bucket)).statusCode).toBe(200);
    const record = recordOf(bucket);
    expect(record.ending).toEqual({ note: "pr_opened", reason: "pr_opened" });
    expect(record.pr).toEqual({ url: `https://github.com/${REPO}/pull/7`, openedAt: NOW - 11 * MIN, added: false });
    expect(record.steps.map((step) => step.k)).toEqual(["claude", "claude", "pr_opened", "codex"]);
    expect(record).toMatchObject({ stepsFrom: "worker", stepsCut: 3, endedAt: NOW });
  });

  it("keeps a pull request added to as added, with no opening of its own", async () => {
    const bucket = taggedObjects();
    const url = `https://github.com/${REPO}/pull/7`;
    const adds: CodeClaims = { ...claims, continues: 7 };
    const result = { status: "pr_opened", summary: "Added.", prUrl: url };
    expect((await report(result, bucket, adds)).statusCode).toBe(200);
    expect(recordOf(bucket).pr).toEqual({ url, openedAt: null, added: true });
  });

  it("takes the worker's reason only when a worker may say it, and leaves bad steps out, never the result", async () => {
    const bucket = taggedObjects();
    const result = { status: "blocked", summary: "Claude Code needs answers.", details: ["Which page?"], reason: "question", steps: [{ k: "nonsense", from: 1 }] };
    expect((await report(result, bucket)).statusCode).toBe(200);
    expect(recordOf(bucket)).toMatchObject({ ending: { note: "blocked", reason: "question" }, steps: [], stepsFrom: null, pr: null });

    const other = taggedObjects();
    expect((await report({ status: "failed", summary: "Broke.", reason: "lost", steps: "not a list" }, other)).statusCode).toBe(200);
    expect(recordOf(other).ending).toEqual({ note: "failed", reason: "error" });
  });

  it("never changes a record that has its end already, as one from before these fields has", async () => {
    const bucket = taggedObjects(new Map([[runRecordKey(RUN), { v: 1, runId: RUN, startedAt: NOW - 9 * MIN, endedAt: NOW - MIN }]]));
    expect((await report({ status: "pr_opened", summary: "Made it.", prUrl: `https://github.com/${REPO}/pull/7`, steps }, bucket)).statusCode).toBe(200);
    expect(recordOf(bucket)).toMatchObject({ endedAt: NOW - MIN, ending: null, pr: null, steps: [] });
  });
});

describe("a result's steps never cost the run its result", () => {
  const manySteps: RunStep[] = Array.from({ length: 200 }, (_, i) => ({ k: "codex" as const, from: NOW - 400 * MIN + i * MIN, to: NOW - 399 * MIN + i * MIN, role: "code" as const, round: 1, verdict: "changes" as const }));
  /** A result whose summary and details fill it to `bytes` without its steps. */
  const sized = (bytes: number): RunResult => {
    const base: RunResult = { status: "pr_opened", summary: "Made it.", prUrl: `https://github.com/${REPO}/pull/7`, details: [] };
    const room = bytes - JSON.stringify(base).length;
    const details = Array.from({ length: Math.ceil(room / 480) }, () => "d".repeat(470));
    return { ...base, details };
  };

  it("keeps the steps of an ordinary result, and leaves them out of one near the limit, saying how many", () => {
    const ordinary = { ...sized(20_000), steps: manySteps };
    expect(fitResultSteps(ordinary)).toBe(ordinary);
    const near = { ...sized(Math.round(WORKER_BODY_MAX_BYTES * RESULT_STEPS_SHARE) - 2_000), steps: manySteps, stepsCut: 4 };
    const fitted = fitResultSteps(near);
    expect(fitted.steps).toBeUndefined();
    expect(fitted.stepsCut).toBe(204);
    expect({ ...fitted, stepsCut: undefined }).toEqual({ ...near, steps: undefined, stepsCut: undefined });
  });

  it("has the control function take a result near the limit once its steps are left out, and refuse what is over the one limit", async () => {
    const near = { ...sized(Math.round(WORKER_BODY_MAX_BYTES * RESULT_STEPS_SHARE) - 2_000), steps: manySteps };
    expect(Buffer.byteLength(JSON.stringify(near))).toBeGreaterThan(WORKER_BODY_MAX_BYTES);
    const bucket = taggedObjects();
    expect((await report(fitResultSteps(near), bucket)).statusCode).toBe(200);
    expect(recordOf(bucket)).toMatchObject({ endedAt: NOW, stepsFrom: null, pr: { url: `https://github.com/${REPO}/pull/7` } });
    // The worker's limit is the control function's: one byte over it is refused.
    const over = sized(WORKER_BODY_MAX_BYTES + 5_000);
    expect(Buffer.byteLength(JSON.stringify(over))).toBeGreaterThan(WORKER_BODY_MAX_BYTES);
    expect((await report(over, taggedObjects())).statusCode).toBe(413);
  });
});

describe("what happens to a run outside its worker, kept on its record", () => {
  it("keeps who stopped it, its answers, and a run found gone, whatever the record holds", async () => {
    const { deps } = setup();
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepRunStop(deps, RUN, "dev-b");
    await keepRunAnswer(deps, RUN, { askId: "ask-1", turn: "plan", at: NOW, by: "dev-a", verdict: "approved" });
    await keepRunLost(deps, RUN, "worker_quiet");
    expect(recordOf(bucket)).toMatchObject({
      startedAt: null,
      stoppedBy: "dev-b",
      stoppedAt: NOW,
      lostAt: NOW,
      ending: { note: "worker_quiet", reason: "lost" },
      answers: [{ askId: "ask-1", turn: "plan", by: "dev-a", verdict: "approved" }],
    });
    // Its start, found late, is filled in with the rest kept.
    await keepRunStart(deps, RUN, { ticket: "ENG-42", kind: "code", repos: [REPO], model: null, effort: null, sentBy: null, sentAt: null });
    expect(recordOf(bucket)).toMatchObject({ startedAt: NOW, stoppedBy: "dev-b", answers: [{ askId: "ask-1" }] });
  });

  it("loses neither of two writers at once: an answer and the run's end", async () => {
    const { deps } = setup();
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepRunStart(deps, RUN, { ticket: "ENG-42", kind: "code", repos: [REPO], model: null, effort: null, sentBy: null, sentAt: null });
    await Promise.all([
      keepRunAnswer(deps, RUN, { askId: "ask-1", turn: "questions", at: NOW, by: "dev-a" }),
      keepRunEnd(deps, RUN, [], [], { ending: { note: "blocked", reason: "question" } }),
      keepRunStop(deps, RUN, "dev-b"),
    ]);
    expect(recordOf(bucket)).toMatchObject({ endedAt: NOW, stoppedBy: "dev-b", ending: { reason: "question" }, answers: [{ askId: "ask-1" }] });
  });

  it("notes a record it could not keep, and fails nothing", async () => {
    const { deps } = setup();
    const bucket = taggedObjects();
    bucket.putJsonIf = async () => {
      throw new Error("S3 is down");
    };
    withBucket(deps, bucket);
    (deps as { sleep: Deps["sleep"] }).sleep = async () => {};
    await expect(keepRunStop(deps, RUN, "dev-b")).resolves.toBeUndefined();
    expect(deps.recent.list().some((one) => /who stopped run/.test(one.outcome))).toBe(true);
  });
});

describe("a launch never waits long on what Insights keeps of its start", () => {
  const job: StartJob = { kind: "start", candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] }, deliveryId: "delivery-1", baseUrl: BASE, receivedAt: NOW };
  const startedNotes = (comments: readonly string[]) => comments.filter((body) => say.readNote(body)?.state === "started");

  it("tells the ticket once, with the run's record, its place in the sums and the most at once kept, and leaves no timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { deps, comments } = setup();
      const bucket = taggedObjects();
      withBucket(deps, bucket);
      const outcome = (await handle(job, deps)) as { outcome: string; runId: string };
      expect(outcome.outcome).toBe("started");
      expect(startedNotes(comments)).toHaveLength(1);
      expect(readRunRecord(bucket.saved.get(runRecordKey(outcome.runId)), outcome.runId)).toMatchObject({ ticket: "ENG-42", startedAt: NOW });
      expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.open!.map((one) => one.runId)).toEqual([outcome.runId]);
      expect(readInsightsDays(bucket.saved.get(INSIGHTS_DAYS_KEY))!.days[0]!.busiest).toBe(1);
      // The limit's timer ended with the keeping: nothing is left to hold a process open.
      expect(vi.getTimerCount()).toBe(0);
      expect(START_KEEPING_MS).toBe(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the ticket within the limit when the record's write never answers, and the rest goes on by itself, throwing nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { deps, comments } = setup();
      const bucket = taggedObjects();
      // The run record's write hangs until let go, then fails: as a request no one answers.
      let release!: (error: Error) => void;
      const hung = new Promise<never>((_resolve, reject) => {
        release = reject;
      });
      hung.catch(() => undefined);
      const put = bucket.putJsonIf;
      bucket.putJsonIf = async (key, value, condition) => (key.startsWith("config/insights/runs/") ? await hung : await put(key, value, condition));
      withBucket(deps, bucket);
      let settled = false;
      const launch = (handle(job, deps) as Promise<{ outcome: string; runId: string }>).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(START_KEEPING_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const outcome = await launch;
      expect(outcome.outcome).toBe("started");
      expect(startedNotes(comments)).toHaveLength(1);
      expect(noted(deps).some((line) => /launch \| .*not kept within 10 s/.test(line))).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // The write fails at last: noted, never thrown, and the sums and the most at once are kept after it.
      release(new Error("the bucket never answered"));
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(noted(deps).some((line) => line.includes(`the start of run ${outcome.runId} was not recorded`))).toBe(true);
      expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.open!.map((one) => one.runId)).toEqual([outcome.runId]);
      expect(readInsightsDays(bucket.saved.get(INSIGHTS_DAYS_KEY))!.days[0]!.busiest).toBe(1);
      expect(startedNotes(comments)).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      vi.useRealTimers();
    }
  });

  it("answers a task of no ticket within the same limit when the daily lines' write never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { deps } = setup();
      const bucket = taggedObjects();
      bucket.putJsonIf = async () => await new Promise<never>(() => undefined);
      withBucket(deps, bucket);
      let settled = false;
      const outcome = launchTask({ deps, claims: { v: 1, kind: "draft", runId: "0123456789ab", repos: [REPO] }, baseUrl: BASE }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(START_KEEPING_MS);
      expect(settled).toBe(true);
      expect(await outcome).toMatchObject({ outcome: "started", runId: "0123456789ab" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("who pressed Merge", () => {
  it("keeps the first merge of a pull request, with who and how", async () => {
    const { deps } = setup();
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepMerge(deps, { owner: "example-org", name: "web", number: 7, ticket: "ENG-42", by: "dev-a", how: "after_fix" });
    await keepMerge(deps, { owner: "example-org", name: "web", number: 7, ticket: "ENG-42", by: "dev-b", how: "autopilot" });
    expect(readPullMerge(bucket.saved.get(pullMergeKey("example-org", "web", 7)!))).toEqual({
      v: 1,
      repo: "example-org/web",
      number: 7,
      ticket: "ENG-42",
      mergedAt: NOW,
      mergedBy: "dev-a",
      how: "after_fix",
    });
  });
});

describe("Insights' daily lines", () => {
  const home = { openTickets: 9, ready: 3, openPulls: 4, shippedWeek: 2, drafts: 1, oldestOpenAt: null };
  const lateInDay = Date.UTC(2027, 0, 15, 21, 0, 0);

  it("keeps Home's numbers once a day, and the most runs at once", async () => {
    const { deps, world } = setup();
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepHomeDay(deps, home);
    await keepHomeDay(deps, { ...home, openTickets: 1 });
    world.running = 3;
    await keepBusiest(deps);
    world.running = 2;
    await keepBusiest(deps);
    world.running = 0;
    await keepBusiest(deps);
    const days = readInsightsDays(bucket.saved.get(INSIGHTS_DAYS_KEY))!;
    expect(days.days).toEqual([{ day: "2027-01-15", home: { ...home, at: new Date(NOW).toISOString() }, busiest: 3 }]);
  });

  it("has the tick build Home once, late in a day that has no line, and never while the team is not known", async () => {
    const { deps } = setup();
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    let builds = 0;
    const build = async () => {
      builds += 1;
      await keepHomeDay(deps, home);
    };
    // Early in the day: nothing.
    expect(await homeDayByTick(deps, build)).toBe("");
    (deps as { now: () => number }).now = () => lateInDay;
    expect(await homeDayByTick(deps, build, { teamKnown: false })).toBe("");
    expect(builds).toBe(0);
    expect(await homeDayByTick(deps, build)).toBe("Home's numbers kept for the day");
    expect(await homeDayByTick(deps, build)).toBe("");
    expect(builds).toBe(1);
    expect(readInsightsDays(bucket.saved.get(INSIGHTS_DAYS_KEY))!.days[0]!.home).toMatchObject({ openTickets: 9 });
  });

  it("does not build when another copy kept the day's line, and a failed build fails nothing", async () => {
    const { deps } = setup();
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    (deps as { now: () => number }).now = () => lateInDay;
    const other = setup().deps;
    withBucket(other, bucket);
    (other as { now: () => number }).now = () => lateInDay;
    await keepHomeDay(other, home);
    let builds = 0;
    expect(await homeDayByTick(deps, async () => void (builds += 1))).toBe("");
    expect(builds).toBe(0);

    const fresh = setup().deps;
    withBucket(fresh, taggedObjects());
    (fresh as { now: () => number }).now = () => lateInDay;
    expect(await homeDayByTick(fresh, async () => Promise.reject(new Error("Linear is down")))).toBe("");
    expect(fresh.recent.list().some((one) => /did not keep Home.s numbers/.test(one.outcome))).toBe(true);
    expect(HOME_DAY_TICK_MS).toBeLessThanOrEqual(20_000);
  });

  /** A copy late in the day whose clock the test moves. */
  function lateCopy() {
    const made = setup();
    const bucket = taggedObjects();
    withBucket(made.deps, bucket);
    const clock = { at: lateInDay };
    (made.deps as { now: () => number }).now = () => clock.at;
    return { deps: made.deps, bucket, clock };
  }

  it("tries again, no sooner than 30 minutes on, after a try that kept no line, and stops once one has", async () => {
    const { deps, bucket, clock } = lateCopy();
    const read = bucket.getJsonTagged;
    let down = true;
    bucket.getJsonTagged = async (key, options) => {
      if (down && key === INSIGHTS_DAYS_KEY) throw new Error("S3 is down");
      return await read(key, options);
    };
    let builds = 0;
    const build = async () => {
      builds += 1;
      await keepHomeDay(deps, home);
    };
    expect(await homeDayByTick(deps, build)).toBe("");
    down = false;
    clock.at += HOME_DAY_RETRY_MS - MIN;
    expect(await homeDayByTick(deps, build)).toBe("");
    expect(builds).toBe(0);
    clock.at += MIN;
    expect(await homeDayByTick(deps, build)).toBe("Home's numbers kept for the day");
    clock.at += HOME_DAY_RETRY_MS;
    expect(await homeDayByTick(deps, build)).toBe("");
    expect(builds).toBe(1);
    expect(HOME_DAY_RETRY_MS).toBe(30 * MIN);
  });

  it("tries again after a build that failed, or kept the line without all four numbers", async () => {
    const { deps, clock } = lateCopy();
    let builds = 0;
    expect(await homeDayByTick(deps, async () => void (builds += 1, await Promise.reject(new Error("Linear is down"))))).toBe("");
    clock.at += HOME_DAY_RETRY_MS;
    // GitHub could not be counted: the line is kept with three numbers, and a later build may know more.
    expect(await homeDayByTick(deps, async () => void (builds += 1, await keepHomeDay(deps, { ...home, openPulls: null })))).toBe("");
    clock.at += HOME_DAY_RETRY_MS;
    expect(await homeDayByTick(deps, async () => void (builds += 1, await keepHomeDay(deps, home)))).toBe("Home's numbers kept for the day");
    expect(builds).toBe(3);
  });

  it("never starts a build on top of one that is late and still going, and tries again once it ended without the line", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { deps, bucket, clock } = lateCopy();
      let builds = 0;
      let finish!: (error: Error) => void;
      const slow = () => {
        builds += 1;
        return new Promise<void>((_resolve, reject) => {
          finish = reject;
        });
      };
      const first = homeDayByTick(deps, slow);
      await vi.advanceTimersByTimeAsync(HOME_DAY_TICK_MS);
      expect(await first).toBe("");
      expect(vi.getTimerCount()).toBe(0);
      // Long past the wait, it is still going: no second build.
      clock.at += 2 * HOME_DAY_RETRY_MS;
      expect(await homeDayByTick(deps, slow)).toBe("");
      expect(builds).toBe(1);
      // It ends at last, without the line: noted, never thrown, and the next tick tries again.
      finish(new Error("GitHub is down"));
      await vi.advanceTimersByTimeAsync(0);
      expect(noted(deps).some((line) => /did not keep Home.s numbers/.test(line))).toBe(true);
      expect(await homeDayByTick(deps, async () => void (builds += 1, await keepHomeDay(deps, home)))).toBe("Home's numbers kept for the day");
      expect(builds).toBe(2);
      expect(readInsightsDays(bucket.saved.get(INSIGHTS_DAYS_KEY))!.days[0]!.home).toMatchObject({ openTickets: 9 });
    } finally {
      vi.useRealTimers();
    }
  });
});
