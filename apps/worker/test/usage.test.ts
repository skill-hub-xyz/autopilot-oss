import { afterEach, describe, expect, it, vi } from "vitest";
import { costMissingIn, parseRunEventLine, sessionsIn, usageTotal, type RunEvent, type SessionUsage } from "@autopilot/core";
import { runClaude } from "../src/claude";
import { RunEvents } from "../src/emit";
import type { Exec, ExecHandle, ExecResult } from "../src/exec";
import { RunLog } from "../src/log";
import { UsageTally, lastCostState, withUsage, type ModelReport } from "../src/usage";

/**
 * What a run's Claude Code sessions used (usage.ts): each session adds its share as it ends,
 * however it ends, and a session picked up again is never counted twice. Claude Code reports a
 * resumed session's cost and its tokens by model for the whole session so far.
 */

afterEach(() => {
  vi.useRealTimers();
});

function listen() {
  const log = new RunLog(() => 0, () => {});
  const printed: string[] = [];
  const events = new RunEvents("0123456789ab", log, (line) => printed.push(line), () => Date.UTC(2026, 11, 11));
  const heard = () => printed.map((line) => parseRunEventLine(line)).filter((event): event is RunEvent => event !== null);
  return { log, events, heard };
}

const OPUS = "claude-opus-5-5";
const model = (input: number, output: number, cacheRead: number, cacheWrite: number, costUsd: number): ModelReport => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  costUsd,
});
const streamed = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

describe("the tally", () => {
  it("drops nothing past the cap: entries are joined, and the totals by company and model stay whole", () => {
    const tally = new UsageTally();
    const steps = ["work", "tests", "checks", "merge", "look_again", "explain", "review"] as const;
    const all: SessionUsage[] = [];
    for (let i = 0; i < 60; i++) {
      if (i % 3 === 2) {
        const call: SessionUsage = { company: "openai", step: "code_review", model: "gpt-5.6-sol", effort: "high", costUsd: i % 2 ? null : 0.1, tokens: { input: i, output: 1, cacheRead: 0, cacheWrite: 0 }, turns: 1, ms: 10 };
        all.push(tally.addCall(call)!);
      } else {
        all.push(tally.add({ step: steps[i % steps.length]!, model: i % 2 ? OPUS : "claude-sonnet-5-5", effort: i % 4 ? "max" : "high", costUsd: 0.25, models: { [i % 2 ? OPUS : "claude-sonnet-5-5"]: model(i, 2, 3, 4, 0.25) }, turns: 2, streamed, ms: 100 })!);
      }
    }
    const kept = tally.all();
    expect(kept.length).toBeLessThanOrEqual(40);
    const sum = (list: SessionUsage[], key: string) =>
      list
        .filter((one) => `${one.company} ${one.model}` === key)
        .reduce((t, one) => ({ cost: t.cost + (one.costUsd ?? 0), input: t.input + one.tokens.input, ms: t.ms + one.ms, turns: t.turns + (one.turns ?? 0) }), { cost: 0, input: 0, ms: 0, turns: 0 });
    for (const key of new Set(all.map((one) => `${one.company} ${one.model}`))) {
      const want = sum(all, key);
      const got = sum(kept, key);
      expect(got.cost).toBeCloseTo(want.cost, 9);
      expect({ ...got, cost: 0 }).toEqual({ ...want, cost: 0 });
    }
    // The 41st and later entries joined still count as the sessions they were, and their missing costs.
    expect(kept.reduce((n, one) => n + sessionsIn(one), 0)).toBe(60);
    expect(kept.reduce((n, one) => n + costMissingIn(one), 0)).toBe(all.filter((one) => one.costUsd === null).length);
    const total = usageTotal(kept)!;
    expect(total.by.reduce((n, one) => n + one.sessions, 0)).toBe(60);
    expect(total.by.reduce((n, one) => n + one.costMissing, 0)).toBe(all.filter((one) => one.costUsd === null).length);
  });

  it("rides on a task's result only when something was used", () => {
    const tally = new UsageTally();
    expect(withUsage({ status: "ready" }, tally)).toEqual({ status: "ready" });
    tally.add({ step: "draft_task", model: OPUS, effort: "max", costUsd: 0.5, models: { [OPUS]: model(1, 2, 3, 4, 0.5) }, turns: 1, streamed, ms: 1000 });
    expect(withUsage({ status: "ready" }, tally)).toEqual({ status: "ready", usage: [expect.objectContaining({ step: "draft_task", costUsd: 0.5 })] });
  });

  it("hands in a task's waits on the plan's limit with its result, left out when none", () => {
    const tally = new UsageTally();
    let now = 1_000;
    const ends = tally.waitBegins("draft_task", "seven_day", () => now);
    now += 30 * 60_000;
    ends();
    expect(withUsage({ status: "ready" }, tally)).toEqual({ status: "ready", waits: [{ step: "draft_task", from: 1_000, to: 1_000 + 30 * 60_000, window: "seven_day" }] });
  });

  it("adds each session as it ends, with its step, model and effort, and says it on the run's events", () => {
    const ears = listen();
    const tally = new UsageTally(ears.events);
    tally.add({
      step: "work",
      model: OPUS,
      effort: "max",
      sessionId: "s1",
      costUsd: 1.5,
      models: { [OPUS]: model(100, 2_000, 50_000, 4_000, 1.5) },
      turns: 12,
      streamed,
      ms: 600_000,
    });
    tally.add({
      step: "tests",
      model: OPUS,
      effort: "max",
      costUsd: 0.25,
      models: { [OPUS]: model(10, 300, 9_000, 1_000, 0.2), "claude-haiku-5-5": model(5, 50, 0, 0, 0.05) },
      turns: 3,
      streamed,
      ms: 90_000,
    });
    expect(tally.all()).toEqual<SessionUsage[]>([
      { company: "anthropic", step: "work", model: OPUS, effort: "max", costUsd: 1.5, tokens: { input: 100, output: 2_000, cacheRead: 50_000, cacheWrite: 4_000 }, turns: 12, ms: 600_000 },
      // Every model the session used counts: a smaller one for a side task too.
      { company: "anthropic", step: "tests", model: OPUS, effort: "max", costUsd: 0.25, tokens: { input: 15, output: 350, cacheRead: 9_000, cacheWrite: 1_000 }, turns: 3, ms: 90_000 },
    ]);
    const said = ears.heard();
    expect(said.map((event) => event.used?.step)).toEqual(["work", "tests"]);
    expect(said.map((event) => event.title)).toEqual(["Claude Code finished the work", "Claude Code finished fixing the tests"]);
  });

  it("counts only the new part of a session picked up again in the same run", () => {
    const tally = new UsageTally();
    const first = { step: "work" as const, model: OPUS, effort: "max", sessionId: "s1", streamed, ms: 1_000 };
    tally.add({ ...first, costUsd: 1, models: { [OPUS]: model(100, 1_000, 10_000, 500, 1) }, turns: 9 });
    // The explanation resumes the same session: Claude Code reports the whole session so far.
    tally.add({ ...first, step: "explain", costUsd: 1.25, models: { [OPUS]: model(120, 1_300, 30_000, 700, 1.25) }, turns: 2, ms: 500 });
    const [, explain] = tally.all();
    expect(explain?.costUsd).toBeCloseTo(0.25);
    expect(explain?.tokens).toEqual({ input: 20, output: 300, cacheRead: 20_000, cacheWrite: 200 });
    expect(explain?.turns).toBe(2);
    // A session of another id starts from nothing.
    tally.add({ ...first, sessionId: "s2", costUsd: 0.5, models: { [OPUS]: model(1, 1, 1, 1, 0.5) } });
    expect(tally.all()[2]?.costUsd).toBe(0.5);
  });

  it("counts only the new part of a session picked up from an earlier run, from what its kept file says", () => {
    const file = [
      JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "cost-state", sessionId: "s1", totalCostUSD: 0.5, modelUsage: { [OPUS]: { inputTokens: 1, outputTokens: 10, cacheReadInputTokens: 100, cacheCreationInputTokens: 1_000, costUSD: 0.4 } } }),
      JSON.stringify({ type: "cost-state", sessionId: "s1", totalCostUSD: 2, modelUsage: { [OPUS]: { inputTokens: 40, outputTokens: 400, cacheReadInputTokens: 40_000, cacheCreationInputTokens: 4_000, costUSD: 2 } } }),
      JSON.stringify({ type: "assistant", message: { content: [] } }),
      "",
    ].join("\n");
    expect(lastCostState(file)?.costUsd).toBe(2);
    const tally = new UsageTally();
    tally.seed("s1", Buffer.from(file));
    tally.add({ step: "work", model: OPUS, effort: "max", sessionId: "s1", costUsd: 2.75, models: { [OPUS]: model(50, 900, 70_000, 4_500, 2.75) }, turns: 6, streamed, ms: 1_000 });
    expect(tally.all()[0]?.costUsd).toBeCloseTo(0.75);
    expect(tally.all()[0]?.tokens).toEqual({ input: 10, output: 500, cacheRead: 30_000, cacheWrite: 500 });
    // A file that keeps no running total (an older Claude Code) leaves the session as reported.
    expect(lastCostState("not json\n{\"type\":\"user\"}\n")).toBeNull();
  });

  it("records a session that ended without a result: its streamed tokens and its time, and no cost", () => {
    const tally = new UsageTally();
    tally.add({ step: "checks", model: OPUS, effort: "max", streamed: { input: 3, output: 40, cacheRead: 500, cacheWrite: 60 }, ms: 30_000 });
    expect(tally.all()).toEqual([
      { company: "anthropic", step: "checks", model: OPUS, effort: "max", costUsd: null, tokens: { input: 3, output: 40, cacheRead: 500, cacheWrite: 60 }, turns: null, ms: 30_000 },
    ]);
  });
});

const lines = (...messages: unknown[]) => Buffer.from(messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
const assistant = (id: string, output: number) => ({
  type: "assistant",
  message: { id, content: [{ type: "text", text: "Working." }], usage: { input_tokens: 2, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } },
});
const done = (output: Buffer, more: Partial<ExecResult> = {}): ExecResult => ({
  code: 0,
  signal: null,
  stdout: output.toString("utf8"),
  raw: output,
  stderr: "",
  timedOut: false,
  truncated: false,
  ...more,
});

describe("runClaude", () => {
  it("records what the session used, less the time it waited on the person", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 11, 10));
    const report = { outcome: "done", summary: "Did it.", checks: "none" };
    const result = {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 7,
      total_cost_usd: 0.42,
      usage: { input_tokens: 9, output_tokens: 90, cache_read_input_tokens: 900, cache_creation_input_tokens: 99 },
      modelUsage: { [OPUS]: { inputTokens: 9, outputTokens: 90, cacheReadInputTokens: 900, cacheCreationInputTokens: 99, costUSD: 0.42 } },
      structured_output: report,
    };
    const output = lines(assistant("m1", 90), result);
    let given: ExecHandle | null = null;
    const exec: Exec = async (_command, _args, options) => {
      options.onStart?.({ write: () => true, end: () => undefined, pause: () => undefined, resume: () => undefined });
      vi.setSystemTime(Date.now() + 60_000);
      // The session waits on the person for an hour: its clock is stopped.
      given!.pause();
      vi.setSystemTime(Date.now() + 3_600_000);
      given!.resume();
      vi.setSystemTime(Date.now() + 60_000);
      options.onStdout?.(output);
      return done(output);
    };
    const tally = new UsageTally();
    const ears = listen();
    const outcome = await runClaude(exec, {
      command: ["claude"],
      cwd: "/work",
      env: {},
      prompt: "Work on ENG-42.",
      timeoutMs: Infinity,
      log: ears.log,
      model: OPUS,
      effort: "max",
      sessionId: "s1",
      session: { started: (handle) => void (given = handle), ended: () => undefined },
      usage: { tally, step: "work" },
    });
    expect(outcome.ok).toBe(true);
    expect(tally.all()).toEqual([
      { company: "anthropic", step: "work", model: OPUS, effort: "max", costUsd: 0.42, tokens: { input: 9, output: 90, cacheRead: 900, cacheWrite: 99 }, turns: 7, ms: 120_000 },
    ]);
  });

  it("says how long Claude Code worked, and how long it waited apart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 11, 10));
    const result = { type: "result", subtype: "success", is_error: false, num_turns: 4, structured_output: { outcome: "done", summary: "Did it.", checks: "none" } };
    const output = lines(result);
    const said = async (waits: number[]) => {
      let given: ExecHandle | null = null;
      const exec: Exec = async (_command, _args, options) => {
        options.onStart?.({ write: () => true, end: () => undefined, pause: () => undefined, resume: () => undefined });
        for (const wait of waits) {
          vi.setSystemTime(Date.now() + 6 * 60_000);
          // Waiting on the person, or on Codex reading the plan: its clocks are stopped.
          given!.pause();
          vi.setSystemTime(Date.now() + wait);
          given!.resume();
        }
        vi.setSystemTime(Date.now() + 7 * 60_000);
        options.onStdout?.(output);
        return done(output);
      };
      const printed: string[] = [];
      const log = new RunLog(Date.now, (line) => printed.push(line.slice(9)));
      const outcome = await runClaude(exec, {
        command: ["claude"],
        cwd: "/work",
        env: {},
        prompt: "Work on ENG-42.",
        timeoutMs: Infinity,
        log,
        session: { started: (handle) => void (given = handle), ended: () => undefined },
      });
      expect(outcome.ok).toBe(true);
      return printed.filter((line) => line.startsWith("Claude Code finished"));
    };
    expect(await said([])).toEqual(["Claude Code finished in 7.0 min, 4 turns, success"]);
    expect(await said([35 * 60_000])).toEqual(["Claude Code finished in 13.0 min, 4 turns, success (it also waited 35.0 min)"]);
    expect(await said([2_000])).toEqual(["Claude Code finished in 13.0 min, 4 turns, success"]);
    expect(await said([20 * 60_000, 90_000])).toEqual(["Claude Code finished in 19.0 min, 4 turns, success (it also waited 21.5 min)"]);
  });

  it("records a session that was stopped before its result: each streamed message once", async () => {
    const output = lines(assistant("m1", 10), assistant("m1", 10), assistant("m2", 30));
    const exec: Exec = async (_command, _args, options) => {
      options.onStdout?.(output);
      return done(output, { code: null, signal: "SIGKILL", timedOut: true });
    };
    const tally = new UsageTally();
    const outcome = await runClaude(exec, {
      command: ["claude"],
      cwd: "/work",
      env: {},
      prompt: "Fix the checks.",
      timeoutMs: 1_000,
      log: listen().log,
      model: "claude-sonnet-5-5",
      effort: "high",
      usage: { tally, step: "checks" },
    });
    expect(outcome.ok).toBe(false);
    const [used] = tally.all();
    expect(used).toMatchObject({ step: "checks", model: "claude-sonnet-5-5", effort: "high", costUsd: null, turns: null });
    expect(used?.tokens).toEqual({ input: 4, output: 40, cacheRead: 200, cacheWrite: 20 });
  });

  it("keeps the plan's limit as the session read it, and its wait at the limit as a step of its own", async () => {
    // Every figure is made up.
    const soon = Date.now() + 120;
    const reading = (share: number, status = "allowed") => ({
      type: "rate_limit_event",
      rate_limit_info: { status, rateLimitType: "five_hour", resetsAt: soon / 1000, unifiedWindows: { five_hour: { utilization: share, resetsAt: soon / 1000, status } } },
    });
    const refused = { type: "result", subtype: "success", is_error: true, result: "You've hit your usage limit" };
    const result = { type: "result", subtype: "success", is_error: false, num_turns: 2, structured_output: { outcome: "done", summary: "Did it.", checks: "none" } };
    const written: string[] = [];
    const exec: Exec = async (_command, _args, options) => {
      options.onStart?.({ write: (text) => (written.push(text), true), end: () => undefined, pause: () => undefined, resume: () => undefined });
      const before = lines(reading(0.2), assistant("m1", 5), reading(0.6), reading(1, "rejected"), refused);
      options.onStdout?.(before);
      // The session waits for the reset, then is told to carry on.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const after = lines(reading(0.01), result);
      options.onStdout?.(after);
      return done(Buffer.concat([before, after]));
    };
    const tally = new UsageTally();
    const outcome = await runClaude(exec, {
      command: ["claude"],
      cwd: "/work",
      env: {},
      prompt: "Work on ENG-42.",
      timeoutMs: Infinity,
      log: listen().log,
      limitMarginMs: 0,
      session: { started: () => undefined, ended: () => undefined },
      usage: { tally, step: "work" },
    });
    expect(outcome.ok).toBe(true);
    expect(written.some((text) => text.includes("usage limit has reset"))).toBe(true);
    const [used] = tally.all();
    expect(used!.limits!.map((one) => [one.status, one.windows[0]!.share])).toEqual([
      ["allowed", 0.2],
      ["allowed", 0.6],
      ["rejected", 1],
      ["allowed", 0.01],
    ]);
    const [wait, ...more] = tally.waits();
    expect(more).toEqual([]);
    expect(wait).toMatchObject({ step: "work", window: "five_hour" });
    expect(wait!.to).not.toBeNull();
    expect(wait!.to!).toBeGreaterThanOrEqual(wait!.from);
  });

  it("records no reading for a session that read none, and a wait the run ended in has no end", () => {
    const tally = new UsageTally();
    tally.add({ step: "checks", model: undefined, effort: undefined, streamed, ms: 1 });
    expect(tally.all()[0]).not.toHaveProperty("limits");
    const ends = tally.waitBegins("tests", null, () => 1000);
    expect(tally.waits()).toEqual([{ step: "tests", from: 1000, to: null, window: null }]);
    ends();
    ends();
    expect(tally.waits()[0]!.to).not.toBeNull();
  });
});

describe("how the agents signed in, and readings sent as they come", () => {
  it("keeps the latest kind seen per agent, sends each reading at once, and hands both in", () => {
    const sent: { at: number; seen: unknown }[] = [];
    const tally = new UsageTally();
    tally.saw("anthropic", "api_key", 1_000);
    tally.saw("openai", "api_key", 2_000);
    tally.sendReadings((reading, seen) => sent.push({ at: reading.at, seen }));
    tally.reading({ at: 3_000, status: "allowed", limiting: "seven_day", windows: [] });
    // A reading comes only to a subscription.
    expect(sent).toEqual([{ at: 3_000, seen: { anthropic: { kind: "subscription", at: 3_000 }, openai: { kind: "api_key", at: 2_000 } } }]);
    expect(withUsage({ status: "done" }, tally)).toEqual({ status: "done", signIn: { anthropic: { kind: "subscription", at: 3_000 }, openai: { kind: "api_key", at: 2_000 } } });
  });

  it("never lets a failed send stop the run", () => {
    const tally = new UsageTally(undefined, () => {
      throw new Error("the control function is away");
    });
    expect(() => tally.reading({ at: 1, status: "allowed", limiting: null, windows: [] })).not.toThrow();
    expect(tally.signIn().anthropic?.kind).toBe("subscription");
  });
});
