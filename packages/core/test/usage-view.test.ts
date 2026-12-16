import { describe, expect, it } from "vitest";
import {
  FRESH_READING_MS,
  USAGE_PAGE_RUNS,
  readAgentSignIn,
  readAgentUse,
  readFreshRead,
  readPlanLimitView,
  readReadPlanAnswer,
  readSignIns,
  readUsagePage,
  readUsageView,
  usagePage,
  wantsFreshRead,
  type RollupDay,
  type RollupRun,
  type UsageRollup,
  type UsageView,
} from "../src/index";

/** The Usage page's answer as one contract (usage-view.ts). Every figure is made up. */

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);
const MINUTE = 60_000;
const DAY = 86_400_000;
const T = (input: number) => ({ input, output: 1, cacheRead: 0, cacheWrite: 0 });

const reading = (at: number) => ({ at, status: "allowed", limiting: "seven_day", windows: [{ name: "seven_day", share: 0.4, resetsAt: NOW + DAY, status: "allowed" }] });
const view = (over: Partial<UsageView["limit"]> = {}, signIn: unknown = []): UsageView =>
  readUsageView({ limit: { billing: "subscription", reading: null, read: true, from: null, fresh: { state: "idle", at: null, failed: null }, ...over }, page: null, signIn })!;

describe("how each agent signs in", () => {
  it("reads a seen or saved kind with its time, and one not known", () => {
    expect(readAgentSignIn({ company: "anthropic", kind: "subscription", how: "seen", at: NOW })).toEqual({ company: "anthropic", kind: "subscription", how: "seen", at: NOW });
    expect(readAgentSignIn({ company: "openai", kind: "api_key", how: "saved", at: NOW })).toMatchObject({ kind: "api_key", how: "saved" });
    expect(readAgentSignIn({ company: "openai", kind: null })).toEqual({ company: "openai", kind: null, how: null, at: null });
  });

  it("refuses a kind without where it came from or when, and an unknown kind", () => {
    expect(readAgentSignIn({ company: "anthropic", kind: "subscription", how: "guessed", at: NOW })).toBeNull();
    expect(readAgentSignIn({ company: "anthropic", kind: "subscription", how: "seen" })).toBeNull();
    expect(readAgentSignIn({ company: "anthropic", kind: "tokens", how: "seen", at: NOW })).toBeNull();
    expect(readAgentSignIn({ company: "google", kind: null })).toBeNull();
  });

  it("always gives both companies, Anthropic's first, not known when missing", () => {
    const both = readSignIns([{ company: "openai", kind: "api_key", how: "seen", at: NOW }]);
    expect(both.map((one) => [one.company, one.kind])).toEqual([
      ["anthropic", null],
      ["openai", "api_key"],
    ]);
    expect(readSignIns("nonsense").map((one) => one.kind)).toEqual([null, null]);
  });
});

describe("the plan's status", () => {
  it("reads where the newest reading came from, and the fresh read", () => {
    const limit = readPlanLimitView({
      billing: "subscription",
      reading: reading(NOW),
      read: true,
      from: { kind: "fill", ticket: "ENG-12" },
      fresh: { state: "reading", at: NOW },
    })!;
    expect(limit.from).toEqual({ kind: "fill", ticket: "ENG-12" });
    expect(limit.fresh).toEqual({ state: "reading", at: NOW, failed: null });
  });

  it("takes an answer from an older control function: nothing known of where, no read under way", () => {
    const limit = readPlanLimitView({ billing: "subscription", reading: reading(NOW), read: true })!;
    expect(limit.from).toBeNull();
    expect(limit.fresh).toEqual({ state: "idle", at: null, failed: null });
  });

  it("gives a failed read a plain line, and cuts a long one", () => {
    expect(readFreshRead({ state: "failed", at: NOW }).failed).toBe("The plan could not be read.");
    expect(readFreshRead({ state: "failed", at: NOW, failed: "x".repeat(900) }).failed).toHaveLength(300);
    expect(readFreshRead({ state: "idle", failed: "left over" }).failed).toBeNull();
    expect(readFreshRead({ state: "busy" }).state).toBe("idle");
  });

  it("asks for a fresh read only when the newest reading is old or missing, none is under way, and none failed just now", () => {
    expect(wantsFreshRead(view(), NOW)).toBe(true);
    expect(wantsFreshRead(view({ reading: reading(NOW - FRESH_READING_MS + MINUTE) }), NOW)).toBe(false);
    expect(wantsFreshRead(view({ reading: reading(NOW - FRESH_READING_MS) }), NOW)).toBe(true);
    expect(wantsFreshRead(view({ fresh: { state: "reading", at: NOW - MINUTE, failed: null } }), NOW)).toBe(false);
    expect(wantsFreshRead(view({ fresh: { state: "failed", at: NOW - MINUTE, failed: "no" } }), NOW)).toBe(false);
    expect(wantsFreshRead(view({ fresh: { state: "failed", at: NOW - FRESH_READING_MS, failed: "no" } }), NOW)).toBe(true);
    expect(wantsFreshRead(view({}, [{ company: "anthropic", kind: "api_key", how: "seen", at: NOW }]), NOW)).toBe(false);
  });

  it("reads the answer to a request for a read", () => {
    expect(readReadPlanAnswer({ started: false, why: "under_way" })).toEqual({ started: false, why: "under_way" });
    expect(readReadPlanAnswer({ started: true, why: "soon" })).toBeNull();
  });
});

const day = (date: string, anthropic: { cost: number | null; missing?: number; calls?: number; runs?: number } | null, openai: { cost: number | null; calls?: number } | null = null): RollupDay => ({
  day: date,
  models: [
    ...(anthropic ? [{ company: "anthropic" as const, model: "claude-opus-5-5", costUsd: anthropic.cost, costMissing: anthropic.missing ?? 0, tokens: T(100), runs: anthropic.runs ?? 1, ...(anthropic.calls === undefined ? {} : { calls: anthropic.calls }) }] : []),
    ...(openai ? [{ company: "openai" as const, model: "gpt-5.6-sol", costUsd: openai.cost, costMissing: openai.cost === null ? 1 : 0, tokens: T(10), runs: 1, calls: openai.calls ?? 1 }] : []),
  ],
  runs: { ...(anthropic ? { anthropic: anthropic.runs ?? 1 } : {}), ...(openai ? { openai: 1 } : {}) },
});

const run = (runId: string, company: RollupRun["company"], at: number, over: Partial<RollupRun> = {}): RollupRun => ({
  company,
  runId,
  ticket: "ENG-7",
  title: null,
  at,
  costUsd: 1,
  costMissing: 0,
  tokens: T(5),
  calls: 2,
  ...over,
});

const doc = (over: Partial<UsageRollup> = {}): UsageRollup => ({
  v: 1,
  since: "2026-11-20T10:00:00.000Z",
  days: [
    day("2026-11-20", { cost: 2, calls: 3 }),
    day("2026-11-30", { cost: 1, missing: 1, calls: 2 }),
    day("2026-12-12", { cost: 3, calls: 4, runs: 2 }, { cost: 0.5, calls: 2 }),
    day("2026-12-14", null, { cost: null, calls: 1 }),
  ],
  ids: [],
  tickets: [{ key: "ENG-7", title: "Fix the export", repo: "example-org/backend" }],
  ...over,
});

describe("each agent's use", () => {
  it("gives both agents, by day in the period and by month over every kept day", () => {
    const page = usagePage(doc(), NOW, 7);
    const [claude, codex] = page.agents;
    expect(claude!.company).toBe("anthropic");
    expect(claude!.byDay.map((one) => one.day)).toEqual(["2026-12-12"]);
    expect(claude!.total).toMatchObject({ costUsd: 3, calls: 4, runs: 2 });
    expect(claude!.byMonth).toEqual([
      expect.objectContaining({ month: "2026-11", costUsd: 3, costMissing: 1, calls: 5, runs: 2, firstDay: "2026-11-20", lastDay: "2026-11-30" }),
      expect.objectContaining({ month: "2026-12", costUsd: 3, firstDay: "2026-12-12", lastDay: "2026-12-12" }),
    ]);
    expect(codex!.byDay.map((one) => [one.day, one.costUsd, one.costMissing])).toEqual([
      ["2026-12-12", 0.5, 0],
      ["2026-12-14", null, 1],
    ]);
    expect(codex!.total).toMatchObject({ costUsd: 0.5, costMissing: 1, calls: 3 });
  });

  it("counts no calls on a day kept before calls were", () => {
    expect(usagePage(doc({ days: [day("2026-12-13", { cost: 1 })] }), NOW, 7).agents[0]!.total.calls).toBe(0);
  });

  it("is known from the first kept day with its use, or the older day the fill found", () => {
    expect(usagePage(doc(), NOW, 7).agents.map((one) => one.knownFrom)).toEqual(["2026-11-20", "2026-12-12"]);
    const filled = usagePage(doc({ knownFrom: { anthropic: "2026-11-06", openai: "2026-12-20" } }), NOW, 7);
    expect(filled.agents.map((one) => one.knownFrom)).toEqual(["2026-11-06", "2026-12-12"]);
    expect(usagePage(null, NOW, 7).agents.map((one) => one.knownFrom)).toEqual([null, null]);
  });

  it("lists the period's runs newest first, each agent its own, at most USAGE_PAGE_RUNS, with the ticket's title", () => {
    const runUses = [
      run("old", "anthropic", NOW - 20 * DAY),
      ...Array.from({ length: USAGE_PAGE_RUNS + 5 }, (_, i) => run(`r${i}`, "anthropic", NOW - DAY + i * MINUTE)),
      run("c1", "openai", NOW - 2 * DAY, { ticket: null }),
    ];
    const [claude, codex] = usagePage(doc({ runUses }), NOW, 7).agents;
    expect(claude!.byRun).toHaveLength(USAGE_PAGE_RUNS);
    expect(claude!.runsInPeriod).toBe(USAGE_PAGE_RUNS + 5);
    expect(claude!.byRun[0]!.runId).toBe(`r${USAGE_PAGE_RUNS + 4}`);
    expect(claude!.byRun[0]!.title).toBe("Fix the export");
    expect(claude!.byRun.some((one) => one.runId === "old")).toBe(false);
    expect(codex!.byRun.map((one) => [one.runId, one.ticket, one.title])).toEqual([["c1", null, null]]);
  });

  it("says what ran before it was recorded, and nothing when nothing did", () => {
    const page = usagePage(doc({ unrecorded: { openai: { runs: 40, calls: 120, before: "2026-12-12" }, anthropic: { runs: 0, calls: 0, before: "2026-12-11" } } }), NOW, 30);
    expect(page.agents.map((one) => one.unrecorded)).toEqual([null, { runs: 40, calls: 120, before: "2026-12-12" }]);
  });

  it("comes back whole through the page's reader, and a page from before has none of either agent", () => {
    const page = usagePage(doc({ runUses: [run("r1", "anthropic", NOW - DAY)] }), NOW, 30);
    const back = readUsagePage(JSON.parse(JSON.stringify(page)))!;
    expect(back.agents).toEqual(page.agents);
    const { agents: _agents, ...older } = page;
    const old = readUsagePage(JSON.parse(JSON.stringify(older)))!;
    expect(old.agents.map((one) => [one.company, one.knownFrom, one.byDay.length, one.total.calls])).toEqual([
      ["anthropic", null, 0, 0],
      ["openai", null, 0, 0],
    ]);
  });

  it("drops a run, day or month that is not one, and keeps the rest", () => {
    const one = readAgentUse({
      company: "openai",
      knownFrom: "12 Dec",
      total: { costUsd: 1, costMissing: 0, tokens: T(1), calls: 1, runs: 1 },
      byDay: [{ day: "2026-12-12", costUsd: 1, costMissing: 0, tokens: T(1), calls: 1, runs: 1 }, { day: "yesterday" }],
      byMonth: [{ month: "2026-12", firstDay: "2026-12-12", lastDay: "2026-12-12", costUsd: -1, costMissing: 0, tokens: T(1), calls: 1, runs: 1 }],
      byRun: [{ runId: "r 1", at: NOW, costUsd: 1, costMissing: 0, tokens: T(1), calls: 1 }, { runId: "r2", ticket: "not a key", at: NOW, costUsd: null, costMissing: 1, tokens: T(1), calls: 1 }],
      unrecorded: { runs: 0, calls: 0, before: "2026-12-12" },
    })!;
    expect(one.knownFrom).toBeNull();
    expect(one.byDay).toHaveLength(1);
    expect(one.byMonth).toHaveLength(0);
    expect(one.byRun.map((run) => [run.runId, run.ticket])).toEqual([["r2", null]]);
    expect(one.runsInPeriod).toBe(1);
    expect(one.unrecorded).toBeNull();
    expect(readAgentUse({ company: "openai", total: { costUsd: 1 } })).toBeNull();
  });
});

describe("the whole answer", () => {
  it("reads the plan's status, the page and the sign-ins; refuses a broken page", () => {
    const answer = { limit: { billing: "subscription", reading: null, read: true }, page: usagePage(doc(), NOW, 30), signIn: [{ company: "anthropic", kind: "subscription", how: "seen", at: NOW }] };
    const read = readUsageView(JSON.parse(JSON.stringify(answer)))!;
    expect(read.signIn.map((one) => one.kind)).toEqual(["subscription", null]);
    expect(read.page!.agents).toHaveLength(2);
    expect(readUsageView({ ...answer, page: { days: 30 } })).toBeNull();
    expect(readUsageView({ ...answer, page: null })!.page).toBeNull();
    expect(readUsageView({ page: null })).toBeNull();
  });
});
