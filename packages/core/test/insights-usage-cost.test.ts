import { describe, expect, it } from "vitest";
import { insightsOf, rowRunOf, runEnded, runStarted, withRowRun, withRunUseCosts, type InsightsRow, type RollupRun, type RowRun } from "../src/index";

// Insights' cost taken from the Usage page's by-run rows. Every figure here is made up.
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const DAY = 86_400_000;
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const ended = (id: string, endAt: number, billing: "subscription" | "tokens" = "subscription", costUsd?: number): RowRun => {
  const start = runStarted(id, endAt - 3_600_000, billing, { ticket: "ENG-1", title: "Cache the feed", kind: "code", repos: ["example-org/backend"], model: "opus", effort: "max", sentBy: "dev-one", sentAt: endAt - 3_600_000 });
  const used = costUsd === undefined ? [] : [{ company: "anthropic" as const, step: "work" as const, model: "opus", effort: "max", costUsd, tokens: NO_TOKENS, turns: 1, ms: 1 }];
  return rowRunOf(runEnded(start, id, endAt, { used })!);
};
const notEnded = (id: string, startAt: number): RowRun =>
  rowRunOf(runStarted(id, startAt, "subscription", { ticket: "ENG-1", title: "Cache the feed", kind: "code", repos: ["example-org/backend"], model: "opus", effort: "max", sentBy: "dev-one", sentAt: startAt }));
const use = (runId: string, at: number, costUsd: number | null, company: "anthropic" | "openai" = "anthropic", costMissing = 0): RollupRun => ({
  company,
  runId,
  ticket: "ENG-1",
  title: null,
  at,
  costUsd,
  costMissing,
  tokens: NO_TOKENS,
  calls: 1,
});
const rowOf = (runs: RowRun[]): InsightsRow => ({ key: "ENG-1", title: "Cache the feed", runs, merges: [], dropped: null, at: NOW });
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe("a run's Claude Code cost from the Usage page's by-run rows", () => {
  it("fills a past run with no cost, replaces a note that said less, and leaves a run with no row alone", () => {
    const none = ended("aaaaaaaaaaa1", NOW - 2 * DAY);
    const less = { ...ended("aaaaaaaaaaa2", NOW - 2 * DAY), cost: { subscription: 0.5, tokens: null, missing: 0 } };
    const own = ended("aaaaaaaaaaa3", NOW - 2 * DAY, "subscription", 2);
    expect(none.cost).toBeNull();
    const [row] = withRunUseCosts([rowOf([none, less, own])], [use("aaaaaaaaaaa1", NOW - 2 * DAY, 3.123456789), use("aaaaaaaaaaa2", NOW - 2 * DAY, 4, "anthropic", 1)]);
    expect(row!.runs[0]!.cost).toEqual({ subscription: 3.1235, tokens: null, missing: 0 });
    expect(row!.runs[0]!.costDay).toBe(none.costDay);
    expect(row!.runs[1]!.cost).toEqual({ subscription: 4, tokens: null, missing: 1 });
    expect(row!.runs[2]).toBe(own);
  });

  it("gives a run with no end the row's day, so the period counts it", () => {
    const open = notEnded("aaaaaaaaaaa4", NOW - 3 * DAY);
    expect(open.cost).toBeNull();
    const rows = withRunUseCosts([rowOf([open])], [use("aaaaaaaaaaa4", NOW - 2 * DAY, 7)]);
    expect(rows[0]!.runs[0]!.costDay).toBe(dayOf(NOW - 2 * DAY));
    const answer = insightsOf({ rows, days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW });
    expect(answer.headline.cost).toEqual({ subscription: 7, tokens: null, missing: 0 });
  });

  it("counts only Claude Code's rows, keeps the run's way of paying, and ignores a row that says nothing", () => {
    const byToken = ended("aaaaaaaaaaa5", NOW - DAY, "tokens", 1);
    const other = ended("aaaaaaaaaaa6", NOW - DAY, "subscription", 2);
    const [row] = withRunUseCosts([rowOf([byToken, other])], [use("aaaaaaaaaaa5", NOW - DAY, 6), use("aaaaaaaaaaa6", NOW - DAY, 9, "openai"), use("aaaaaaaaaaa6", NOW - DAY, null)]);
    expect(row!.runs[0]!.cost).toEqual({ subscription: null, tokens: 6, missing: 0 });
    expect(row!.runs[1]).toBe(other);
  });

  it("makes the period's total equal the sum of Usage's Claude Code rows when every run has one", () => {
    let doc = null;
    const uses: RollupRun[] = [];
    for (let i = 1; i <= 4; i++) {
      const id = `bbbbbbbbbbb${i}`;
      const run = i === 4 ? notEnded(id, NOW - i * DAY) : { ...ended(id, NOW - i * DAY), cost: i === 2 ? { subscription: 0.1, tokens: null, missing: 0 } : null };
      doc = withRowRun(doc, `ENG-${i}`, `Ticket ${i}`, run, NOW);
      uses.push(use(id, NOW - i * DAY + 60_000, i * 1.5), use(id, NOW - i * DAY + 60_000, 100, "openai"));
    }
    const rows = withRunUseCosts(doc!.rows, uses);
    const answer = insightsOf({ rows, days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW });
    const usage = uses.filter((one) => one.company === "anthropic").reduce((sum, one) => sum + one.costUsd!, 0);
    expect(answer.headline.cost).toEqual({ subscription: usage, tokens: null, missing: 0 });
  });

  it("changes nothing with no by-run rows, and writes nothing", () => {
    const rows = [rowOf([ended("aaaaaaaaaaa7", NOW - DAY), notEnded("aaaaaaaaaaa8", NOW - DAY)])];
    const before = JSON.stringify(rows);
    expect(withRunUseCosts(rows, undefined)).toEqual(rows);
    expect(withRunUseCosts(rows, [])).toEqual(rows);
    withRunUseCosts(rows, [use("aaaaaaaaaaa7", NOW - DAY, 5)]);
    expect(JSON.stringify(rows)).toBe(before);
  });
});
