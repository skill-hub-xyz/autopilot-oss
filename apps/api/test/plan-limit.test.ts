import { describe, expect, it } from "vitest";
import {
  PLAN_LIMIT_KEY,
  USAGE_ROLLUP_KEY,
  readUsagePage,
  readUsageRollup,
  planLimitKey,
  readPlanLimitDoc,
  readRunRecord,
  runRecordKey,
  signRunToken,
  type CodeClaims,
  type LimitReading,
  type SessionUsage,
} from "@autopilot/core";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import { SENT_WITHIN_MS, sentOf } from "../src/claude-choice";
import * as say from "../src/messages";
import { keepReadings, limitOfPlan, planLimitView, usagePageView } from "../src/plan-limit";
import type { Deps } from "../src/ports";
import { keepRunEnd, keepRunStart } from "../src/run-record";
import { FAILED_TRIES } from "../src/try-again";
import { closeStoppedRun, keepTaskUsage, keepUsage, openRun, readUsageWindow } from "../src/usage-rollup";
import { WEB_ROUTES } from "../src/web";
import { BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, setup, taggedObjects } from "./world";

/**
 * The Claude plan's limit as runs read it (core's plan-limit.ts), and a run's own record: the
 * readings come with what each session used, the latest goes to Runners and the Send sheet, and
 * the run's start and its waits on the limit are kept with the run. Every figure is made up.
 */

const RUN = "39319cefdfcc";
const EARLIER = "aaaaaaaaaaaa";
const TASK = "d1a03248dd314679b794e2cea585524b";

const reading = (minutesAgo: number, share: number): LimitReading => ({
  at: NOW - minutesAgo * 60_000,
  status: "allowed",
  limiting: "seven_day",
  windows: [{ name: "seven_day", share, resetsAt: NOW + 86_400_000, status: "allowed" }],
});

const work = (limits?: LimitReading[]): SessionUsage => ({
  company: "anthropic",
  step: "work",
  model: "claude-opus-5-5",
  effort: "max",
  costUsd: 1,
  tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
  turns: 3,
  ms: 60_000,
  ...(limits ? { limits } : {}),
});

function withBucket(deps: Deps, bucket: ReturnType<typeof taggedObjects>) {
  (deps.ui as { development: unknown }).development = { writes: bucket };
}

const claims: CodeClaims = { v: 1, runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: BRANCH, exp: NOW / 1000 + 3600 };

async function report(result: unknown, bucket: ReturnType<typeof taggedObjects>) {
  const notes: BoardNote[] = [{ id: "n1", body: say.startedComment({ repo: REPO, branch: BRANCH, runId: RUN, taskId: TASK }), createdAt: new Date(NOW - 1_800_000).toISOString() }];
  const ticket: BoardIssue = {
    id: ISSUE_ID,
    identifier: "ENG-42",
    title: "[FE-web] Replace manifest placeholders",
    url: "https://linear.app/example/issue/ENG-42/replace-manifest-placeholders",
    updatedAt: new Date(NOW - 60_000).toISOString(),
    stateType: "started",
    notes,
  };
  const made = setup({ board: [ticket], recentTasks: [{ taskId: TASK, startedBy: "autopilot/eng-42", lastStatus: "RUNNING", runId: RUN }] });
  withBucket(made.deps, bucket);
  made.comments.push(...notes.map((one) => one.body));
  const token = signRunToken(claims, RUN_KEY);
  return await http(httpEvent("POST", "/runs/result", JSON.stringify(result), { authorization: `Bearer ${token}` }), made.deps);
}

describe("the plan's limit, kept as runs hand it in", () => {
  it("keeps a run's readings once, and the latest is what the page reads", async () => {
    const bucket = taggedObjects();
    const result = {
      status: "pr_opened",
      summary: "Made it.",
      prUrl: `https://github.com/${REPO}/pull/7`,
      usage: [work([reading(20, 0.3), reading(5, 0.41)])],
      waits: [{ step: "work", from: NOW - 600_000, to: NOW - 300_000, window: "five_hour" }],
    };
    expect((await report(result, bucket)).statusCode).toBe(200);
    const kept = readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!;
    expect(kept.readings.map((one) => one.at)).toEqual([NOW - 1_200_000, NOW - 300_000]);
    expect(kept.latest).toMatchObject({ runId: RUN, at: NOW - 300_000 });
    // Handed in again: nothing changes.
    const once = structuredClone(bucket.saved.get(PLAN_LIMIT_KEY));
    expect((await report(result, bucket)).statusCode).toBe(200);
    expect(bucket.saved.get(PLAN_LIMIT_KEY)).toEqual(once);
    // The run's own record has its wait, as a step with its start, end and window.
    const record = readRunRecord(bucket.saved.get(runRecordKey(RUN)), RUN)!;
    expect(record.waits).toEqual([{ step: "work", from: NOW - 600_000, to: NOW - 300_000, window: "five_hour" }]);
    expect(record.endedAt).toBe(NOW);
  });

  it("answers the page with the latest reading, without the run that took it", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    expect(await planLimitView(deps)).toEqual({ billing: "subscription", reading: null, from: null, fresh: { state: "idle", at: null, failed: null }, read: true });
    await keepReadings(deps, RUN, [work([reading(5, 0.41)])]);
    await keepReadings(deps, EARLIER, [work([reading(50, 0.2)])]);
    const view = await planLimitView(deps);
    expect(view).toEqual({ billing: "subscription", reading: reading(5, 0.41), from: { kind: "run", ticket: null }, fresh: { state: "idle", at: null, failed: null }, read: true });
    expect(WEB_ROUTES.some((route) => route.method === "GET" && route.path === "/api/usage/limit")).toBe(true);
    // A session that read nothing adds nothing.
    await keepReadings(deps, "bbbbbbbbbbbb", [work()]);
    expect(readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!.ids).toEqual([RUN, EARLIER]);
  });

  it("never fails when the bucket does, and says the limit could not be read", async () => {
    const { deps } = setup({});
    (deps.ui as { development: unknown }).development = {
      writes: {
        getJsonTagged: async () => {
          throw new Error("S3 is down");
        },
        putJsonIf: async () => null,
      },
    };
    await keepReadings(deps, RUN, [work([reading(5, 0.41)])]);
    await keepRunStart(deps, RUN, { ticket: "ENG-42", kind: "code", repos: [REPO], model: "claude-opus-5-5", effort: "max", sentBy: null, sentAt: null });
    await keepRunEnd(deps, RUN, [], []);
    expect(await planLimitView(deps)).toEqual({ billing: "subscription", reading: null, from: null, fresh: { state: "idle", at: null, failed: null }, read: false });
  });

  it("says kept readings that do not read could not be read, and keeps a copy of them before it starts again", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const later = { v: 2, held: "by a later version" };
    bucket.saved.set(PLAN_LIMIT_KEY, structuredClone(later));
    // Not "no reading yet": the same as a bucket that cannot be read.
    expect(await planLimitView(deps)).toEqual({ billing: "subscription", reading: null, from: null, fresh: { state: "idle", at: null, failed: null }, read: false });
    await keepReadings(deps, RUN, [work([reading(5, 0.41)])]);
    const copies = [...bucket.saved.keys()].filter((key) => key.startsWith("config/insights/limit-unreadable-"));
    expect(copies).toHaveLength(1);
    expect(bucket.saved.get(copies[0]!)).toEqual(later);
    expect(deps.recent.list().some((one) => one.outcome.includes(`kept as ${copies[0]}`))).toBe(true);
    expect(readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!.ids).toEqual([RUN]);
    expect(await planLimitView(deps)).toMatchObject({ reading: reading(5, 0.41), read: true });

    // A person's own plan: the copy is kept beside theirs.
    const person = 4242;
    bucket.saved.set(planLimitKey(person), { v: 1, readings: "not a list" });
    expect(await limitOfPlan(deps, person, "subscription")).toMatchObject({ reading: null, read: false });
    await keepReadings(deps, EARLIER, [work([reading(5, 0.2)])], { plan: person });
    expect([...bucket.saved.keys()].filter((key) => key.startsWith(`config/usage/plans/${person}/limit-unreadable-`))).toHaveLength(1);
    expect(await limitOfPlan(deps, person, "subscription")).toMatchObject({ reading: reading(5, 0.2), read: true });
  });

  it("leaves kept readings that do not read as they are when no copy of them can be kept", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    bucket.saved.set(PLAN_LIMIT_KEY, { v: 2 });
    const put = bucket.putJsonIf.bind(bucket);
    bucket.putJsonIf = async (key, value, condition) => {
      if (key.includes("unreadable")) throw new Error("no room");
      return put(key, value, condition);
    };
    await keepReadings(deps, RUN, [work([reading(5, 0.41)])]);
    expect(bucket.saved.get(PLAN_LIMIT_KEY)).toEqual({ v: 2 });
    expect(deps.recent.list().some((one) => one.outcome.includes("nor kept aside"))).toBe(true);
    // A copy that is there already, and is not this one, is not this one kept.
    const taken = taggedObjects();
    withBucket(deps, taken);
    taken.saved.set(PLAN_LIMIT_KEY, { v: 2 });
    const putTaken = taken.putJsonIf.bind(taken);
    taken.putJsonIf = async (key, value, condition) => (key.includes("unreadable") ? null : putTaken(key, value, condition));
    await keepReadings(deps, RUN, [work([reading(5, 0.41)])]);
    expect(taken.saved.get(PLAN_LIMIT_KEY)).toEqual({ v: 2 });
  });
});

describe("the Usage page's one read", () => {
  const route = WEB_ROUTES.find((one) => one.method === "GET" && one.path === "/api/usage")!;
  const call = (deps: Deps, days: string) =>
    // The one person of an install from before teams: an admin, set at install, whose runs use the shared token.
    route.handle({
      deps,
      query: new URLSearchParams({ days }),
      params: {},
      body: undefined,
      who: { id: 4242, login: "set-at-install", role: "admin" },
      web: { origin: "https://autopilot.example.com", adminIds: [4242] },
    } as unknown as Parameters<typeof route.handle>[0]);

  it("gives the limit and the period's page from the daily sums, and refuses a period it does not offer", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepUsage(deps, RUN, [work([reading(60, 0.2), reading(5, 0.3)])], { ticket: "ENG-42", repo: REPO, waits: [] });
    await keepReadings(deps, RUN, [work([reading(60, 0.2), reading(5, 0.3)])]);
    const answer = await call(deps, "7");
    expect(answer.statusCode).toBe(200);
    const body = JSON.parse(answer.body);
    expect(body.limit).toMatchObject({ billing: "subscription", read: true });
    expect(readUsagePage(body.page)).toMatchObject({ days: 7, tickets: [{ key: "ENG-42" }], worth: { costUsd: 1, tickets: 1 } });
    expect((await call(deps, "12")).statusCode).toBe(400);
  });

  it("draws this week to agree with the meter: a newer, higher reading of the window adds its rise", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepUsage(deps, RUN, [work([reading(60, 0.2), reading(5, 0.3)])], { ticket: "ENG-42", repo: REPO, waits: [] });
    // A reading kept while the sums' write did not take it.
    await keepReadings(deps, "bbbbbbbbbbbb", [work([reading(2, 0.34)])]);
    const body = JSON.parse((await call(deps, "7")).body);
    expect(body.limit.reading.windows[0].share).toBe(0.34);
    const week = readUsagePage(body.page)!.week!;
    expect(week.latest).toEqual({ at: NOW - 2 * 60_000, share: 0.34 });
    expect(week.pieces.at(-1)).toMatchObject({ lo: 0.3, hi: 0.34, kind: "unclear" });
  });

  it("says the sums could not be read rather than showing none", async () => {
    const { deps } = setup({});
    (deps.ui as { development: unknown }).development = {
      writes: {
        getJsonTagged: async () => {
          throw new Error("S3 is down");
        },
        putJsonIf: async () => null,
      },
    };
    const body = JSON.parse((await call(deps, "30")).body);
    expect(body.page).toBeNull();
  });

  it("says sums that are there and do not read could not be read, never that nothing was used", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const later = { v: 2, held: "by a later version" };
    bucket.saved.set(USAGE_ROLLUP_KEY, structuredClone(later));
    expect(JSON.parse((await call(deps, "30")).body).page).toBeNull();
    expect((await usagePageView(deps, 30)).page).toBeNull();
    // Runners' last 30 days: could not be read, not zero.
    expect(await readUsageWindow(deps)).toBeNull();
    // Reading writes nothing: the next run's hand-in keeps a copy before it starts them again.
    expect(bucket.saved.get(USAGE_ROLLUP_KEY)).toEqual(later);
  });
});

describe("a run's own record", () => {
  it("is begun at the start with how Claude Code signs in, and the first start stays", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepRunStart(deps, RUN, { ticket: "ENG-42", kind: "code", repos: [REPO], model: "claude-opus-5-5", effort: "max", sentBy: null, sentAt: null });
    const first = structuredClone(bucket.saved.get(runRecordKey(RUN)));
    expect(readRunRecord(first, RUN)).toMatchObject({ ticket: "ENG-42", startedAt: NOW, billing: "subscription", endedAt: null });
    await keepRunStart(deps, RUN, { ticket: "ENG-42", kind: "code", repos: [REPO], model: "claude-opus-5-5", effort: "max", sentBy: null, sentAt: null });
    expect(bucket.saved.get(runRecordKey(RUN))).toEqual(first);
    await keepRunEnd(deps, RUN, [], []);
    expect(readRunRecord(bucket.saved.get(runRecordKey(RUN)), RUN)).toMatchObject({ billing: "subscription", endedAt: NOW, waits: [] });
  });

  it("fills the start into a record its end began, keeping the end", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepRunEnd(deps, RUN, [work()], []);
    await keepRunStart(deps, RUN, { ticket: "ENG-42", kind: "code", repos: [REPO], model: "claude-opus-5-5", effort: "max", sentBy: null, sentAt: null });
    expect(readRunRecord(bucket.saved.get(runRecordKey(RUN)), RUN)).toMatchObject({ ticket: "ENG-42", kind: "code", repos: [REPO], startedAt: NOW, billing: "subscription", endedAt: NOW, used: [work()] });
  });

  it("tries a failed write again, a few times, before it notes it", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const put = bucket.putJsonIf.bind(bucket);
    let failures = 2;
    bucket.putJsonIf = async (key, value, condition) => {
      if (failures-- > 0) throw new Error("S3 is busy");
      return put(key, value, condition);
    };
    await keepUsage(deps, RUN, [work()], { ticket: "ENG-42", repo: REPO, waits: [] });
    expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.ids).toEqual([RUN]);
    // Failing every time: noted, after FAILED_TRIES tries.
    let tries = 0;
    bucket.putJsonIf = async () => {
      tries++;
      throw new Error("S3 is down");
    };
    await keepUsage(deps, "cccccccccccc", [work()], { ticket: "ENG-43", repo: REPO, waits: [] });
    expect(tries).toBe(FAILED_TRIES);
    expect(deps.recent.list().some((one) => one.outcome.includes("cccccccccccc"))).toBe(true);
  });
});

describe("the daily roll-up, as a run hands in", () => {
  it("cuts the day by the run's repository, ticket, step and effort, adds its waits and its share of the weekly window, and closes it", async () => {
    const bucket = taggedObjects();
    // An earlier run handed in: the rise between its last reading and this run's first is outside use.
    const { deps } = setup({});
    withBucket(deps, bucket);
    await keepUsage(deps, EARLIER, [work([reading(300, 0.1), reading(240, 0.15)])], { ticket: "ENG-41", repo: REPO, waits: [] });
    await openRun(deps, RUN);
    expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.open!.map((one) => one.runId)).toEqual([RUN]);
    const result = {
      status: "pr_opened",
      summary: "Made it.",
      prUrl: `https://github.com/${REPO}/pull/7`,
      usage: [work([reading(60, 0.2), reading(5, 0.3)])],
      waits: [{ step: "work", from: NOW - 30 * 60_000, to: NOW - 20 * 60_000, window: "seven_day" }],
    };
    expect((await report(result, bucket)).statusCode).toBe(200);
    const doc = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    const today = doc.days.at(-1)!;
    expect(doc.open).toEqual([]);
    expect(today.cuts!.repos.map((one) => [one.key, one.costUsd])).toEqual([[REPO, 2]]);
    expect(today.cuts!.tickets.map((one) => one.key)).toEqual(["ENG-41", "ENG-42"]);
    expect(today.cuts!.steps.map((one) => one.key)).toEqual(["work"]);
    expect(today.waits!.ms).toBe(10 * 60_000);
    // The first window ever starts unclear (before recording began); then 0.05 Autopilot's, 0.05 outside, 0.10 Autopilot's.
    expect(today.limit).toEqual({ autopilot: expect.closeTo(0.15), outside: expect.closeTo(0.05), unclear: expect.closeTo(0.1) });
    // Handed in again: nothing is counted twice.
    const once = structuredClone(bucket.saved.get(USAGE_ROLLUP_KEY));
    expect((await report(result, bucket)).statusCode).toBe(200);
    expect(bucket.saved.get(USAGE_ROLLUP_KEY)).toEqual(once);
    // The run's record has what it used, without the readings, which it keeps once.
    const record = readRunRecord(bucket.saved.get(runRecordKey(RUN)), RUN)!;
    expect(record.used).toEqual([work()]);
    expect(record.readings.map((one) => one.at)).toEqual([NOW - 3_600_000, NOW - 300_000]);
  });

  it("says unclear, not outside, while another run is open", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    await keepUsage(deps, EARLIER, [work([reading(300, 0.1)])], { ticket: "ENG-41", repo: REPO, waits: [] });
    // Another run started before this one's first reading, and has not handed in.
    await openRun(deps, "bbbbbbbbbbbb");
    await keepUsage(deps, RUN, [work([reading(-5, 0.3)])], { ticket: "ENG-42", repo: REPO, waits: [] });
    expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.days.at(-1)!.limit).toEqual({ autopilot: 0, outside: 0, unclear: expect.closeTo(0.3) });
    // Its task is found stopped without handing in: lost, so that gap stays unclear for good.
    await closeStoppedRun(deps, "bbbbbbbbbbbb");
    const doc = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(doc.open).toEqual([]);
    expect(doc.lost!.map((one) => one.runId)).toEqual(["bbbbbbbbbbbb"]);
    expect(doc.days.at(-1)!.lost).toBe(1);
    // A run that handed in is untouched.
    const once = structuredClone(bucket.saved.get(USAGE_ROLLUP_KEY));
    await closeStoppedRun(deps, RUN);
    expect(bucket.saved.get(USAGE_ROLLUP_KEY)).toEqual(once);
    // A bucket that fails is asked once, not again and again: whoever found the task stopped looks
    // again the next minute, and is not held up now.
    await openRun(deps, "dddddddddddd");
    let reads = 0;
    bucket.getJsonTagged = async () => {
      reads++;
      throw new Error("S3 is down");
    };
    await closeStoppedRun(deps, "dddddddddddd");
    // Its record, for the plan it used, and the sums: each once.
    expect(reads).toBe(2);
    expect(deps.recent.list().some((one) => one.outcome.includes("dddddddddddd"))).toBe(true);
  });

  it("adds what a task of no run used, from its result, with its readings, by the repository it knows", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const used = { ...work([reading(5, 0.2)]), step: "explain_task" };
    await keepTaskUsage(deps, RUN, { status: "ready", usage: [used] }, { ticket: null, repo: REPO });
    const doc = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(doc.days.at(-1)!.cuts!.steps.map((one) => one.key)).toEqual(["explain_task"]);
    expect(doc.days.at(-1)!.cuts!.repos.map((one) => one.key)).toEqual([REPO]);
    expect(doc.days.at(-1)!.ended).toBeUndefined();
    expect(doc.weekly![0]!.pieces.at(-1)).toMatchObject({ hi: 0.2 });
    expect(readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!.ids).toEqual([RUN]);
    // A result with nothing used, or none that reads, changes nothing.
    const other = taggedObjects();
    withBucket(deps, other);
    await keepTaskUsage(deps, RUN, { status: "ready" }, { ticket: null, repo: null });
    await keepTaskUsage(deps, RUN, { usage: [{ step: "nonsense" }] }, { ticket: null, repo: null });
    expect(other.saved.size).toBe(0);
  });

  it("adds a task's waits and joined entries' missing costs to the daily sums", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const used = { ...work(), step: "draft_task", joined: 3, joinedMissing: 1 };
    const wait = { step: "draft_task", from: NOW - 40 * 60_000, to: NOW - 10 * 60_000, window: "seven_day" };
    await keepTaskUsage(deps, RUN, { status: "ready", usage: [used], waits: [wait] }, { ticket: null, repo: null });
    const day = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.days.at(-1)!;
    expect(day.models[0]!.costMissing).toBe(1);
    expect(day.waits).toMatchObject({ ms: 30 * 60_000, byWindow: { seven_day: 30 * 60_000 } });
    // No ticket's: in the hours, not among the tickets that waited.
    expect(day.waits!.tickets ?? []).toEqual([]);
    // Waits alone, nothing used, still count.
    const other = taggedObjects();
    withBucket(deps, other);
    await keepTaskUsage(deps, "cccccccccccc", { status: "ready", waits: [wait] }, { ticket: null, repo: null });
    expect(readUsageRollup(other.saved.get(USAGE_ROLLUP_KEY))!.days.at(-1)!.waits!.ms).toBe(30 * 60_000);
  });

  it("keeps a copy of a document it cannot read before it starts again, and starts nothing when the copy fails", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    bucket.saved.set(USAGE_ROLLUP_KEY, { v: 2, held: "by a later version" });
    await keepUsage(deps, RUN, [work()], { ticket: "ENG-42", repo: REPO, waits: [] });
    const copies = [...bucket.saved.keys()].filter((key) => key.startsWith("config/usage/rollup-unreadable-"));
    expect(copies).toHaveLength(1);
    expect(bucket.saved.get(copies[0]!)).toEqual({ v: 2, held: "by a later version" });
    expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.ids).toEqual([RUN]);

    const failing = taggedObjects();
    failing.saved.set(USAGE_ROLLUP_KEY, { v: 2 });
    const put = failing.putJsonIf.bind(failing);
    failing.putJsonIf = async (key, value, condition) => {
      if (key.includes("unreadable")) throw new Error("no room");
      return put(key, value, condition);
    };
    const other = setup({}).deps;
    withBucket(other, failing);
    await keepUsage(other, RUN, [work()], { ticket: "ENG-42", repo: REPO, waits: [] });
    expect(failing.saved.get(USAGE_ROLLUP_KEY)).toEqual({ v: 2 });
    expect(other.recent.list().some((one) => one.outcome.includes("nor kept aside"))).toBe(true);
  });
});

describe("who sent a run", () => {
  it("is who pressed Send when the Send came just before the start, and nobody otherwise", async () => {
    const { deps } = setup({});
    const pick = (minutesAgo: number) => ({ v: 1, model: "claude-opus-5-5", effort: "max", by: "sample-person", at: new Date(NOW - minutesAgo * 60_000).toISOString() });
    let kept: unknown = pick(2);
    (deps.ui as { objects: unknown }).objects = { getJson: async () => kept };
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toEqual({ by: "sample-person", at: NOW - 120_000 });
    // A Send long before: a later run of the ticket, started some other way.
    kept = pick(SENT_WITHIN_MS / 60_000 + 5);
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toBeNull();
    kept = null;
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toBeNull();
  });
});
