import { describe, expect, it } from "vitest";
import {
  ROLLUP_DAYS,
  ROLLUP_RUNS,
  addToRollup,
  readUsageRollup,
  readUsageWindow,
  usageWindow,
  type SessionUsage,
  type UsageRollup,
} from "../src/screens";

/** What runs used, added up by day, company and model, for Runners (usage-rollup.ts). */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 12, 15);
const claude = (model: string, costUsd: number | null): SessionUsage => ({
  company: "anthropic",
  step: "work",
  model,
  effort: "max",
  costUsd,
  tokens: { input: 100, output: 1_000, cacheRead: 10_000, cacheWrite: 500 },
  turns: 5,
  ms: 60_000,
});
const codex = (model: string | null, costUsd: number | null): SessionUsage => ({
  company: "openai",
  step: "code_review",
  model,
  effort: "high",
  costUsd,
  tokens: { input: 300, output: 200, cacheRead: 1_000, cacheWrite: 0 },
  turns: 1,
  ms: 9_000,
});

describe("the roll-up", () => {
  it("adds each run once, counting a run once per model and company", () => {
    const one = addToRollup(null, "run1", NOW, [claude("claude-opus-5-5", 1), claude("claude-opus-5-5", 0.5), codex("gpt-5.6-sol", 0.1)])!;
    expect(addToRollup(one, "run1", NOW, [claude("claude-opus-5-5", 1)])).toBeNull();
    expect(addToRollup(one, "run2", NOW, [])).toBeNull();
    const two = addToRollup(one, "run2", NOW, [codex(null, null), codex("gpt-5.6-sol", 0.2)])!;
    expect(readUsageRollup(JSON.parse(JSON.stringify(two)))).toEqual(two);
    const window = usageWindow(two, NOW);
    expect(window.companies.map((company) => [company.company, company.runs])).toEqual([
      ["anthropic", 1],
      ["openai", 2],
    ]);
    const openai = window.companies[1]!;
    expect(openai.costUsd).toBeCloseTo(0.3);
    expect(openai.costMissing).toBe(1);
    expect(openai.models.map((model) => [model.model, model.runs, model.costUsd])).toEqual([
      ["gpt-5.6-sol", 2, expect.closeTo(0.3)],
      [null, 1, null],
    ]);
    expect(window.companies[0]!.models).toEqual([{ model: "claude-opus-5-5", costUsd: 1.5, costMissing: 0, tokens: 23_200, runs: 1 }]);
    expect(readUsageWindow(JSON.parse(JSON.stringify(window)))).toEqual(window);
  });

  it("shows the last 30 days, and since when while recording is younger", () => {
    let doc: UsageRollup | null = null;
    for (let day = ROLLUP_DAYS + 5; day >= 0; day--) doc = addToRollup(doc, `run${day}`, NOW - day * DAY, [claude("claude-sonnet-5-5", 1)]);
    // Bounded: the sums of ROLLUP_DAYS days.
    expect(doc!.days).toHaveLength(ROLLUP_DAYS);
    const window = usageWindow(doc, NOW);
    expect(window.since).toBeNull();
    expect(window.companies[0]!.runs).toBe(30);
    expect(window.companies[0]!.costUsd).toBe(30);
    const young = addToRollup(null, "new", NOW - 2 * DAY, [claude("claude-opus-5-5", 1)])!;
    expect(usageWindow(young, NOW).since).toBe(new Date(NOW - 2 * DAY).toISOString());
    expect(usageWindow(null, NOW)).toEqual({ days: 30, since: null, companies: [] });
    // Recording began during the window's first day: that day is not whole.
    const firstDay = addToRollup(null, "first", NOW - 29 * DAY, [claude("claude-opus-5-5", 1)])!;
    expect(usageWindow(firstDay, NOW).since).toBe(new Date(NOW - 29 * DAY).toISOString());
  });

  it("keeps the ids of the last ROLLUP_RUNS runs, no more", () => {
    let doc: UsageRollup = { v: 1, since: new Date(NOW).toISOString(), days: [], ids: Array.from({ length: ROLLUP_RUNS }, (_, i) => `old${i}`) };
    doc = addToRollup(doc, "newest", NOW, [claude("claude-opus-5-5", 1)])!;
    expect(doc.ids).toHaveLength(ROLLUP_RUNS);
    expect(doc.ids.at(-1)).toBe("newest");
    expect(doc.ids[0]).toBe("old1");
    // Well under the bound in size.
    expect(JSON.stringify(doc).length).toBeLessThan(300_000);
  });

  it("starts again from a document it cannot read", () => {
    expect(readUsageRollup({ v: 2 })).toBeNull();
    expect(readUsageRollup("no")).toBeNull();
    expect(addToRollup(readUsageRollup({ v: 2 }), "run1", NOW, [claude("claude-opus-5-5", 1)])?.ids).toEqual(["run1"]);
  });
});
