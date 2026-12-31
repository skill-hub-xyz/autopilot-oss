import { describe, expect, it } from "vitest";
import { addToRollup, readUsagePage, runLost, runOpened, usagePage, type LimitReading, type SessionUsage, type UsageRollup } from "../src/index";

/** The Usage page from the daily sums (usage-page.ts). Every figure is made up. */

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RESET = NOW + 3 * DAY;

const claude = (step: SessionUsage["step"], costUsd: number, limits?: LimitReading[]): SessionUsage => ({
  company: "anthropic",
  step,
  model: "claude-opus-5-5",
  effort: "max",
  costUsd,
  tokens: { input: 10, output: 100, cacheRead: 1000, cacheWrite: 50 },
  turns: 3,
  ms: 60_000,
  ...(limits ? { limits } : {}),
});
const codex: SessionUsage = {
  company: "openai",
  step: "code_review",
  model: "gpt-5.6-sol",
  effort: "high",
  costUsd: 0.25,
  tokens: { input: 5, output: 50, cacheRead: 0, cacheWrite: 0 },
  turns: 1,
  ms: 30_000,
};
const reading = (at: number, share: number): LimitReading => ({
  at,
  status: "allowed",
  limiting: "seven_day",
  windows: [{ name: "seven_day", share, resetsAt: RESET, status: "allowed" }],
});

/** Two days of runs: one gap outside, spans Autopilot's, a lost run and one still going. */
function twoDays(): UsageRollup {
  let doc: UsageRollup | null = null;
  const run = (id: string, ticket: string, repo: string, from: number, to: number, shares: [number, number], cost: number, extra: SessionUsage[] = []) => {
    // Run 1's start names its ticket; run 2's is from before titles were kept.
    doc = runOpened(doc, id, from, id === "run-1" ? { key: ticket, title: "Lazy-load the charts on the dashboard", repo } : undefined)!;
    const readings = [reading(from + 60_000, shares[0]), reading(to - 60_000, shares[1])];
    doc = addToRollup(doc, id, to, [claude("work", cost, readings), ...extra], {
      ticket,
      repo,
      waits: id === "run-2" ? [{ step: "work", from: to - 2 * HOUR, to: to - HOUR, window: "five_hour" }] : [],
      readings,
    })!;
  };
  run("run-1", "ENG-1", "example-org/web", NOW - DAY - 5 * HOUR, NOW - DAY - 3 * HOUR, [0.1, 0.2], 3, [codex]);
  run("run-2", "ENG-2", "example-org/backend", NOW - 4 * HOUR, NOW - 2 * HOUR, [0.25, 0.3], 1, [claude("plan", 1)]);
  doc = runOpened(doc, "run-lost", NOW - 90 * 60_000)!;
  doc = runLost(doc, "run-lost", NOW - 80 * 60_000)!;
  doc = runOpened(doc, "run-going", NOW - 30 * 60_000)!;
  return doc;
}

describe("the Usage page from the daily sums", () => {
  it("adds up by company and model, never adding the two companies' costs", () => {
    const page = usagePage(twoDays(), NOW, 7);
    expect(page.companies.map((one) => [one.company, one.costUsd, one.runs])).toEqual([
      ["anthropic", 5, 2],
      ["openai", 0.25, 1],
    ]);
    expect(page.companies[0]!.tokens).toEqual({ input: 30, output: 300, cacheRead: 3000, cacheWrite: 150 });
    expect(page.worth).toEqual({ costUsd: 5, costMissing: 0, tickets: 2, ticketCostUsd: 5, allCut: true });
    expect(page.codex).toMatchObject({ runs: 1, costUsd: 0.25 });
  });

  it("cuts Autopilot's use by repository, model and effort, and step, as shares of its cost", () => {
    const page = usagePage(twoDays(), NOW, 7);
    expect(page.repos).toEqual([
      { key: "example-org/web", costUsd: 3, share: 0.6 },
      { key: "example-org/backend", costUsd: 2, share: 0.4 },
    ]);
    expect(page.efforts).toEqual([{ key: "claude-opus-5-5 max", costUsd: 5, share: 1 }]);
    expect(page.steps.map((one) => [one.key, one.share])).toEqual([
      ["work", 0.8],
      ["plan", 0.2],
    ]);
  });

  it("splits the weekly window by day, says how many runs are going and how many were lost", () => {
    const page = usagePage(twoDays(), NOW, 7);
    // The first window ever starts unclear (0.1); then 0.1 Autopilot's, 0.05 outside, 0.05 Autopilot's.
    expect(page.limit).toEqual({ autopilot: 0.15, outside: 0.05, unclear: 0.1 });
    expect(page.limitDays.map((one) => one.day)).toEqual([new Date(NOW - DAY).toISOString().slice(0, 10), new Date(NOW).toISOString().slice(0, 10)]);
    expect(page.going).toBe(1);
    expect(page.lost).toBe(1);
  });

  it("estimates a ticket's share of a week's limit: the day's Autopilot part, shared out by cost", () => {
    const page = usagePage(twoDays(), NOW, 7);
    // Day one: ENG-1 alone, 0.1. Day two: ENG-2 alone, 0.05 (its plan and work both its own).
    expect(page.tickets).toEqual([
      { key: "ENG-1", title: "Lazy-load the charts on the dashboard", repo: "example-org/web", costUsd: 3, weekShare: 0.1 },
      // No title kept: the key alone; its repository from its hand-in.
      { key: "ENG-2", title: null, repo: "example-org/backend", costUsd: 2, weekShare: 0.05 },
    ]);
  });

  it("agrees with the plan's latest reading when it is of the same window, newer and higher", () => {
    const doc = twoDays();
    const last = NOW - 2 * HOUR - 60_000;
    const at = NOW - 20 * 60_000;
    const ahead = (share: number, when = at, resetsAt = RESET): LimitReading => ({ at: when, status: "allowed", limiting: null, windows: [{ name: "seven_day", share, resetsAt, status: "allowed" }] });
    // Newer and higher, its reset within the hour: the rise is one stretch not told apart, and the pace is the reading's.
    const week = usagePage(doc, NOW, 7, ahead(0.34, at, RESET + 20 * 60_000)).week!;
    expect(week.pieces.at(-1)).toEqual({ lo: 0.3, hi: 0.34, kind: "unclear", at });
    expect(week.latest).toEqual({ at, share: 0.34 });
    expect(week.atReset).toBeCloseTo((0.34 / (at - (RESET - 7 * DAY))) * 7 * DAY, 5);
    // Lower, older, or another window: the ledger alone.
    const alone = usagePage(doc, NOW, 7).week!;
    expect(alone.latest).toEqual({ at: last, share: 0.3 });
    for (const other of [ahead(0.29), ahead(0.4, last - HOUR), ahead(0.4, at, RESET + 2 * HOUR), { ...ahead(0.4), windows: [{ name: "five_hour", share: 0.9, resetsAt: RESET, status: "allowed" }] }]) {
      expect(usagePage(doc, NOW, 7, other).week).toEqual(alone);
    }
  });

  it("draws this week from the ledger, and where it heads at the pace so far", () => {
    const week = usagePage(twoDays(), NOW, 7).week!;
    expect(week.resetsAt).toBe(RESET);
    expect(week.startsAt).toBe(RESET - 7 * DAY);
    expect(week.latest).toEqual({ at: NOW - 2 * HOUR - 60_000, share: 0.3 });
    expect(week.pieces.map((one) => one.kind)).toEqual(["unclear", "autopilot", "outside", "autopilot"]);
    // 0.3 in four days less two hours: about 0.53 at the reset, so never used up.
    expect(week.reachesAt).toBeNull();
    expect(week.atReset).toBeCloseTo((0.3 / (NOW - 2 * HOUR - 60_000 - (RESET - 7 * DAY))) * 7 * DAY, 5);
  });

  it("sums the waits by day, by window and by hour in UTC", () => {
    const { waits } = usagePage(twoDays(), NOW, 7);
    expect(waits.ms).toBe(HOUR);
    expect(waits.byWindow).toEqual([{ window: "five_hour", ms: HOUR }]);
    expect(waits.byHourUtc[11]).toBe(HOUR);
    expect(waits.tickets).toEqual([{ key: "ENG-2", title: null, ms: HOUR }]);
    // Each day keeps its own hours, so the screen can put each in that day's own clock.
    expect(waits.byDay).toHaveLength(1);
    expect(waits.byDay[0]!.byHour).toHaveLength(24);
    expect(waits.byDay[0]!.byHour![11]).toBe(HOUR);
  });

  it("lists the five tickets that waited longest in the period, with their titles", () => {
    let doc: UsageRollup | null = null;
    for (let i = 1; i <= 7; i++) {
      const id = `wait-${i}`;
      const from = NOW - 30 * HOUR + i * 3 * HOUR;
      doc = runOpened(doc, id, from, { key: `ENG-${i}`, title: `Ticket number ${i}`, repo: "example-org/mobile" })!;
      doc = addToRollup(doc, id, from + 2 * HOUR, [claude("work", 1)], { ticket: `ENG-${i}`, repo: "example-org/mobile", waits: [{ step: "work", from, to: from + i * 10 * 60_000, window: "five_hour" }] })!;
    }
    const { waits } = usagePage(doc, NOW, 7);
    expect(waits.tickets.map((one) => [one.key, one.title, one.ms / 60_000])).toEqual([
      ["ENG-7", "Ticket number 7", 70],
      ["ENG-6", "Ticket number 6", 60],
      ["ENG-5", "Ticket number 5", 50],
      ["ENG-4", "Ticket number 4", 40],
      ["ENG-3", "Ticket number 3", 30],
    ]);
    expect(usagePage(twoDays(), NOW + 6 * DAY, 7).waits.tickets).toEqual([{ key: "ENG-2", title: null, ms: HOUR }]);
  });

  it("keeps to the period, says since when, and reads back what it sends", () => {
    const doc = twoDays();
    const page = usagePage(doc, NOW + 6 * DAY, 7);
    // Only the second day is in the last 7 days: one run, no Codex.
    expect(page.companies.map((one) => [one.company, one.runs])).toEqual([["anthropic", 1]]);
    expect(page.limitDays).toHaveLength(1);
    expect(page.since).toBe(doc.since);
    expect(page.recordedDays).toBe(7);
    expect(readUsagePage(JSON.parse(JSON.stringify(page)))).toEqual(page);
    expect(readUsagePage({ ...page, days: 12 })).toBeNull();
    const empty = usagePage(null, NOW, 30);
    expect(empty).toMatchObject({ since: null, recordedDays: 0, companies: [], tickets: [], week: null, going: 0 });
  });

  describe("what the work was worth, per ticket", () => {
    /** A first day of Claude Code before tickets were counted, then a day of two tickets' runs and a task of no ticket. */
    const cutLater = (cutFirstDay: boolean): UsageRollup => {
      let doc = addToRollup(null, "run-old", NOW - DAY, [claude("work", 10)], { ticket: null, repo: null })!;
      if (!cutFirstDay) doc = { ...doc, days: doc.days.map(({ cuts: _cuts, ...day }) => day) };
      doc = addToRollup(doc, "run-a", NOW - 3 * HOUR, [claude("work", 3)], { ticket: "ENG-1", repo: "example-org/web" })!;
      doc = addToRollup(doc, "run-b", NOW - 2 * HOUR, [claude("work", 1), claude("plan", 1)], { ticket: "ENG-2", repo: "example-org/backend" })!;
      doc = addToRollup(doc, "run-c", NOW - HOUR, [claude("explain_task", 4)], { ticket: null, repo: null })!;
      return doc;
    };

    it("ties per ticket to the tickets' own cost, and says when a day of the period has no cuts", () => {
      const page = usagePage(cutLater(false), NOW, 7);
      expect(page.worth).toEqual({ costUsd: 19, costMissing: 0, tickets: 2, ticketCostUsd: 5, allCut: false });
    });

    it("says every day is cut when the cuts cover the whole period", () => {
      const page = usagePage(cutLater(true), NOW, 7);
      expect(page.worth).toEqual({ costUsd: 19, costMissing: 0, tickets: 2, ticketCostUsd: 5, allCut: true });
    });

    it("has no ticket cost when no ticket is counted", () => {
      const doc = addToRollup(null, "run-old", NOW - HOUR, [claude("work", 10)], { ticket: null, repo: null })!;
      expect(usagePage(doc, NOW, 7).worth).toMatchObject({ tickets: 0, ticketCostUsd: null, allCut: true });
    });

    it("still reads a page from before per ticket had its own cost: not known, and not every day cut", () => {
      const page = usagePage(twoDays(), NOW, 7);
      const { ticketCostUsd: _cost, allCut: _all, ...older } = page.worth;
      const read = readUsagePage(JSON.parse(JSON.stringify({ ...page, worth: older })));
      expect(read?.worth).toEqual({ costUsd: 5, costMissing: 0, tickets: 2, ticketCostUsd: null, allCut: false });
    });
  });
});
