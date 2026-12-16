import { describe, expect, it } from "vitest";
import {
  API_PRICES_HELP,
  CODEX_PRICES,
  LIST_PRICES_HELP,
  NO_PRICE_WORDS,
  USAGE_COMPANIES,
  codexCostUsd,
  companyCostWords,
  companyCosts,
  paidWords,
  usageGroupName,
  USAGE_MAX_SESSIONS,
  addTotals,
  costExact,
  costWords,
  minutesExact,
  minutesWords,
  parseRunEventLine,
  readUsage,
  readUsageNote,
  readUsageTotal,
  tokenExact,
  tokenKinds,
  tokenWords,
  totalCostWords,
  usageNoteLines,
  usageTotal,
  type SessionUsage,
} from "../src/screens";

/** What a run's Claude Code used (usage.ts): the record, its sums, its note lines and its words. */

const work: SessionUsage = {
  company: "anthropic",
  step: "work",
  model: "claude-opus-5-5",
  effort: "max",
  costUsd: 3.417215,
  tokens: { input: 1_840, output: 41_260, cacheRead: 2_318_400, cacheWrite: 96_310 },
  turns: 38,
  ms: 702_000,
};
const stopped: SessionUsage = {
  company: "anthropic",
  step: "tests",
  model: "claude-sonnet-5-5",
  effort: "high",
  costUsd: null,
  tokens: { input: 310, output: 6_020, cacheRead: 388_000, cacheWrite: 21_400 },
  turns: null,
  ms: 191_000,
};

describe("a run's record", () => {
  it("adds its sessions up, and says when one did not say its cost", () => {
    const total = usageTotal([work, stopped])!;
    expect(total.costUsd).toBeCloseTo(3.417215);
    expect(total.costMissing).toBe(1);
    expect(total.tokens).toEqual({ input: 2_150, output: 47_280, cacheRead: 2_706_400, cacheWrite: 117_710 });
    expect(total.ms).toBe(893_000);
    expect(total.sessions).toBe(2);
    expect(totalCostWords(total)).toBe("at least $3.42 at API prices");
    // A run that recorded nothing, as one from before this, has no total: never zero.
    expect(usageTotal([])).toBeNull();
    expect(totalCostWords(usageTotal([stopped])!)).toBeNull();
  });

  it("adds runs up for the ticket, leaving out the runs that recorded nothing", () => {
    const one = usageTotal([work])!;
    const two = usageTotal([stopped])!;
    const ticket = addTotals([one, null, two, undefined])!;
    expect(ticket.sessions).toBe(2);
    expect(ticket.costUsd).toBeCloseTo(3.417215);
    expect(ticket.costMissing).toBe(1);
    expect(addTotals([null, undefined])).toBeNull();
    expect(readUsageTotal(JSON.parse(JSON.stringify(ticket)))).toEqual(ticket);
    expect(readUsageTotal({ ...ticket, ms: -1 })).toBeNull();
  });

  it("reads a worker's record field by field, leaving out what does not read", () => {
    const read = readUsage([work, { ...work, step: "lunch" }, { ...work, costUsd: -1 }, { ...stopped, model: "gpt-x" }, "no"]);
    expect(read).toEqual([work, { ...stopped, model: null }]);
    expect(readUsage("no")).toBeUndefined();
    expect(readUsage(Array.from({ length: USAGE_MAX_SESSIONS + 5 }, () => work))).toHaveLength(USAGE_MAX_SESSIONS);
  });

  it("goes on an event, and an event whose record does not read still stands without it", () => {
    const line = (used: unknown) =>
      JSON.stringify({ v: 1, seq: 3, ts: "2026-12-11T10:00:00.000Z", runId: "5a3b1e0c9d21", phase: 3, kind: "run", title: "Claude Code finished the work", doing: "", used });
    expect(parseRunEventLine(line(work))?.used).toEqual(work);
    const odd = parseRunEventLine(line({ step: "work" }));
    expect(odd).not.toBeNull();
    expect(odd?.used).toBeUndefined();
  });
});

describe("a run's end note", () => {
  it("writes each session on a line of its own that reads back as it was, to the second and the millionth of a dollar", () => {
    const lines = usageNoteLines([work, stopped]);
    expect(lines[0]).toBe(
      "Claude Code's use in this run, at API prices. The Claude plan is a subscription, so this is what the same work would cost through the API:",
    );
    expect(lines[2]).toBe(
      "- Claude Code, work: `claude-opus-5-5` at `max`, 38 turns, 702 s, 1840 input, 41260 output, 2318400 cache read and 96310 cache written tokens, $3.417215 at API prices",
    );
    expect(lines[3]).toBe(
      "- Claude Code, tests: `claude-sonnet-5-5` at `high`, ? turns, 191 s, 310 input, 6020 output, 388000 cache read and 21400 cache written tokens, cost not said",
    );
    const note = ["**Autopilot** opened a pull request: https://example.com/pull/1", "", "> Done.", "", ...lines, "", "Run 5a3b1e0c9d21 ended."].join("\n");
    expect(readUsageNote(note)).toEqual([work, stopped]);
    expect(usageNoteLines([])).toEqual([]);
  });

  it("reads nothing from a note without the lines, nor from a quoted line that looks like one", () => {
    expect(readUsageNote("**Autopilot** could not finish this run.\n\nRun 5a3b1e0c9d21 ended.")).toEqual([]);
    const [, , line] = usageNoteLines([work]);
    expect(readUsageNote(`> ${line}`)).toEqual([]);
  });
});

describe("the words", () => {
  it("rounds for people", () => {
    expect(costWords(0.4213)).toBe("$0.42");
    expect(costWords(0.003)).toBe("under $0.01");
    expect(costWords(0)).toBe("$0.00");
    expect(costWords(12.6)).toBe("$13");
    expect(costWords(1_240.2)).toBe("$1,240");
    expect(tokenWords(840)).toBe("840 tokens");
    expect(tokenWords(1)).toBe("1 token");
    expect(tokenWords(8_400)).toBe("8.4K tokens");
    expect(tokenWords(12_345)).toBe("12K tokens");
    expect(tokenWords(1_300_000)).toBe("1.3M tokens");
    expect(tokenWords(2_000_000)).toBe("2M tokens");
    expect(tokenWords(24_600_000)).toBe("25M tokens");
    expect(minutesWords(10_000)).toBe("under 1 min");
    expect(minutesWords(14 * 60_000 + 10_000)).toBe("14 min");
    expect(minutesWords(125 * 60_000)).toBe("2 h 5 min");
    expect(minutesWords(120 * 60_000)).toBe("2 h");
  });

  it("gives the exact figure for the hover", () => {
    expect(costExact(0.421337)).toBe("$0.4213");
    expect(tokenExact(1_234_567)).toBe("1,234,567 tokens");
    expect(tokenKinds(work.tokens)).toBe("1,840 input, 41,260 output, 2,318,400 read from the cache, 96,310 written to the cache");
    expect(minutesExact(822_000)).toBe("13 min 42 s");
    expect(minutesExact(3_725_000)).toBe("1 h 2 min 5 s");
    expect(minutesExact(5_000)).toBe("5 s");
  });

  it("never calls the cost a charge or a bill", () => {
    const said = [API_PRICES_HELP, ...usageNoteLines([work, stopped]), totalCostWords(usageTotal([work])!) ?? ""].join(" ");
    expect(said).not.toMatch(/charg|bill|spent|paid/i);
    expect(API_PRICES_HELP).toBe("Your Claude plan is a subscription, so this is what the same work would cost through the API.");
  });
});

/** Codex's calls (OpenAI, paid by the token) beside Claude Code's sessions (Anthropic, on a subscription). */
const codexTokens = { input: 315, output: 4_122, cacheRead: 24_448, cacheWrite: 0 };
const planReview: SessionUsage = {
  company: "openai",
  step: "plan_review",
  model: "gpt-5.6-sol",
  effort: "high",
  costUsd: codexCostUsd("gpt-5.6-sol", codexTokens),
  tokens: codexTokens,
  turns: 1,
  ms: 42_000,
};
const unpriced: SessionUsage = { ...planReview, step: "code_review", model: null, costUsd: null, ms: 61_000 };

describe("by company and model", () => {
  it("prices Codex's tokens at list prices, and never guesses a price it does not know", () => {
    expect(CODEX_PRICES["gpt-5.6-sol"]).toEqual({ input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 30 });
    expect(Object.keys(CODEX_PRICES)).toHaveLength(12);
    // Cache writes at the 30-minute price, or at the input price where none is listed.
    const written = { input: 0, output: 0, cacheRead: 0, cacheWrite: 1_000_000 };
    expect(codexCostUsd("gpt-6.2-sol", written)).toBe(2.5);
    expect(codexCostUsd("gpt-5.5", written)).toBe(5);
    expect(codexCostUsd("gpt-6.2-sol", { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 })).toBeCloseTo(12.1);
    // 315 × $5 + 24,448 × $0.50 + 4,122 × $30, per million.
    expect(codexCostUsd("gpt-5.6-sol", codexTokens)).toBeCloseTo((315 * 5 + 24_448 * 0.5 + 4_122 * 30) / 1e6, 10);
    expect(codexCostUsd("gpt-9-unknown", codexTokens)).toBeNull();
    expect(codexCostUsd(null, codexTokens)).toBeNull();
    expect(codexCostUsd("toString", codexTokens)).toBeNull();
  });

  it("reads an old record, without a company, as Claude Code's", () => {
    const { company: _, ...old } = work;
    expect(readUsage([old])).toEqual([work]);
    // A Claude record keeps only a model a person may pick; Codex's keeps the name Codex gave.
    expect(readUsage([{ ...planReview, model: "gpt-5.6-sol" }, { ...work, model: "gpt-5.6-sol" }])).toEqual([planReview, { ...work, model: null }]);
    expect(readUsage([{ ...planReview, company: "acme" }, { ...planReview, model: "two words" }])).toEqual([{ ...planReview, model: null }]);
  });

  it("adds up by company, model and effort, and never adds a subscription's cost to a charge", () => {
    const total = usageTotal([work, planReview, stopped, unpriced, planReview])!;
    // The figures at the top are Claude Code's, but for the tokens, which are everyone's.
    expect(total.costUsd).toBeCloseTo(3.417215);
    expect(total.costMissing).toBe(1);
    expect(total.ms).toBe(893_000);
    expect(total.sessions).toBe(5);
    expect(total.tokens.cacheRead).toBe(2_706_400 + 3 * 24_448);
    expect(total.by.map((one) => [one.company, one.model, one.effort, one.sessions])).toEqual([
      ["anthropic", "claude-opus-5-5", "max", 1],
      ["anthropic", "claude-sonnet-5-5", "high", 1],
      ["openai", "gpt-5.6-sol", "high", 2],
      ["openai", null, "high", 1],
    ]);
    const costs = companyCosts(total);
    expect(costs.map((one) => one.company)).toEqual(["anthropic", "openai"]);
    expect(costs[1]!.costUsd).toBeCloseTo(2 * planReview.costUsd!);
    expect(costs[1]!.costMissing).toBe(1);
    // A ticket's runs add up the same way, and a page reads the groups back.
    const ticket = addTotals([usageTotal([work, planReview]), usageTotal([unpriced, planReview])])!;
    expect(ticket.by.find((one) => one.model === "gpt-5.6-sol")?.sessions).toBe(2);
    expect(readUsageTotal(JSON.parse(JSON.stringify(ticket)))).toEqual(ticket);
    // A total from before the groups reads with none.
    const { by: _, ...old } = ticket;
    expect(readUsageTotal(old)?.by).toEqual([]);
  });

  it("writes Codex's calls on the end note, and reads them back as they were", () => {
    const lines = usageNoteLines([work, planReview, unpriced]);
    expect(lines[0]).toMatch(/^What this run used\. .*Codex is paid by the token/);
    expect(lines[3]).toBe(
      `- Codex, plan_review: \`gpt-5.6-sol\` at \`high\`, 1 turns, 42 s, 315 input, 4122 output, 24448 cache read and 0 cache written tokens, $${planReview.costUsd!.toFixed(6).replace(/0+$/, "")} at list prices`,
    );
    expect(lines[4]).toBe(
      "- Codex, code_review: `unknown` at `high`, 1 turns, 61 s, 315 input, 4122 output, 24448 cache read and 0 cache written tokens, price not known",
    );
    const read = readUsageNote(lines.join("\n"));
    expect(read).toHaveLength(3);
    expect(read[1]).toEqual({ ...planReview, costUsd: Number(planReview.costUsd!.toFixed(6)) });
    expect(read[2]).toEqual(unpriced);
    // A cost in the other company's words is not a line this wrote.
    expect(readUsageNote(lines[2]!.replace("at API prices", "at list prices"))).toEqual([]);
  });

  it("says how each company is paid, and its cost, in plain words", () => {
    expect(USAGE_COMPANIES.anthropic).toEqual({ name: "Anthropic", tool: "Claude Code", paid: "subscription" });
    expect(USAGE_COMPANIES.openai).toEqual({ name: "OpenAI", tool: "Codex", paid: "token" });
    expect(paidWords("anthropic")).toBe("On a subscription");
    expect(paidWords("openai")).toBe("Paid by the token");
    expect(companyCostWords("anthropic", { costUsd: 0.42, costMissing: 0 })).toBe("$0.42 at API prices");
    expect(companyCostWords("openai", { costUsd: 0.18, costMissing: 1 })).toBe("at least $0.18 at list prices");
    expect(companyCostWords("openai", { costUsd: null, costMissing: 2 })).toBe(NO_PRICE_WORDS);
    expect(companyCostWords("anthropic", { costUsd: null, costMissing: 2 })).toBeNull();
    expect(usageGroupName(work)).toBe("Opus 5.5 · Max effort");
    expect(usageGroupName(planReview)).toBe("gpt-5.6-sol · High effort");
    expect(usageGroupName(unpriced)).toBe("Codex's default model · High effort");
    // Claude's words never speak of a charge; Codex's do, as OpenAI charges for each token.
    expect([API_PRICES_HELP, paidWords("anthropic")].join(" ")).not.toMatch(/charg|bill/i);
    expect(LIST_PRICES_HELP).toMatch(/charges for each token/);
  });
});
