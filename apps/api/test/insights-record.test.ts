import { describe, expect, it } from "vitest";
import {
  INSIGHTS_DAYS_KEY,
  pullMergeKey,
  readInsightsDays,
  readPullMerge,
  readRunRecord,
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
import { HOME_DAY_TICK_MS, homeDayByTick, keepBusiest, keepHomeDay, keepMerge } from "../src/insights-days";
import * as say from "../src/messages";
import type { Deps } from "../src/ports";
import { keepRunAnswer, keepRunEnd, keepRunLost, keepRunStart, keepRunStop } from "../src/run-record";
import { BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, setup, taggedObjects } from "./world";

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
});
