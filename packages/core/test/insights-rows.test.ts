import { describe, expect, it } from "vitest";
import {
  INSIGHTS_ROWS_MAX,
  RUN_STRETCHES_MAX,
  joinStretches,
  limitHoursByHour,
  readInsightsRows,
  readRunRecord,
  rowRunOf,
  runAnswered,
  runEnded,
  runFilled,
  runStarted,
  withRowMerge,
  withRowRun,
  type RowStretch,
  type SessionUsage,
} from "../src/index";

// Every figure here is made up.
const T0 = Date.UTC(2026, 11, 13, 9, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const RUN = "bbbbbbbbbbbb";

const started = () =>
  runStarted(RUN, T0, "subscription", { ticket: "ENG-7", title: "Debounce the search box", kind: "code", repos: ["example-org/web"], model: "opus", effort: "max", sentBy: "dev-one", sentAt: T0 - 5 * MIN });

const session = (costUsd: number | null): SessionUsage => ({
  company: "anthropic",
  step: "work",
  model: "opus",
  effort: "max",
  costUsd,
  tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
  turns: 3,
  ms: 60_000,
});

describe("a run's summary in its ticket's row", () => {
  it("is made from its record: stretches with waits and answers, reviews, marks, asks, approvals, cost on the day it ended", () => {
    let record = runEnded(started(), RUN, T0 + 60 * MIN, {
      used: [session(1.25), session(null)],
      waits: [{ step: "work", from: T0 + 10 * MIN, to: T0 + 20 * MIN, window: null }],
      ending: { note: "pr_opened", reason: "pr_opened" },
      pr: { url: "https://github.com/example-org/web/pull/3", openedAt: T0 + 40 * MIN, added: false },
      steps: [
        { k: "claude", from: T0, to: T0 + 5 * MIN },
        { k: "person", from: T0 + 5 * MIN, to: null, turn: "plan", askId: "p1" },
        { k: "tests_caught", from: T0 + 30 * MIN },
        { k: "tests_fixed", from: T0 + 35 * MIN },
        { k: "codex", from: T0 + 41 * MIN, to: T0 + 50 * MIN, role: "code", round: 1, verdict: "approved" },
        { k: "checks_failed", from: T0 + 55 * MIN },
      ],
      stepsCut: 0,
    })!;
    record = runAnswered(record, RUN, { askId: "p1", turn: "plan", at: T0 + 8 * MIN, by: "dev-two", verdict: "approved" })!;
    const run = rowRunOf(record);
    expect(run.stretches).toEqual<RowStretch[]>([
      { k: "claude", from: T0, to: T0 + 5 * MIN },
      { k: "person", from: T0 + 5 * MIN, to: T0 + 8 * MIN, who: "dev-two", turn: "plan" },
      { k: "limit", from: T0 + 10 * MIN, to: T0 + 20 * MIN },
      { k: "codex", from: T0 + 41 * MIN, to: T0 + 50 * MIN },
    ]);
    expect(run.reviews).toEqual([{ role: "code", round: 1, verdict: "approved" }]);
    expect(run.marks).toMatchObject({ testsCaught: 1, testsFixed: 1, checksFailed: 1, checksLeft: 0 });
    expect(run.asked).toEqual({ questions: 0, sentBack: 0 });
    expect(run.approvals).toEqual([{ by: "dev-two", at: T0 + 8 * MIN }]);
    expect(run.cost).toEqual({ subscription: 1.25, tokens: null, missing: 1 });
    expect(run.costDay).toBe("2026-12-13");
    expect(run.limitHours).toBeCloseTo(10 / 60, 4);
    expect(run).toMatchObject({ repo: "example-org/web", reason: "pr_opened", sentBy: "dev-one", steps: true });
  });

  it("keeps a plan Autopilot approved apart, counts no question it answered, and gives their time to Claude", () => {
    let record = runEnded(started(), RUN, T0 + 60 * MIN, {
      used: [],
      waits: [],
      ending: { note: "pr_opened", reason: "pr_opened" },
      pr: null,
      // As a worker from before the mark folds them: a person's turns.
      steps: [
        { k: "claude", from: T0, to: T0 + 5 * MIN },
        { k: "person", from: T0 + 5 * MIN, to: T0 + 5 * MIN, turn: "questions", askId: "q1" },
        { k: "claude", from: T0 + 5 * MIN, to: T0 + 9 * MIN },
        { k: "person", from: T0 + 9 * MIN, to: T0 + 10 * MIN, turn: "plan", askId: "p1" },
        { k: "claude", from: T0 + 10 * MIN, to: T0 + 60 * MIN },
      ],
      stepsCut: 0,
    })!;
    record = runAnswered(record, RUN, { askId: "q1", turn: "questions", at: T0 + 5 * MIN, by: "Autopilot", auto: true })!;
    record = runAnswered(record, RUN, { askId: "p1", turn: "plan", at: T0 + 10 * MIN, by: "Autopilot", verdict: "approved", auto: true })!;
    const run = rowRunOf(record);
    expect(run.stretches.every((one) => one.k === "claude")).toBe(true);
    expect(run.asked).toEqual({ questions: 0, sentBack: 0 });
    expect(run.approvals).toEqual([{ by: "Autopilot", at: T0 + 10 * MIN, auto: true }]);
  });

  it("is one plain working stretch for a run with no steps, never all Claude", () => {
    const record = runEnded(started(), RUN, T0 + 30 * MIN, { used: [], waits: [] })!;
    expect(rowRunOf({ ...record, stepsFrom: null, steps: [] }).stretches).toEqual([{ k: "working", from: T0, to: T0 + 30 * MIN }]);
  });

  it("replaces the run's summary in place, changes nothing when it is the same, and bounds the rows", () => {
    const run = rowRunOf(started());
    const one = withRowRun(null, "ENG-7", "Debounce", run, T0)!;
    expect(one.rows).toHaveLength(1);
    expect(withRowRun(one, "ENG-7", "Debounce", run, T0 + MIN)).toBeNull();
    const ended = rowRunOf(runEnded(started(), RUN, T0 + HOUR, {})!);
    const two = withRowRun(one, "ENG-7", null, ended, T0 + HOUR)!;
    expect(two.rows[0]!.runs).toHaveLength(1);
    expect(two.rows[0]!.runs[0]!.endedAt).toBe(T0 + HOUR);
    let many = two;
    for (let i = 0; i < INSIGHTS_ROWS_MAX + 5; i++) many = withRowRun(many, `ENG-${100 + i}`, null, { ...run, runId: `r${i}` }, T0 + i)!;
    expect(many.rows).toHaveLength(INSIGHTS_ROWS_MAX);
    // The rows changed longest ago went first.
    expect(many.rows.some((row) => row.key === "ENG-100")).toBe(false);
    expect(many.rows.some((row) => row.key === "ENG-7")).toBe(true);
    expect(readInsightsRows(JSON.parse(JSON.stringify(many)))).toEqual(many);
  });

  it("keeps the first merge of a pull request", () => {
    const merge = { url: "https://github.com/example-org/web/pull/3", at: T0, by: "dev-two", how: "autopilot" as const };
    const doc = withRowMerge(null, "ENG-7", merge, T0)!;
    expect(withRowMerge(doc, "ENG-7", { ...merge, by: "dev-three", how: "github" }, T0 + MIN)).toBeNull();
    expect(doc.rows[0]!.merges).toEqual([merge]);
  });

  it("joins stretches side by side, and past the bound joins the shortest into the one before", () => {
    const many: RowStretch[] = [];
    for (let i = 0; i < RUN_STRETCHES_MAX + 10; i++) many.push({ k: i % 2 === 0 ? "claude" : "codex", from: T0 + i * MIN, to: T0 + (i + 1) * MIN });
    const joined = joinStretches(many);
    expect(joined).toHaveLength(RUN_STRETCHES_MAX);
    expect(joined[0]!.from).toBe(T0);
    expect(joined[joined.length - 1]!.to).toBe(T0 + (RUN_STRETCHES_MAX + 10) * MIN);
    expect(joinStretches([{ k: "claude", from: 0, to: 1 }, { k: "claude", from: 1, to: 2 }])).toEqual([{ k: "claude", from: 0, to: 2 }]);
  });
});

describe("the fill's completion of a record", () => {
  it("fills only what the record lacks, never changes what it says, and says when nothing changes", () => {
    const ended = runEnded(started(), RUN, T0 + HOUR, { ending: { note: "pr_opened", reason: "pr_opened" } })!;
    const facts = {
      ticket: "ENG-99",
      kind: "plan" as const,
      repos: ["example-org/backend"],
      model: "sonnet",
      effort: "high",
      startedAt: T0 - HOUR,
      endedAt: T0 + 2 * HOUR,
      ending: { note: "stopped" as const, reason: "stopped" as const },
      stoppedBy: "dev-three",
      pr: { url: "https://github.com/example-org/web/pull/3", openedAt: null, added: false },
      noteUsage: null,
      steps: { steps: [{ k: "claude" as const, from: T0, to: T0 + HOUR }], cut: 0, waits: [], prOpenedAt: T0 + 30 * MIN },
    };
    const filled = runFilled(ended, RUN, T0 + 3 * HOUR, facts)!;
    expect(filled).toMatchObject({ ticket: "ENG-7", kind: "code", repos: ["example-org/web"], model: "opus", startedAt: T0, endedAt: T0 + HOUR, ending: { reason: "pr_opened" } });
    expect(filled).toMatchObject({ stoppedBy: "dev-three", stepsFrom: "log", filledAt: T0 + 3 * HOUR });
    expect(filled.pr).toEqual({ url: "https://github.com/example-org/web/pull/3", openedAt: T0 + 30 * MIN, added: false });
    expect(runFilled(filled, RUN, T0 + 4 * HOUR, facts)).toBeNull();
    expect(readRunRecord(JSON.parse(JSON.stringify(filled)), RUN)).toEqual(filled);
    // Steps the worker handed in stay.
    const worker = runEnded(started(), RUN, T0 + HOUR, { steps: [{ k: "codex", from: T0, to: T0 + HOUR }] })!;
    expect(runFilled(worker, RUN, T0, facts)!.steps).toEqual(worker.steps);
  });
});

describe("hours on the plan's limit, by day and hour", () => {
  it("splits a wait where it crosses an hour and a day", () => {
    const late = Date.UTC(2026, 11, 12, 23, 30);
    const byDay = limitHoursByHour([{ step: "work", from: late, to: late + HOUR, window: null }], late + HOUR);
    expect(byDay.get("2026-12-12")![23]).toBeCloseTo(0.5);
    expect(byDay.get("2026-12-13")![0]).toBeCloseTo(0.5);
  });
});

describe("a run's summary written late", () => {
  it("never replaces one made from a later write of the record", () => {
    const run = rowRunOf({ ...started(), rev: 3 });
    const doc = withRowRun(null, "ENG-7", null, run, T0)!;
    expect(withRowRun(doc, "ENG-7", null, { ...run, rev: 2, endedAt: null }, T0 + MIN)).toBeNull();
    expect(withRowRun(doc, "ENG-7", null, { ...run, rev: 4, endedAt: T0 + HOUR }, T0 + MIN)!.rows[0]!.runs[0]!.endedAt).toBe(T0 + HOUR);
  });
});
