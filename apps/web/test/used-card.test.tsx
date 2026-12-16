// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { addToRollup, usageWindow, type SessionUsage, type UsageRollup } from "@autopilot/core/screens";
import { UsedCard } from "../src/screens/runners/UsedCard";

/** Runners' "Used in the last 30 days" (UsedCard.tsx). */

afterEach(cleanup);

const NOW = Date.UTC(2026, 11, 12, 12);
const DAY = 86_400_000;
const claude = (model: string, costUsd: number): SessionUsage => ({
  company: "anthropic",
  step: "work",
  model,
  effort: "max",
  costUsd,
  tokens: { input: 1_000, output: 20_000, cacheRead: 900_000, cacheWrite: 40_000 },
  turns: 20,
  ms: 600_000,
});
const codex = (model: string | null, costUsd: number | null): SessionUsage => ({
  company: "openai",
  step: "code_review",
  model,
  effort: "high",
  costUsd,
  tokens: { input: 16_000, output: 5_000, cacheRead: 30_000, cacheWrite: 0 },
  turns: 1,
  ms: 50_000,
});

function windowOf(runs: [number, SessionUsage[]][]) {
  let doc: UsageRollup | null = null;
  runs.forEach(([daysAgo, sessions], i) => (doc = addToRollup(doc, `run${i}`, NOW - daysAgo * DAY, sessions) ?? doc));
  return usageWindow(doc, NOW);
}

describe("Used in the last 30 days", () => {
  it("shows each company with how it is paid, and each model with its tokens, cost and runs", () => {
    const used = windowOf([
      [40, [claude("claude-opus-5-5", 2), codex("gpt-5.6-sol", 0.25)]],
      [3, [claude("claude-opus-5-5", 2.5), codex("gpt-5.6-sol", 0.25)]],
      [2, [claude("claude-sonnet-5-5", 1), codex(null, null)]],
    ]);
    render(<UsedCard used={used} />);
    const card = screen.getByRole("region", { name: "Used in the last 30 days" });
    const anthropic = within(card).getByRole("region", { name: "Anthropic" });
    expect(anthropic.textContent).toContain("Anthropic · 2 runs");
    expect(anthropic.textContent).toContain("On a subscription. The same work would cost $3.50 at API prices.");
    expect(within(anthropic).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "Opus 5.5961K tokens$2.501 run",
      "Sonnet 5.5961K tokens$1.001 run",
    ]);
    const openai = within(card).getByRole("region", { name: "OpenAI" });
    expect(openai.textContent).toContain("Paid by the token: at least $0.25 at list prices, an estimate.");
    expect(within(openai).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "gpt-5.6-sol51K tokens$0.251 run",
      "Codex's default model51K tokensprice not known1 run",
    ]);
    expect(card.textContent).not.toMatch(/\$3\.75|budget|limit/i);
  });

  it("says since when while recording is younger than 30 days", () => {
    render(<UsedCard used={windowOf([[0, [claude("claude-opus-5-5", 1)]]])} />);
    expect(screen.getByRole("heading", { name: /^Used since \d{1,2} Dec$/ })).toBeTruthy();
  });

  it("says plainly when nothing is recorded, or it could not be read", () => {
    render(<UsedCard used={usageWindow(null, NOW)} />);
    expect(screen.getByText("No run has recorded what it used yet. Each run's use shows here once it ends.")).toBeTruthy();
    cleanup();
    render(<UsedCard used={null} />);
    expect(screen.getByText(/could not be read/)).toBeTruthy();
  });
});
