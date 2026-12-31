import { describe, expect, it } from "vitest";
import {
  INSIGHTS_TICKETS_KEY,
  PLAN_LIMIT_KEY,
  USAGE_ROLLUP_KEY,
  USAGE_STATUS_KEY,
  readPlanLimitDoc,
  readRunRecord,
  readUsageRollup,
  readUsageStatus,
  runRecordKey,
  signRunToken,
  signTaskToken,
  type CodeClaims,
  type LimitReading,
  type SessionUsage,
} from "@autopilot/core";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import * as say from "../src/messages";
import { askFreshRead, planLimitView } from "../src/plan-limit";
import type { Deps } from "../src/ports";
import { keepRunStart } from "../src/run-record";
import { FILL_BACKOFF_MS } from "../src/insights-fill";
import { USAGE_FILL_KEY, codexUnrecorded, readUsageFill, usageFillTick } from "../src/usage-fill";
import { addToRollup, limitReadingOf, usagePage, type UsageRollup } from "@autopilot/core";
import { keepUsage } from "../src/usage-rollup";
import { PEOPLE_KEY } from "../src/web/team/people";
import { BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, setup, taggedObjects, teamPortWith } from "./world";

/**
 * How each agent signs in, as seen and as saved; the plan's live readings; the fresh read of the
 * plan; and the fill of the past from the runs' streams. Every token, figure and stream is made up.
 */

const RUN = "39319cefdfcc";
const TASK = "d1a03248dd314679b794e2cea585524b";
const SECONDS = (ms: number) => ms / 1000;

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

type Bucket = ReturnType<typeof taggedObjects>;

/** The bucket, with a run's stream read line by line from a string at its key, as S3 streams it. */
function withBucket(deps: Deps, bucket: Bucket, options: { refuse?: () => boolean; cutAt?: Record<string, number> } = {}) {
  (deps.ui as { development: unknown }).development = {
    writes: bucket,
    lines: {
      readLines: async (key: string, onLine: (line: string) => void, read: { maxBytes: number }) => {
        if (options.refuse?.()) throw Object.assign(new Error("Access Denied"), { name: "AccessDenied" });
        const text = bucket.saved.get(key);
        if (typeof text !== "string") return null;
        const max = Math.min(read.maxBytes, options.cutAt?.[key] ?? Infinity);
        const cut = text.length > max;
        const lines = text.slice(0, max).split("\n");
        // Only whole lines are handed on.
        if (cut) lines.pop();
        for (const line of lines) if (line !== "") onLine(line);
        return { bytes: Math.min(text.length, max), cut };
      },
    },
  };
}

const claims: CodeClaims = { v: 1, runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: BRANCH, exp: NOW / 1000 + 3600 };

function runWorld() {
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
  made.comments.push(...notes.map((one) => one.body));
  return made;
}

const post = (deps: Deps, path: string, body: unknown, token: string) =>
  http(httpEvent("POST", path, JSON.stringify(body), { authorization: `Bearer ${token}` }), deps);

describe("a reading sent as the run works, and again with its result", () => {
  it("is kept once, says where it came from, and the run's record says how Claude signed in", async () => {
    const { deps, asked } = runWorld();
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const token = signRunToken(claims, RUN_KEY);
    await keepRunStart(deps, RUN, { ticket: "ENG-42", kind: "code", repos: [REPO], model: "claude-opus-5-5", effort: "max", sentBy: null, sentAt: null });
    const live = reading(5, 0.3);
    const before = asked.length;
    const sent = await post(deps, "/runs/limit", { reading: live, signIn: { anthropic: { kind: "subscription", at: live.at } } }, token);
    expect(sent.statusCode).toBe(200);
    // A reading does not ask the ticket.
    expect(asked.length).toBe(before);
    const view = await planLimitView(deps);
    expect(view.reading?.windows[0]?.share).toBe(0.3);
    expect(view.from).toEqual({ kind: "run", ticket: "ENG-42" });

    const result = await post(deps, "/runs/result", {
      status: "no_changes",
      summary: "Nothing to change.",
      usage: [work([live, reading(1, 0.31)])],
      signIn: { anthropic: { kind: "subscription", at: NOW - 60_000 }, openai: { kind: "api_key", at: NOW - 30_000 } },
    }, token);
    expect(result.statusCode).toBe(200);
    const doc = readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!;
    expect(doc.readings.map((one) => one.at)).toEqual([live.at, reading(1, 0.31).at]);
    expect(doc.latest?.windows[0]?.share).toBe(0.31);
    expect(doc.ids).toEqual([RUN]);
    const status = readUsageStatus(bucket.saved.get(USAGE_STATUS_KEY))!;
    expect(status.seen).toEqual({ anthropic: { kind: "subscription", at: NOW - 60_000 }, openai: { kind: "api_key", at: NOW - 30_000 } });
    expect(readRunRecord(bucket.saved.get(runRecordKey(RUN)), RUN)?.billing).toBe("subscription");
    // Handed in again: nothing added.
    const again = await post(deps, "/runs/limit", { reading: live }, token);
    expect(again.statusCode).toBe(200);
    expect(readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!.readings).toHaveLength(2);
  });

  it("keeps a run on a person's own plan out of the shared plan's meters, and says on its record whose plan it used", async () => {
    const { deps } = runWorld();
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const people = taggedObjects();
    const at = new Date(NOW - 3_600_000).toISOString();
    people.saved.set(PEOPLE_KEY, { v: 1, people: { "12": { login: "backend-dev", name: null, avatarUrl: null, linear: null, linearSkipped: false, lastSignedInAt: null, claude: { last4: "Ab12", kind: null, at, proof: "unproven", test: null } } } });
    deps.ui.team = teamPortWith(people);
    const token = signRunToken(claims, RUN_KEY);
    const plan = { whose: "person", person: 12, login: "backend-dev" } as const;
    await keepRunStart(deps, RUN, { ticket: "ENG-42", kind: "code", repos: [REPO], model: "claude-opus-5-5", effort: "max", sentBy: null, sentAt: null, plan });
    const live = reading(5, 0.3);
    expect((await post(deps, "/runs/limit", { reading: live, claudePlan: plan }, token)).statusCode).toBe(200);
    const result = await post(deps, "/runs/result", {
      status: "no_changes",
      summary: "Nothing to change.",
      usage: [work([live])],
      signIn: { anthropic: { kind: "subscription", at: NOW - 60_000 } },
      claudePlan: plan,
    }, token);
    expect(result.statusCode).toBe(200);
    // The shared plan's meters and sign-in are not theirs to move.
    expect(readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))?.readings ?? []).toEqual([]);
    expect(readUsageStatus(bucket.saved.get(USAGE_STATUS_KEY))?.seen.anthropic).toBeUndefined();
    // The person's own token's kind, as their run saw it.
    expect((people.saved.get(PEOPLE_KEY) as { people: Record<string, { claude: { seen?: unknown } }> }).people["12"]!.claude.seen).toEqual({ kind: "subscription", at: NOW - 60_000 });
    // The run's record keeps whose plan it used, for Usage.
    expect(readRunRecord(bucket.saved.get(runRecordKey(RUN)), RUN)?.plan).toEqual(plan);
  });

  it("refuses what is not a reading, and takes one from a task's token", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const task = signTaskToken({ v: 1, kind: "plan-read", runId: "aaaaaaaaaaaa", exp: NOW / 1000 + 600 }, RUN_KEY);
    expect((await post(deps, "/runs/limit", { reading: { at: "now" } }, task)).statusCode).toBe(400);
    expect((await post(deps, "/runs/limit", { reading: reading(-60, 0.2) }, task)).statusCode).toBe(400);
    expect((await post(deps, "/runs/limit", { reading: reading(1, 0.2) }, task)).statusCode).toBe(200);
    expect(readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!.latest?.from).toBe("run");
  });

  it("an API key seen is said, and shows no reading", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    bucket.saved.set(USAGE_STATUS_KEY, { v: 1, seen: { anthropic: { kind: "api_key", at: NOW - 1000 } }, read: null });
    const view = await planLimitView(deps);
    expect(view).toMatchObject({ billing: "tokens", reading: null });
    expect(await askFreshRead(deps, "https://control.example")).toEqual({ started: false, why: "api_key" });
  });
});

describe("the fresh read of the plan", () => {
  it("starts one task for two asks at once, and is refused while it runs", async () => {
    const { deps, launches } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    const answers = await Promise.all([askFreshRead(deps, "https://control.example"), askFreshRead(deps, "https://control.example")]);
    expect(answers.map((one) => one.why).sort()).toEqual(["started", "under_way"]);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.environment.AUTOPILOT_TASK_KIND).toBe("plan-read");
    expect((await planLimitView(deps)).fresh.state).toBe("reading");
    expect(await askFreshRead(deps, "https://control.example")).toEqual({ started: false, why: "under_way" });
  });

  it("is refused while a reading is fresh", async () => {
    const { deps, launches } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    bucket.saved.set(PLAN_LIMIT_KEY, { v: 1, latest: { ...reading(5, 0.2), runId: RUN }, readings: [{ ...reading(5, 0.2), runId: RUN }], ids: [RUN] });
    expect(await askFreshRead(deps, "https://control.example")).toEqual({ started: false, why: "fresh" });
    expect(launches).toHaveLength(0);
  });

  it("keeps the last reading with one line when the task brought none, and takes the reading when it did", async () => {
    const { deps, launches } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    bucket.saved.set(PLAN_LIMIT_KEY, { v: 1, latest: { ...reading(60, 0.2), runId: RUN }, readings: [{ ...reading(60, 0.2), runId: RUN }], ids: [RUN] });
    expect((await askFreshRead(deps, "https://control.example")).started).toBe(true);
    const runId = launches[0]!.environment.AUTOPILOT_RUN_ID!;
    const token = signTaskToken({ v: 1, kind: "plan-read", runId, exp: NOW / 1000 + 600 }, RUN_KEY);
    expect((await post(deps, "/runs/input", {}, token)).statusCode).toBe(200);
    await post(deps, "/runs/result", { failed: "Claude Code could not reach the API." }, token);
    const failed = await planLimitView(deps);
    expect(failed.reading?.windows[0]?.share).toBe(0.2);
    expect(failed.fresh).toEqual({ state: "failed", at: NOW, failed: "Claude Code could not reach the API." });

    // Later, a read that brings one.
    deps.now = () => NOW + 20 * 60_000;
    expect((await askFreshRead(deps, "https://control.example")).started).toBe(true);
    const second = launches[1]!.environment.AUTOPILOT_RUN_ID!;
    const token2 = signTaskToken({ v: 1, kind: "plan-read", runId: second, exp: NOW / 1000 + 3600 }, RUN_KEY);
    const fresh = { ...reading(0, 0.25), at: NOW + 20 * 60_000 };
    await post(deps, "/runs/result", { usage: [{ ...work([fresh]), step: "plan_read", model: "claude-haiku-5-5" }], signIn: { anthropic: { kind: "subscription", at: fresh.at } } }, token2);
    const view = await planLimitView(deps);
    expect(view.reading?.windows[0]?.share).toBe(0.25);
    expect(view.from).toEqual({ kind: "read", ticket: null });
    expect(view.fresh.state).toBe("idle");
    const rollup = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(rollup.days.at(-1)?.cuts?.steps.map((one) => one.key)).toContain("plan_read");
    // A read is not a run: its cost and its reading count, but no row and no run.
    expect(rollup.runUses ?? []).toEqual([]);
    expect(rollup.days.at(-1)?.runs).toEqual({});
    expect(rollup.days.at(-1)?.models[0]?.costUsd).toBe(1);
    expect(rollup.weekly?.at(-1)?.pieces.at(-1)?.hi).toBe(0.25);
  });

  it("ends the read as failed when its task could not be started", async () => {
    const { deps } = setup({ launchError: new Error("ECS is down") });
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    expect(await askFreshRead(deps, "https://control.example")).toEqual({ started: false, why: "failed" });
    expect((await planLimitView(deps)).fresh).toMatchObject({ state: "failed", failed: "The fresh read of the plan could not be started." });
  });
});

// The fill of the past, from made-up streams.
const line = (value: unknown) => JSON.stringify(value);
const init = (source: string) => line({ type: "system", subtype: "init", session_id: "s1", apiKeySource: source, model: "claude-opus-5-5" });
const assistant = (session: string, id: string, output: number) =>
  line({ type: "assistant", session_id: session, message: { id: `msg_${id}`, model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
const result = (session: string, cost: number, output: number, at: number) =>
  line({
    type: "result",
    subtype: "success",
    session_id: session,
    total_cost_usd: cost,
    modelUsage: { "claude-opus-5-5": { inputTokens: 1, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cost } },
    written_at: new Date(at).toISOString(),
  });
const limitLine = (at: number, windows: Record<string, number>) =>
  line({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      unifiedWindows: Object.fromEntries(Object.entries(windows).map(([name, share]) => [name, { utilization: share, resetsAt: SECONDS(NOW + 86_400_000), status: "allowed" }])),
    },
    written_at: new Date(at).toISOString(),
  });

const HOUR = 3_600_000;
const rowRun = (runId: string, endedAt: number, extra: Record<string, unknown> = {}) => ({
  runId,
  rev: 1,
  kind: "code",
  startedAt: endedAt - HOUR,
  endedAt,
  lostAt: null,
  repo: REPO,
  model: "claude-opus-5-5",
  effort: "max",
  sentBy: null,
  sentAt: null,
  reason: null,
  note: null,
  stoppedBy: null,
  pr: null,
  steps: false,
  stretches: [],
  reviews: [],
  marks: { testsCaught: 0, testsFixed: 0, testsLeft: 0, checksFailed: 0, checksFixed: 0, checksLeft: 0 },
  asked: { questions: 0, sentBack: 0 },
  approvals: [],
  cost: null,
  costDay: null,
  limitHours: 0,
  ...extra,
});
const rows = (runs: ReturnType<typeof rowRun>[], title: string | null = "A ticket") => ({ v: 1, rows: [{ key: "ENG-42", title, runs, merges: [], dropped: null, at: NOW }] });

const OLD = "aaaaaaaaaaa1";
const MID = "aaaaaaaaaaa2";
const NEW = "aaaaaaaaaaa3";

describe("the fill of the past from the runs' streams", () => {
  function world() {
    const { deps } = setup({});
    const bucket = taggedObjects();
    const at = { old: NOW - 3 * 86_400_000, mid: NOW - 2 * 86_400_000, new: NOW - 86_400_000 };
    bucket.saved.set(INSIGHTS_TICKETS_KEY, rows([rowRun(OLD, at.old), rowRun(MID, at.mid), rowRun(NEW, at.new)]));
    // The session began in the oldest run and was resumed in the middle one: its totals carry on.
    bucket.saved.set(`transcripts/${OLD}.jsonl`, [init("none"), limitLine(at.old - 1000, { seven_day: 0.1 }), assistant("s1", "m1", 50), result("s1", 2, 50, at.old - 500)].join("\n"));
    bucket.saved.set(`transcripts/${MID}.jsonl`, [init("none"), assistant("s1", "m2", 30), result("s1", 3.5, 80, at.mid - 500)].join("\n"));
    // A stream with no result: stopped while Claude Code worked.
    bucket.saved.set(
      `transcripts/${NEW}.jsonl`,
      [init("none"), limitLine(at.new - 2000, { seven_day: 0.3, five_hour: 0.1, seven_day_opus: 0.2 }), assistant("s2", "m3", 40), assistant("s2", "m3", 40), assistant("s2", "m4", 5)].join("\n"),
    );
    return { deps, bucket, at };
  }

  it("reads the newest stream first, then the older days, and settles a resumed session by difference", async () => {
    const { deps, bucket, at } = world();
    let refused = false;
    withBucket(deps, bucket, { refuse: () => refused });
    // The first tick takes the newest reading and the kind seen.
    const first = await usageFillTick(deps);
    expect(first).toContain("streams read");
    const latest = readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!.latest!;
    expect(latest.at).toBe(at.new - 2000);
    expect(latest.from).toBe("fill");
    // Windows of three, as the stream gave them.
    expect(latest.windows.map((one) => one.name).sort()).toEqual(["five_hour", "seven_day", "seven_day_opus"]);
    expect(readUsageStatus(bucket.saved.get(USAGE_STATUS_KEY))!.seen.anthropic?.kind).toBe("subscription");
    const rollup = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    const byRun = new Map((rollup.runUses ?? []).map((one) => [one.runId, one]));
    // The oldest: what its session used; the middle: only its own share of the session.
    expect(byRun.get(OLD)).toMatchObject({ costUsd: 2, tokens: { output: 50 } });
    expect(byRun.get(MID)).toMatchObject({ costUsd: 1.5, tokens: { output: 30 } });
    // The stream with no result: its messages' tokens, each once, its cost not known.
    expect(byRun.get(NEW)).toMatchObject({ costUsd: null, tokens: { output: 45 } });
    // A stream does not name its steps: the page says so.
    expect(rollup.days.flatMap((one) => one.cuts?.steps ?? []).map((one) => one.key)).toEqual(["past_run", "past_run", "past_run"]);
    // On the day each ended.
    expect(rollup.days.map((one) => one.day)).toEqual([at.old, at.mid, at.new].map((ms) => new Date(ms).toISOString().slice(0, 10)));
    expect(readUsageFill(bucket.saved.get(USAGE_FILL_KEY)).doneAt).toBe(NOW);
    // Done: nothing more is read, and nothing added twice.
    const saved = JSON.stringify(bucket.saved.get(USAGE_ROLLUP_KEY));
    refused = true;
    await usageFillTick(deps);
    expect(JSON.stringify(bucket.saved.get(USAGE_ROLLUP_KEY))).toBe(saved);
  });

  it("stops on a refusal, and carries on after the wait", async () => {
    const { deps, bucket } = world();
    let refused = true;
    withBucket(deps, bucket, { refuse: () => refused });
    expect(await usageFillTick(deps)).toBe("");
    const state = readUsageFill(bucket.saved.get(USAGE_FILL_KEY));
    expect(state.retryAt).toBe(NOW + FILL_BACKOFF_MS);
    expect(state.queue?.map((one) => one.runId)).toEqual([NEW, MID, OLD]);
    refused = false;
    // Not before the wait is over.
    expect(await usageFillTick(deps)).toBe("");
    deps.now = () => NOW + FILL_BACKOFF_MS;
    expect(await usageFillTick(deps)).toContain("3 streams read");
    expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.runUses).toHaveLength(3);
  });

  it("counts what was read of a stream cut at the size cap", async () => {
    const { deps, bucket, at } = world();
    const key = `transcripts/${OLD}.jsonl`;
    const text = bucket.saved.get(key) as string;
    // Cut inside its result line: the session counts its messages.
    withBucket(deps, bucket, { cutAt: { [key]: text.length - 10 } });
    await usageFillTick(deps);
    const runUses = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.runUses!;
    expect(runUses.find((one) => one.runId === OLD)).toMatchObject({ costUsd: null, tokens: { output: 50 } });
    // With its record's end and its result gone, its day is its stream's last time.
    expect(runUses.find((one) => one.runId === OLD)?.at).toBe(at.old - 1000);
    expect(deps.recent.list().some((one) => one.outcome.includes("is over"))).toBe(true);
  });

  it("takes a run's use from its record when the record has it, and leaves a run the roll-up has", async () => {
    const { deps, bucket, at } = world();
    withBucket(deps, bucket);
    bucket.saved.set(runRecordKey(NEW), { v: 1, runId: NEW, rev: 1, startedAt: at.new - HOUR, endedAt: at.new, used: [{ ...work(), costUsd: 7 }, { ...work(), company: "openai", model: "gpt-5.6-sol", step: "review", effort: "high", costUsd: 0.5 }] });
    await usageFillTick(deps);
    const rollup = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(rollup.runUses?.filter((one) => one.runId === NEW).map((one) => [one.company, one.costUsd])).toEqual([
      ["anthropic", 7],
      ["openai", 0.5],
    ]);
    expect(readUsageStatus(bucket.saved.get(USAGE_STATUS_KEY))!.seen.openai).toEqual({ kind: "api_key", at: at.new });
  });

  it("puts a reading of one window as it came", async () => {
    const { deps, bucket, at } = world();
    bucket.saved.set(INSIGHTS_TICKETS_KEY, rows([rowRun(OLD, at.old)]));
    withBucket(deps, bucket);
    await usageFillTick(deps);
    expect(readPlanLimitDoc(bucket.saved.get(PLAN_LIMIT_KEY))!.latest!.windows).toEqual([
      { name: "seven_day", share: 0.1, resetsAt: NOW + 86_400_000, status: "allowed" },
    ]);
  });
});

describe("the fill and the weekly window's ledger", () => {
  const T0 = NOW - 3 * HOUR * 24;
  // Three runs in one week, each reading the window as it worked.
  const spans = [
    { runId: OLD, at: T0, shares: [0.1, 0.15] },
    { runId: MID, at: T0 + 6 * HOUR, shares: [0.2, 0.25] },
    { runId: NEW, at: T0 + 12 * HOUR, shares: [0.3, 0.32] },
  ];
  const streamOf = (span: (typeof spans)[number]) =>
    [
      init("none"),
      ...span.shares.map((share, i) => limitLine(span.at - (span.shares.length - i) * 60_000, { seven_day: share })),
      assistant(`s-${span.runId}`, `m-${span.runId}`, 10),
      result(`s-${span.runId}`, 1, 10, span.at - 1000),
    ].join("\n");
  const readingsOf = (span: (typeof spans)[number]) =>
    span.shares.map((share, i) => {
      const at = span.at - (span.shares.length - i) * 60_000;
      return limitReadingOf(JSON.parse(limitLine(at, { seven_day: share })), at)!;
    });
  const used = (step: SessionUsage["step"]): SessionUsage[] => [{ ...work(), step, costUsd: 1, tokens: { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 } }];

  function filled(start: UsageRollup | null) {
    const { deps } = setup({});
    const bucket = taggedObjects();
    bucket.saved.set(INSIGHTS_TICKETS_KEY, rows(spans.map((one) => rowRun(one.runId, one.at))));
    for (const span of spans) bucket.saved.set(`transcripts/${span.runId}.jsonl`, streamOf(span));
    if (start !== null) bucket.saved.set(USAGE_ROLLUP_KEY, start);
    withBucket(deps, bucket);
    return { deps, bucket };
  }

  it("gives the same ledger as the same runs handed in live, in order", async () => {
    let live: UsageRollup | null = null;
    for (const span of spans) live = addToRollup(live, span.runId, span.at, used("past_run"), { ticket: "ENG-42", repo: REPO, waits: [], readings: readingsOf(span) }, [], NOW);
    const { deps, bucket } = filled(null);
    await usageFillTick(deps);
    const rollup = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(rollup.weekly).toEqual(live!.weekly);
    expect(rollup.days.map((one) => one.limit ?? null)).toEqual(live!.days.map((one) => one.limit ?? null));
    expect(rollup.weekly?.[0]?.pieces.some((one) => one.kind === "autopilot")).toBe(true);
    expect(deps.recent.list().some((one) => one.outcome.includes("not split"))).toBe(false);
  });

  it("accounts older runs after a newer one handed in live: their spans are claimed below the top, with no note", async () => {
    const newest = spans[2]!;
    const start = addToRollup(null, newest.runId, newest.at, used("work"), { ticket: "ENG-42", repo: REPO, waits: [], readings: readingsOf(newest) }, [], NOW)!;
    const { deps, bucket } = filled(start);
    await usageFillTick(deps);
    const rollup = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(deps.recent.list().some((one) => one.outcome.includes("not split"))).toBe(false);
    // The newer run is left as it was handed in; the older two are added.
    expect(rollup.runUses?.map((one) => one.runId)).toEqual([OLD, MID, NEW]);
    const pieces = rollup.weekly![0]!.pieces;
    // The top stays the newest reading's; the older runs' spans are Autopilot's within what was below it.
    expect(Math.max(...pieces.map((one) => one.hi))).toBe(0.32);
    const autopilot = pieces.filter((one) => one.kind === "autopilot").reduce((sum, one) => sum + (one.hi - one.lo), 0);
    expect(autopilot).toBeCloseTo(0.05 + 0.05 + 0.02, 6);
  });

  it("gives a run counted before rows were kept its row and its readings, its use not again", async () => {
    // Counted live before by-run rows and readings: in ids, its use on its day, no row.
    const mid = spans[1]!;
    const counted = addToRollup(null, mid.runId, mid.at, used("work"), { ticket: "ENG-42", repo: REPO, waits: [] }, [], NOW)!;
    const start: UsageRollup = { ...counted, runUses: [] };
    delete start.runUses;
    const before = structuredClone(start.days);
    const { deps, bucket } = filled(start);
    await usageFillTick(deps);
    const rollup = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(rollup.runUses?.find((one) => one.runId === MID)).toMatchObject({ costUsd: 1, ticket: "ENG-42" });
    const day = new Date(mid.at).toISOString().slice(0, 10);
    // Its day's sums are what they were, besides the others' use and the ledger.
    const midDay = rollup.days.find((one) => one.day === day)!;
    const was = before.find((one) => one.day === day)!;
    const opus = (d: typeof midDay) => d.models.find((one) => one.company === "anthropic")!;
    expect(opus(midDay).costUsd).toBe(opus(was).costUsd! + (spans.filter((one) => new Date(one.at).toISOString().slice(0, 10) === day && one.runId !== MID).length));
    expect(midDay.cuts?.steps.find((one) => one.key === "work")).toEqual(was.cuts?.steps.find((one) => one.key === "work"));
    // Its span is Autopilot's, not "not told apart".
    const pieces = rollup.weekly![0]!.pieces;
    expect(pieces.some((one) => one.kind === "autopilot" && one.lo <= 0.2 && one.hi >= 0.25)).toBe(true);
  });
});

describe("the fill and a weekly allowance renewed within its week", () => {
  // The shape production showed, in made-up numbers: up to 0.97, then 0.03 fourteen minutes later
  // with the same reset, then up again; four runs, two of them overlapping around the fall.
  const D = 86_400_000;
  const R = NOW + 2 * D;
  const shareLine = (at: number, share: number) =>
    line({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day: { utilization: share, resetsAt: SECONDS(R), status: "allowed" } } }, written_at: new Date(at).toISOString() });
  const FALL = NOW - 3 * D;
  const runs = [
    { runId: "bbbbbbbbbbb1", points: [[FALL - 1.5 * D, 0.3], [FALL - 1.5 * D + HOUR, 0.5]] },
    { runId: "bbbbbbbbbbb2", points: [[FALL - 2 * HOUR, 0.8], [FALL - 14 * 60_000, 0.97], [FALL, 0.03], [FALL + HOUR, 0.1]] },
    { runId: "bbbbbbbbbbb3", points: [[FALL - HOUR, 0.9], [FALL + 30 * 60_000, 0.06], [FALL + 2 * HOUR, 0.2]] },
    { runId: "bbbbbbbbbbb4", points: [[NOW - 5 * HOUR, 0.4], [NOW - 4 * HOUR, 0.6]] },
  ] as const;
  const endOf = (run: (typeof runs)[number]) => run.points.at(-1)![0] + 60_000;

  it("gives the same ledger through the fill, oldest first, as handed in live in order", async () => {
    let live: UsageRollup | null = null;
    const order = [...runs].sort((a, b) => endOf(a) - endOf(b));
    for (const run of order) {
      const readings = run.points.map(([at, share]) => limitReadingOf(JSON.parse(shareLine(at, share)), at)!);
      live = addToRollup(live, run.runId, endOf(run), [{ ...work(), step: "past_run" }], { ticket: "ENG-42", repo: REPO, waits: [], readings }, [], NOW);
    }
    const { deps } = setup({});
    const bucket = taggedObjects();
    bucket.saved.set(INSIGHTS_TICKETS_KEY, rows(runs.map((run) => rowRun(run.runId, endOf(run)))));
    for (const run of runs) {
      bucket.saved.set(
        `transcripts/${run.runId}.jsonl`,
        [init("none"), ...run.points.map(([at, share]) => shareLine(at, share)), result(`s-${run.runId}`, 1, 10, endOf(run) - 1000)].join("\n"),
      );
    }
    withBucket(deps, bucket);
    await usageFillTick(deps);
    await usageFillTick(deps);
    const rollup = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(deps.recent.list().some((one) => one.outcome.includes("not split"))).toBe(false);
    expect(rollup.weekly).toEqual(live!.weekly);
    expect(rollup.renewals).toEqual([FALL]);
    expect(rollup.days.map((one) => [one.day, one.limit ?? null])).toEqual(live!.days.map((one) => [one.day, one.limit ?? null]));
    // Every day's sums add up to what rose in each allowance: 0.97, then 0.6.
    const sum = rollup.days.reduce((all, one) => all + (one.limit ? one.limit.autopilot + one.limit.outside + one.limit.unclear : 0), 0);
    expect(sum).toBeCloseTo(1.57, 6);
  });
});

describe("the fill names past runs' tickets", () => {
  const pageOf = (bucket: Bucket) => usagePage(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY)), NOW, 30);

  it("with the title Insights' rows give, kept when a live run hands in after", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    bucket.saved.set(INSIGHTS_TICKETS_KEY, rows([rowRun(OLD, NOW - 2 * 86_400_000)], "  Replace the\nmanifest placeholders  "));
    bucket.saved.set(`transcripts/${OLD}.jsonl`, [init("none"), result("s1", 2, 50, NOW - 2 * 86_400_000)].join("\n"));
    withBucket(deps, bucket);
    await usageFillTick(deps);
    const page = pageOf(bucket);
    const claude = page.agents.find((one) => one.company === "anthropic")!;
    expect(claude.byRun[0]).toMatchObject({ runId: OLD, ticket: "ENG-42", title: "Replace the manifest placeholders" });
    expect(page.tickets[0]).toMatchObject({ key: "ENG-42", title: "Replace the manifest placeholders" });
    // A run handed in live passes no title: the kept one stays.
    await keepUsage(deps, "cccccccccccc", [work()], { ticket: "ENG-42", repo: REPO, waits: [] });
    expect(pageOf(bucket).tickets[0]).toMatchObject({ key: "ENG-42", title: "Replace the manifest placeholders" });
  });

  it("leaves a bare key when Insights' row has no title, for added runs and rows-only runs alike", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    bucket.saved.set(INSIGHTS_TICKETS_KEY, rows([rowRun(OLD, NOW - 2 * 86_400_000), rowRun(MID, NOW - 86_400_000)], null));
    bucket.saved.set(`transcripts/${OLD}.jsonl`, [init("none"), result("s1", 2, 50, NOW - 2 * 86_400_000)].join("\n"));
    bucket.saved.set(`transcripts/${MID}.jsonl`, [init("none"), result("s2", 1, 5, NOW - 86_400_000)].join("\n"));
    // MID counted before rows were kept.
    const counted = addToRollup(null, MID, NOW - 86_400_000, [work()], { ticket: null, repo: null, waits: [] }, [], NOW)!;
    delete counted.runUses;
    delete counted.tickets;
    bucket.saved.set(USAGE_ROLLUP_KEY, counted);
    withBucket(deps, bucket);
    await usageFillTick(deps);
    const page = pageOf(bucket);
    expect(page.agents.find((one) => one.company === "anthropic")!.byRun.map((one) => [one.runId, one.ticket, one.title])).toEqual([
      [MID, "ENG-42", null],
      [OLD, "ENG-42", null],
    ]);
    // With a title, the rows-only run is named too.
    const named = taggedObjects();
    for (const [key, value] of bucket.saved) if (key !== USAGE_ROLLUP_KEY && key !== USAGE_FILL_KEY) named.saved.set(key, value);
    named.saved.set(INSIGHTS_TICKETS_KEY, rows([rowRun(MID, NOW - 86_400_000)], "Named later"));
    named.saved.set(USAGE_ROLLUP_KEY, counted);
    withBucket(deps, named);
    await usageFillTick(deps);
    expect(pageOf(named).agents.find((one) => one.company === "anthropic")!.byRun[0]).toMatchObject({ runId: MID, title: "Named later" });
  });
});

describe("the weekly ledger rebuilt once from the kept readings", () => {
  it("gives what time order gives, once, and touches no cost", async () => {
    const D = 86_400_000;
    const R = NOW + 2 * D;
    const runs = [
      { runId: "ddddddddddd1", points: [[NOW - 3 * D, 0.1], [NOW - 3 * D + HOUR, 0.2]] },
      { runId: "ddddddddddd2", points: [[NOW - 2 * D, 0.3], [NOW - 2 * D + HOUR, 0.35]] },
      { runId: "ddddddddddd3", points: [[NOW - D, 0.5], [NOW - D + HOUR, 0.6]] },
    ] as const;
    const readingsOf = (run: (typeof runs)[number]) =>
      run.points.map(([at, share]) => ({ at, status: "allowed" as const, limiting: "seven_day", windows: [{ name: "seven_day", share, resetsAt: R, status: "allowed" as const }] }));
    const handIn = (order: readonly (typeof runs)[number][]) => {
      let doc: UsageRollup | null = null;
      for (const run of order) {
        const r = readingsOf(run);
        doc = addToRollup(doc, run.runId, run.points[1][0], [work(r)], { ticket: "ENG-42", repo: REPO, waits: [], readings: r }, [], NOW);
      }
      return doc!;
    };
    const timed = handIn(runs);
    const kept = handIn([runs[2], runs[0], runs[1]]);
    delete kept.ledgerVersion;
    for (const w of kept.weekly!) for (const p of w.pieces) p.at = NOW - D;
    const { deps } = setup({});
    const bucket = taggedObjects();
    bucket.saved.set(USAGE_ROLLUP_KEY, kept);
    bucket.saved.set(PLAN_LIMIT_KEY, { v: 1, latest: null, readings: runs.flatMap((run) => readingsOf(run).map((r) => ({ ...r, runId: run.runId }))), ids: runs.map((run) => run.runId) });
    bucket.saved.set(USAGE_FILL_KEY, { v: 1, queue: [], read: [], fails: null, retryAt: 0, doneAt: NOW - HOUR, tags: { rollup: null, rows: null } });
    withBucket(deps, bucket);
    expect(await usageFillTick(deps)).toContain("weekly ledger rebuilt");
    const rebuilt = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(rebuilt.weekly).toEqual(timed.weekly);
    expect(rebuilt.days.map((d) => [d.day, d.limit])).toEqual(timed.days.map((d) => [d.day, d.limit]));
    expect(rebuilt.days.map((d) => d.models)).toEqual(kept.days.map((d) => d.models));
    const once = JSON.stringify(rebuilt);
    await usageFillTick(deps);
    expect(JSON.stringify(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY)))).toBe(once);
  });

  it("is not marked done from kept readings that do not read", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    const old = addToRollup(null, "ddddddddddd1", NOW - HOUR, [work()], { ticket: "ENG-42", repo: REPO, waits: [], readings: [] }, [], NOW)!;
    delete old.ledgerVersion;
    bucket.saved.set(USAGE_ROLLUP_KEY, old);
    bucket.saved.set(PLAN_LIMIT_KEY, { v: 2, held: "by a later version" });
    bucket.saved.set(USAGE_FILL_KEY, { v: 1, queue: [], read: [], fails: null, retryAt: 0, doneAt: NOW - HOUR, tags: { rollup: null, rows: null } });
    withBucket(deps, bucket);
    expect(await usageFillTick(deps)).not.toContain("weekly ledger rebuilt");
    expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.ledgerVersion).toBeUndefined();
    expect(deps.recent.list().some((one) => one.outcome.includes("the weekly ledger was not rebuilt"))).toBe(true);
  });
});

describe("Codex's runs from before its use was recorded", () => {
  const reviews = (n: number) => Array.from({ length: n }, (_, round) => ({ role: "code" as const, round, verdict: null }));

  it("are the runs with reviews the roll-up has no Codex use of, started before its first", () => {
    const first = NOW - 86_400_000;
    const doc = {
      v: 1 as const,
      since: new Date(NOW - 10 * 86_400_000).toISOString(),
      days: [{ day: new Date(first).toISOString().slice(0, 10), models: [{ company: "openai" as const, model: "gpt-5.6-sol", costUsd: 1, costMissing: 0, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, runs: 1 }], runs: { openai: 1 } }],
      ids: [NEW],
      runUses: [{ company: "openai" as const, runId: NEW, ticket: null, title: null, at: first, costUsd: 1, costMissing: 0, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, calls: 1 }],
    };
    const kept = rows([
      rowRun(OLD, NOW - 5 * 86_400_000, { reviews: reviews(3) }),
      rowRun(MID, NOW - 4 * 86_400_000, { reviews: reviews(2) }),
      rowRun(NEW, first, { reviews: reviews(1) }),
      rowRun("aaaaaaaaaaa4", NOW, { reviews: reviews(4) }),
      // Still going: its reviews' use comes with its end.
      rowRun("aaaaaaaaaaa5", NOW, { endedAt: null, startedAt: NOW - 3 * 86_400_000, reviews: reviews(6) }),
    ]);
    expect(codexUnrecorded(kept as never, doc, NOW)).toEqual({ runs: 2, calls: 5, before: new Date(first).toISOString().slice(0, 10) });
    expect(codexUnrecorded(kept as never, null, NOW)).toEqual({ runs: 4, calls: 10, before: new Date(NOW).toISOString().slice(0, 10) });
  });

  it("is counted when the roll-up or the rows change, not on every tick", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    bucket.saved.set(INSIGHTS_TICKETS_KEY, rows([rowRun(OLD, NOW - 40 * 86_400_000, { reviews: reviews(3) })]));
    bucket.saved.set(USAGE_ROLLUP_KEY, { v: 1, since: new Date(NOW - 86_400_000).toISOString(), days: [], ids: [] });
    expect(await usageFillTick(deps)).toContain("Codex's earlier runs counted");
    expect(readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!.unrecorded?.openai).toEqual({ runs: 1, calls: 3, before: new Date(NOW).toISOString().slice(0, 10) });
    // Its own write changed the roll-up: counted once more, to the same.
    await usageFillTick(deps);
    expect(await usageFillTick(deps)).toBe("");
  });
});
