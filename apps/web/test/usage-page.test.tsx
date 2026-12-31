// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRESH_READING_MS, readUsagePage, readUsageView, usagePage, wantsFreshRead, type UsagePage, type UsageView } from "@autopilot/core/screens";
import {
  PACE_READING_MS,
  RUNS_SHOWN,
  UsageBody,
  apartWords,
  asOfWords,
  costTerms,
  costText,
  effortWords,
  knownWords,
  monthWords,
  noWeeklyWords,
  noneSinceWords,
  paceKnown,
  pastRunWords,
  renewedWeekWords,
  renewedWords,
  weekSentence,
  signInWords,
  splitSentence,
  stepWords,
  useFreshRead,
  weekParts,
  RUN_ESTIMATE_WORDS,
  billingAsOf,
  othersWords,
} from "../src/screens/usage/UsagePage";
import { localHours, localWaitHours, pctTogether } from "../src/screens/usage/format";
import { dayTicks, dayTop } from "../src/screens/usage/usage-charts";
import { sampleRollup, sampleUsageFor, sampleUsagePage } from "../src/sample/usage";

/**
 * The Usage page (UsagePage.tsx), on the sample's made-up runs put through the real roll-up: each
 * agent as it signs in, the plan now like /usage, use by run, day and month, what is not told
 * apart and why, from when each thing is known, and nobody named. No card waits on a future run.
 * Every figure is made up.
 */

afterEach(cleanup);

const NOW = Date.UTC(2026, 11, 14, 18, 0, 0);
const sample = (scenario: string | null = null, days: 7 | 30 | 70 = 30) => sampleUsagePage(scenario, days, NOW);
const MIN = 60_000;
const close = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1e-6);

describe("the sample adds up", () => {
  it("as the real roll-up adds it: the cuts are the whole, the costs are the companies'", () => {
    const page = sample().page!;
    expect(readUsagePage(JSON.parse(JSON.stringify(page)))).not.toBeNull();
    // Each agent's use goes through the contract's reader unchanged.
    expect(readUsageView(JSON.parse(JSON.stringify(sample())))!.page!.agents).toEqual(page.agents);
    const claude = page.companies.find((one) => one.company === "anthropic")!;
    close(claude.costUsd!, page.worth.costUsd!);
    for (const cut of [page.repos, page.efforts, page.steps]) close(cut.reduce((sum, one) => sum + one.share, 0), 1);
    const days = page.limitDays.reduce((sum, one) => sum + one.autopilot + one.outside + one.unclear, 0);
    close(days, page.limit.autopilot + page.limit.outside + page.limit.unclear);
    expect(page.going).toBeGreaterThan(0);
    // Only invented tickets and repositories.
    expect(page.tickets.every((one) => /^ENG-\d+$/.test(one.key))).toBe(true);
    expect(page.repos.every((one) => one.key.startsWith("example-org/"))).toBe(true);
  });

  it("with the meter and this week's dot saying the same share, as of the same time", () => {
    const { page, limit } = sample();
    const weekly = limit.reading!.windows.find((one) => one.name === "seven_day")!;
    expect(page!.week!.latest).toEqual({ at: limit.reading!.at, share: weekly.share });
    expect(weekly.resetsAt).toBe(page!.week!.resetsAt);
    // A recent reading, while runs go: newer and higher than the ledger's last stretch, which the page adds as not told apart.
    expect(limit.reading!.at).toBe(NOW - 2 * MIN);
    const ledger = sampleRollup(NOW).doc!.weekly!.sort((a, b) => b.resetsAt - a.resetsAt)[0]!.pieces.at(-1)!;
    expect(ledger.at).toBeLessThan(limit.reading!.at);
    expect(page!.week!.pieces.at(-1)).toEqual({ lo: ledger.hi, hi: weekly.share, kind: "unclear", at: limit.reading!.at });
  });

  it("with a title of its own for every ticket it can name, of the ticket's repository", () => {
    const doc = sampleRollup(NOW).doc!;
    const titles = doc.tickets!.map((one) => one.title);
    expect(titles.every((one) => one !== null)).toBe(true);
    expect(new Set(titles).size).toBe(titles.length);
    const kind = (title: string) =>
      /endpoint|API|export|webhook|billing job|audit log|user import/.test(title) ? "backend" : /inbox|screen|login form|photo picker|onboarding/.test(title) ? "mobile" : "web";
    for (const one of doc.tickets!) expect([one.key, kind(one.title!)]).toEqual([one.key, one.repo!.split("/")[1]]);
  });

  it("naming each ticket by its title and repository, and the tickets that waited", () => {
    const page = sample("windows").page!;
    expect(page.tickets.every((one) => one.title !== null && one.repo?.startsWith("example-org/"))).toBe(true);
    expect(page.waits.tickets.length).toBeGreaterThan(0);
    expect(page.waits.tickets.every((one) => /^ENG-\d+$/.test(one.key) && one.title !== null)).toBe(true);
  });
});

const show = (view: UsageView) => render(<UsageBody view={{ ...view, page: view.page! }} now={NOW} />);
const section = (name: "Claude Code" | "Codex") => within(screen.getByRole("region", { name }));
const text = () => document.body.textContent ?? "";

describe("the Usage page, each agent as it signs in", () => {
  it("has Claude Code, then Codex, each starting with who it is and how it signs in", () => {
    show(sample());
    expect(screen.getAllByRole("heading", { level: 2 }).map((one) => one.textContent)).toEqual(["Claude Code · Anthropic", "Codex · OpenAI"]);
    expect(section("Claude Code").getAllByRole("heading", { level: 3 }).map((one) => one.textContent)).toEqual(["The plan now", "What used it", "Use", "Waiting on the limit"]);
    expect(section("Codex").getAllByRole("heading", { level: 3 }).map((one) => one.textContent)).toEqual(["Cost"]);
    expect(section("Claude Code").getByText(/^On a subscription \(a Claude plan\) · seen in a run today at \d+(:\d\d)? (AM|PM)$/)).toBeTruthy();
    expect(section("Codex").getByText(/^On an API key · seen in a run today at \d+(:\d\d)? (AM|PM)$/)).toBeTruthy();
  });

  it("says a sign-in saved in Settings, and one not known, plainly", () => {
    expect(signInWords({ company: "anthropic", kind: "subscription", how: "saved", at: NOW - 3_600_000 }, NOW)).toBe("On a subscription (a Claude plan) · as saved in Settings");
    expect(signInWords({ company: "openai", kind: "subscription", how: "seen", at: NOW - 60_000 }, NOW)).toMatch(/^On a subscription \(a ChatGPT plan\) · seen in a run today at /);
    expect(signInWords({ company: "openai", kind: null, how: null, at: null }, NOW)).toBe("How it signs in is not known: no run has shown it, and none is saved in Settings.");
  });

  it("words each agent's dollars as it signs in: never a charge on a plan, an estimate on a key", () => {
    expect(costTerms("anthropic", "subscription")).toMatchObject({ title: "Use", end: "At API prices · not charged" });
    expect(costTerms("anthropic", "api_key")).toMatchObject({ title: "Cost", end: "At list prices, Claude Code's own estimate" });
    expect(costTerms("openai", "api_key")).toMatchObject({ title: "Cost", end: "An estimate at list prices" });
    // Codex on a ChatGPT plan reads as a plan does: the page reads how it is paid from the sign-in, never from a constant.
    const view = sample();
    show({ ...view, signIn: view.signIn.map((one) => (one.company === "openai" ? { ...one, kind: "subscription" } : one)) });
    expect(section("Codex").getByText("At API prices · not charged")).toBeTruthy();
    expect(section("Codex").getByText(/^On a subscription \(a ChatGPT plan\)/)).toBeTruthy();
  });

  it("says no 'yet' and waits on no future run, in every case", () => {
    for (const scenario of [null, "windows", "reading", "failed", "reset", "renewed", "past", "codexnone", "apikey", "firstday", "empty", "charged", "chargefailed", "choose"]) {
      show(sample(scenario));
      expect([scenario, text()]).not.toEqual([scenario, expect.stringMatching(/\byet\b|next run|once (a|the) run|was not used/i)]);
      expect(text()).not.toMatch(/budget|alert|warning|over the limit/i);
      cleanup();
    }
  });
});

describe("the plan now, like /usage", () => {
  const meters = () => screen.getAllByRole("meter").map((one) => one.getAttribute("aria-label"));

  it("shows the one window production's kind of plan reports, read two minutes ago", () => {
    show(sample());
    expect(meters()).toEqual(["Weekly limit"]);
    expect(screen.getByText(/^\d+% used$/)).toBeTruthy();
    expect(screen.getByText(/^Resets \w+ \d+(:\d\d)? (AM|PM)$/)).toBeTruthy();
    expect(screen.getByText("Read 2 min ago.")).toBeTruthy();
    expect(screen.queryByText("Reading the plan now…")).toBeNull();
  });

  it("shows every window a reading has, in its order, and none it lacks", () => {
    show(sample("windows"));
    expect(meters()).toEqual(["Five-hour limit", "Weekly limit", "Weekly, Opus limit"]);
  });

  it("says a fresh read is under way beside the reading it will replace, and where that reading came from", () => {
    show(sample("reading"));
    expect(screen.getByText("Reading the plan now…")).toBeTruthy();
    expect(screen.getByText(/^As of \d+(:\d\d)? (AM|PM), during ENG-\d+'s run\.$/)).toBeTruthy();
    expect(meters()).toEqual(["Weekly limit"]);
  });

  it("keeps the last reading when a fresh read failed, and says why in the answer's words", () => {
    show(sample("failed"));
    expect(screen.getByText("A fresh read of the plan failed. The plan did not answer within two minutes.")).toBeTruthy();
    expect(meters()).toEqual(["Weekly limit"]);
    expect(screen.queryByText("Reading the plan now…")).toBeNull();
  });

  it("says a window that reset since the reading, never its old share", () => {
    show(sample("reset"));
    expect(screen.getByText("Reset")).toBeTruthy();
    expect(screen.getByText(/^As of yesterday at .+, during ENG-\d+'s run; the weekly window reset today at .+ and has not been read since\.$/)).toBeTruthy();
    expect(screen.getByText("The weekly window has not been read since it reset.")).toBeTruthy();
  });

  it("names where a reading came from: the read, a run, a task, the past filled in", () => {
    const { limit } = sample("reading");
    const from = (kind: "run" | "read" | "fill", ticket: string | null) => asOfWords({ ...limit, from: { kind, ticket } }, NOW);
    expect(from("read", null)).toBe("Read 3 h ago.");
    expect(from("run", null)).toMatch(/, during a task\.$/);
    expect(from("fill", null)).toMatch(/, from a past run's record\.$/);
    expect(asOfWords({ ...limit, from: null }, NOW)).toMatch(/^As of \d+(:\d\d)? (AM|PM)\.$/);
  });

  it("shows no plan when Claude Code is on an API key: its cost at list prices instead", () => {
    show(sample("apikey"));
    const claude = section("Claude Code");
    expect(claude.getByText(/^On an API key · seen in a run/)).toBeTruthy();
    expect(claude.getAllByRole("heading", { level: 3 }).map((one) => one.textContent)).toEqual(["Cost"]);
    expect(claude.getByText("At list prices, Claude Code's own estimate")).toBeTruthy();
    expect(screen.queryByRole("meter")).toBeNull();
    expect(text()).not.toMatch(/subscription|not charged|The plan now/);
  });

  it("on the first day: each sign-in as saved, the plan being read, and no use", () => {
    show(sample("empty"));
    expect(screen.getAllByText(/· as saved in Settings$/)).toHaveLength(2);
    expect(screen.getByText("Reading the plan now…")).toBeTruthy();
    expect(screen.getByText("No Claude Code runs in this period.")).toBeTruthy();
    expect(screen.getByText("No Codex calls in this period.")).toBeTruthy();
    expect(screen.getByText("No reading of the plan's weekly window in this period.")).toBeTruthy();
    expect(screen.getByText("No run waited on the limit in this period.")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("says from when the weekly window is known when none was read in the period", () => {
    expect(noWeeklyWords({ ...sample().page!, cutsSince: "2026-12-12T08:00:00.000Z" })).toBe("The plan's weekly window is recorded from 12 Dec, and none was read in this period.");
  });
});

describe("use by run, day and month", () => {
  it("leads with the period's total, tokens and runs, then each model, then the runs, newest first", () => {
    const view = sample();
    show(view);
    const claude = section("Claude Code");
    const use = view.page!.agents[0]!;
    expect(claude.getByText("At API prices · not charged")).toBeTruthy();
    expect(claude.getByRole("radio", { name: "By run" }).getAttribute("aria-checked")).toBe("true");
    const rows = claude.getAllByRole("row").filter((row) => row.closest(".use-table--runs"));
    expect(rows).toHaveLength(RUNS_SHOWN + 1);
    expect(rows[1]!.textContent).toContain(use.byRun[0]!.ticket ?? "A task with no ticket");
    fireEvent.click(claude.getByRole("button", { name: `Show all ${use.byRun.length}` }));
    expect(claude.getAllByRole("row").filter((row) => row.closest(".use-table--runs"))).toHaveLength(use.byRun.length + 1);
  });

  it("switches to days, newest first, and to calendar months over the kept days", () => {
    const view = sample();
    show(view);
    const codex = section("Codex");
    fireEvent.click(codex.getByRole("radio", { name: "By day" }));
    const days = view.page!.agents[1]!.byDay;
    expect(codex.getAllByRole("row")[1 + view.page!.companies.find((one) => one.company === "openai")!.models.length + 1]!.textContent).toContain(dayLabel(days.at(-1)!.day));
    fireEvent.click(codex.getByRole("radio", { name: "By month" }));
    expect(codex.getByText("Calendar months over the last 10 weeks, whatever the period.")).toBeTruthy();
    const months = sample().page!.agents[0]!.byMonth;
    expect(months.length).toBeGreaterThanOrEqual(2);
  });

  it("names a month, and the days of it a part month covers", () => {
    const month = (m: string, firstDay: string, lastDay: string) => monthWords({ month: m, firstDay, lastDay, runs: 1, costUsd: 1, costMissing: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, calls: 1 });
    expect(month("2026-11", "2026-11-01", "2026-11-30")).toEqual({ name: "November 2026", part: null });
    expect(month("2026-12", "2026-12-01", "2026-12-14")).toEqual({ name: "December 2026", part: "1 Dec to 14 Dec" });
    expect(month("2026-10", "2026-10-31", "2026-10-31")).toEqual({ name: "October 2026", part: "31 Oct" });
  });

  it("says 'at least' where costs are missing, and when a model's price is not known", () => {
    expect(costText("openai", { costUsd: 4.2, costMissing: 2 })).toBe("at least $4.20");
    expect(costText("openai", { costUsd: null, costMissing: 3 })).toBe("Price not known for this model");
    expect(costText("anthropic", { costUsd: 212, costMissing: 0 })).toBe("$212");
  });

  it("says Codex's reviews before its use was recorded, once, and never that it was not used", () => {
    const view = sample();
    show(view);
    const { unrecorded } = view.page!.agents[1]!;
    expect(unrecorded!.calls).toBeGreaterThan(0);
    expect(section("Codex").getByText(new RegExp(`^Codex's use is recorded from \\d+ \\w+\\. It reviewed ${unrecorded!.calls} times before that, and those tokens were never kept\\.$`))).toBeTruthy();
    // A period wholly after it says nothing of it.
    expect(knownWords(sample(null, 7).page!.agents[1]!, sample(null, 7).page!, NOW)).toBeNull();
    // No call in the period, but reviews before: the line, and no call said.
    cleanup();
    const none = { ...view.page!.agents[1]!, total: { ...view.page!.agents[1]!.total, runs: 0, calls: 0 }, byDay: [], byRun: [], runsInPeriod: 0 };
    show({ ...view, page: { ...view.page!, agents: [view.page!.agents[0]!, none] } });
    expect(section("Codex").queryByText("No Codex calls in this period.")).toBeNull();
    expect(section("Codex").getByText(/^Codex's use is recorded from \d+ \w+, and none is recorded since\./)).toBeTruthy();
  });

  it("says from when Claude Code's use is known, when the period reaches back before it", () => {
    const page = sample(null, 70).page!;
    expect(knownWords(page.agents[0]!, page, NOW)).toMatch(/^Claude Code's use is known from \d+ \w+\.$/);
    expect(knownWords(sample().page!.agents[0]!, sample().page!, NOW)).toBeNull();
  });
});

const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

describe("the fresh read, asked once as the page opens", () => {
  const view = (age: number | null, extra: Partial<UsageView["limit"]> = {}): UsageView => {
    const base = sample();
    return { ...base, limit: { ...base.limit, reading: age === null ? null : { ...base.limit.reading!, at: NOW - age }, ...extra } };
  };
  const open = (first: UsageView | null, options: { sample?: boolean } = {}) => {
    const post = vi.fn(() => Promise.resolve({ started: true, why: "started" }));
    const hook = renderHook(({ v }) => useFreshRead(v, { sample: options.sample ?? false, post, clock: () => NOW }), { initialProps: { v: first as UsageView | null } });
    return { post, hook };
  };

  it("asks once when the newest reading is older than 15 minutes", () => {
    const { post } = open(view(FRESH_READING_MS + MIN));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("asks nothing when the reading is fresh", () => {
    const { post } = open(view(FRESH_READING_MS - MIN));
    expect(post).not.toHaveBeenCalled();
  });

  it("never asks on the page's polls, whatever they bring", () => {
    const { post, hook } = open(null);
    hook.rerender({ v: view(FRESH_READING_MS + MIN) });
    expect(post).toHaveBeenCalledTimes(1);
    for (const age of [FRESH_READING_MS * 2, FRESH_READING_MS * 3]) hook.rerender({ v: view(age) });
    expect(post).toHaveBeenCalledTimes(1);
    // A fresh answer first: nothing then, and nothing later either.
    const fresh = open(view(MIN));
    fresh.hook.rerender({ v: view(FRESH_READING_MS * 4) });
    expect(fresh.post).not.toHaveBeenCalled();
  });

  it("asks nothing on sample data", () => {
    const { post } = open(view(FRESH_READING_MS * 10), { sample: true });
    expect(post).not.toHaveBeenCalled();
  });

  it("asks nothing while a read is under way, or when Claude Code is on an API key", () => {
    expect(open(view(FRESH_READING_MS * 2, { fresh: { state: "reading", at: NOW - 10_000, failed: null } })).post).not.toHaveBeenCalled();
    expect(open(sample("apikey")).post).not.toHaveBeenCalled();
    expect(open(view(null)).post).toHaveBeenCalledTimes(1);
  });
});

describe("the Usage page's other parts", () => {
  it("says what is Autopilot's, what is not told apart and why, how many runs are going, and the runs lost", () => {
    const page = sample().page!;
    const lines = apartWords(page);
    expect(lines[0]).toBe(
      "What is Autopilot's is what rose between a run's own first and last readings: use outside Autopilot at the same time is inside it and cannot be told apart.",
    );
    expect(lines[1]).toMatch(new RegExp(`settles as the runs still going hand in: ${page.going} runs? (is|are) going now\\.$`));
    expect(apartWords({ ...page, lost: 1, going: 0 })).toEqual([
      lines[0],
      "Not told apart: rises while a run may have been going. No run is going now, so what is left of it stays so.",
      "1 run in this period stopped without handing in what it used: the rises in its time stay not told apart.",
    ]);
    expect(splitSentence(page, NOW)).toMatch(/^In an average week of the period, Autopilot's runs used \d+% of the weekly limit/);
  });

  it("rounds an average week's four parts together so they add up to 100, in the sentence and on the bar", () => {
    expect(pctTogether([0.566, 0.131, 0.024, 0.279])).toEqual(["57%", "13%", "2%", "28%"]);
    expect(pctTogether([0.003, 0.5, 0.2, 0.297])).toEqual(["under 1%", "50%", "20%", "30%"]);
    expect(pctTogether([0, 0, 0, 1])).toEqual(["0%", "0%", "0%", "100%"]);
    for (const days of [7, 30, 70] as const) {
      const page = sample(null, days).page!;
      const { week, texts } = weekParts(page, NOW);
      expect(week).toBe(true);
      expect(texts.reduce((sum, one) => sum + (one === "under 1%" ? 0 : parseInt(one, 10)), 0)).toBeGreaterThanOrEqual(99);
      const said = [...splitSentence(page, NOW).matchAll(/(\d+)%/g)].map((m) => Number(m[1]));
      if (!texts.includes("under 1%")) expect(said.reduce((a, b) => a + b, 0)).toBe(100);
    }
  });

  it("puts the first days on a week's scale: no part called Left", () => {
    const view = sample("firstday");
    const parts = weekParts(view.page!, NOW);
    expect(parts.week).toBe(false);
    expect(parts.values).toHaveLength(3);
    expect(parts.values.reduce((a, b) => a + b, 0)).toBeLessThan(0.2);
    show(view);
    expect(screen.queryByText("Left")).toBeNull();
    expect(screen.getByRole("heading", { name: /So far/ })).toBeTruthy();
  });

  it("tops the day-by-day chart with the first step of a fine ladder that holds the tallest day", () => {
    expect([0.01, 0.04, 0.05, 0.07, 0.12, 0.2, 0.21, 0.27, 0.35, 0.45, 0.55, 0.7, 0.95, 1.3].map(dayTop)).toEqual([
      0.05, 0.05, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.8, 1, 1.4,
    ]);
    expect(dayTicks(0.15)).toEqual([0, 0.05, 0.1, 0.15]);
    expect(dayTicks(0.2)).toEqual([0, 0.1, 0.2]);
    expect(dayTicks(0.05).every((tick) => Number.isInteger(Math.round(tick * 1e6) / 1e4))).toBe(true);
  });

  it("names a ticket by its key and title, as text, with its repository; the key alone when no title was kept", () => {
    const view = sample();
    const page = view.page!;
    const first = page.tickets[0]!;
    const tickets = [{ ...first, title: "<b>Debounce</b> the search box" }, { ...page.tickets[1]!, title: null, repo: null }];
    show({ ...view, page: { ...page, tickets } });
    const link = screen.getAllByRole("link").find((one) => one.textContent === `${first.key} <b>Debounce</b> the search box`)!;
    expect(link.querySelector("b")).toBeNull();
    expect(link.parentElement!.textContent).toContain(`${first.repo!.split("/").pop()} · `);
    expect(screen.getAllByRole("link").some((one) => one.textContent === tickets[1]!.key)).toBe(true);
  });

  it("lists the tickets that waited longest under the two charts, and nothing when none waited", () => {
    const view = sample("windows");
    show(view);
    const heading = screen.getByRole("heading", { name: "Tickets that waited longest" });
    const rows = heading.parentElement!.querySelectorAll("li");
    expect(rows).toHaveLength(Math.min(5, view.page!.waits.tickets.length));
    expect(rows[0]!.textContent).toContain(view.page!.waits.tickets[0]!.key);
    cleanup();
    show({ ...view, page: { ...view.page!, waits: { ...view.page!.waits, tickets: [] } } });
    expect(screen.queryByRole("heading", { name: "Tickets that waited longest" })).toBeNull();
  });

  it("says a ticket's share is an estimate, and names nobody", () => {
    show(sample());
    expect(screen.getByText(/An estimate: each day's part used by Autopilot's runs, shared out between the tickets/)).toBeTruthy();
    expect(text()).not.toMatch(/sample-approver|Sample Approver/);
  });

  it("says a cut with nothing in it plainly", () => {
    const view = sample();
    show({ ...view, page: { ...view.page!, repos: [], efforts: [], steps: [] } });
    expect(screen.getAllByText("None in this period.")).toHaveLength(3);
  });

  it("names the steps of every task kind plainly, and each model with its effort", () => {
    expect(["explain_task", "draft_task", "conflicts_task", "connector_test", "work"].map(stepWords)).toEqual([
      "Explaining a pull request",
      "Drafting a ticket",
      "Fixing a pull request's conflicts",
      "Testing Claude and Codex",
      "The work",
    ]);
    expect(effortWords("claude-opus-5-5 max")).toBe("Opus 5.5 · Max effort");
    expect(effortWords("? ?")).toBe("Claude");
  });

  it("puts the waits in the reader's hours", () => {
    const utc = Array.from({ length: 24 }, (_, h) => (h === 10 ? 5 : 0));
    // UTC-8 (an offset of 480 minutes): 10:00 UTC is 2 AM.
    expect(localHours(utc, 480)[2]).toBe(5);
    // UTC+5:30: taken to the hour it starts in, 3 PM.
    expect(localHours(utc, -330)[15]).toBe(5);
  });

  it("puts each day's waits in that day's own hours across a clock change; an answer from before, by today's", () => {
    // A clock 7 hours behind UTC until 1 Nov 2026 09:00 UTC, 8 after (as on the US west coast).
    const change = Date.UTC(2026, 10, 1, 9);
    const offsetAt = (ms: number) => (ms < change ? 420 : 480);
    const at16 = Array.from({ length: 24 }, (_, h) => (h === 16 ? 5 : 0));
    const byDay = [
      { day: "2026-10-20", ms: 5, byHour: at16 },
      { day: "2026-11-20", ms: 5, byHour: at16 },
    ];
    const now = Date.UTC(2026, 11, 1);
    const hours = localWaitHours({ byHourUtc: at16.map((ms) => 2 * ms), byDay }, now, offsetAt);
    // 16:00 UTC was 9 AM in October and 8 AM in November.
    expect([hours[9], hours[8]]).toEqual([5, 5]);
    expect(hours.reduce((sum, ms) => sum + ms, 0)).toBe(10);
    // An older control function's answer has no hours by day: all by today's clock, as before.
    const old = localWaitHours({ byHourUtc: at16.map((ms) => 2 * ms), byDay: byDay.map(({ day, ms }) => ({ day, ms })) }, now, offsetAt);
    expect(old[8]).toBe(10);
  });

  it("draws an empty period with its reason, not an empty chart", () => {
    const view = sample();
    show({ ...view, page: usagePage(null, NOW, 7) });
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText("No Claude Code runs in this period.")).toBeTruthy();
  });
});

describe("what the real records brought", () => {
  it("keeps each sample's windows and waits one story: five-hour waits only on a plan that reports five hours", () => {
    for (const scenario of [null, "windows", "reading", "failed", "reset", "renewed", "past", "codexnone", "firstday"]) {
      const view = sample(scenario);
      const windows = new Set(view.limit.reading?.windows.map((one) => one.name) ?? []);
      for (const one of view.page!.waits.byWindow) expect([scenario, windows.has(one.window)]).toEqual([scenario, true]);
    }
    expect(sample().page!.waits.ms).toBe(0);
    expect(sample("windows").page!.waits.byWindow.map((one) => one.window)).toEqual(["five_hour"]);
  });

  it("says the pace only from a reading of the last hour; older, the share and when it was read, with no pace line", () => {
    const week = sample().page!.week!;
    const latest = week.latest!;
    expect(paceKnown(week, latest.at + PACE_READING_MS - MIN)).toBe(true);
    expect(weekSentence(week, latest.at + PACE_READING_MS - MIN)).toMatch(/^At this pace/);
    expect(paceKnown(week, latest.at + PACE_READING_MS + MIN)).toBe(false);
    expect(weekSentence(week, latest.at + PACE_READING_MS + MIN)).toMatch(/^\d+% of the weekly limit was used as of .+\.$/);
    // The three-hour-old reading of a read under way: no pace, in words or on the line.
    show(sample("reading"));
    expect(text()).not.toMatch(/At this pace|used up/);
    expect(screen.queryByText("At this pace")).toBeNull();
    cleanup();
    show(sample());
    expect(screen.getAllByText(/At this pace/).length).toBeGreaterThan(0);
  });

  it("goes through the real ledger with a renewal: said once in What used it, and This week starts at it", () => {
    const view = sample("renewed", 7);
    const { page } = view;
    expect(page!.renewed).toHaveLength(1);
    expect(page!.week!.renewedAt).toBe(page!.renewed[0]);
    expect(renewedWords(page!)).toEqual([expect.stringMatching(/^The plan's allowance was renewed on \d+ \w+, before its weekly reset, so that week used more than one week's limit\.$/)]);
    expect(renewedWords(sample().page!)).toEqual([]);
    show(view);
    expect(screen.getByText(renewedWords(page!)[0]!)).toBeTruthy();
    expect(screen.getByText(renewedWeekWords(page!.week!.renewedAt!, NOW))).toBeTruthy();
    expect(screen.getAllByRole("heading").some((one) => /^This week · from the renewal, /.test(one.textContent ?? ""))).toBe(true);
  });

  it("says more than a week's limit as it is: no part left, nothing squeezed, the limit marked on the bar", () => {
    const view = sample("renewed", 7);
    const parts = weekParts(view.page!, NOW);
    expect(parts.over).toBe(true);
    expect(parts.values).toHaveLength(3);
    const sentence = splitSentence(view.page!, NOW);
    expect(sentence).toMatch(/: \d+% in all, more than one week's limit, as the plan renewed its allowance before the reset\.$/);
    expect(sentence).not.toMatch(/was left/);
    const all = Number(/: (\d+)% in all/.exec(sentence)![1]);
    expect(all).toBeGreaterThan(100);
    show(view);
    expect(screen.queryByText("Left")).toBeNull();
    expect(screen.getAllByText("A week's limit").length).toBeGreaterThan(0);
    expect(document.querySelector(".chart-split__mark")).not.toBeNull();
  });

  it("says the week's total as one number, and more than a week's limit only when that number is", () => {
    const page = sample("renewed", 7).page!;
    expect(weekParts(page, NOW).count).toBe(7);
    // 0.4%, 99.9% and 0.3%: 100.6% in all, said 101%, more than a week's limit.
    const over = { ...page, limit: { autopilot: 0.004, outside: 0.999, unclear: 0.003 } };
    expect(weekParts(over, NOW).over).toBe(true);
    expect(splitSentence(over, NOW)).toMatch(/: 101% in all, more than one week's limit,/);
    // 100.4% in all is said 100%: a week's limit, not more, and nothing left.
    const full = { ...page, limit: { autopilot: 0.004, outside: 0.997, unclear: 0.003 } };
    expect(weekParts(full, NOW).over).toBe(false);
    expect(splitSentence(full, NOW)).not.toMatch(/more than/);
    expect(splitSentence(full, NOW)).toMatch(/\. 0% was left\.$/);
  });

  it("says past runs in By step as a part not told apart, not a kind of work", () => {
    const page = sample("past").page!;
    const past = page.steps.find((one) => one.key === "past_run")!;
    expect(past.share).toBe(Math.max(...page.steps.map((one) => one.share)));
    expect(pastRunWords(page.steps)).toMatch(/^\d+% is from past runs, whose steps were not told apart\.$/);
    expect(pastRunWords([{ ...past, share: 1 }])).toBe("All of it is from past runs, whose steps were not told apart.");
    show(sample("past"));
    const step = screen.getByRole("heading", { name: "By step" }).parentElement!;
    expect(within(step).queryByText(/a past run/i)).toBeNull();
    expect(within(step).getByText(pastRunWords(page.steps)!)).toBeTruthy();
  });

  it("says once that nothing of Codex is recorded since recording began, never that it made no calls", () => {
    const view = sample("codexnone");
    const codex = view.page!.agents[1]!;
    expect(codex.total.calls).toBe(0);
    show(view);
    const card = section("Codex");
    expect(card.getByText(noneSinceWords(codex))).toBeTruthy();
    expect(noneSinceWords(codex)).toMatch(/^Codex's use is recorded from \d+ \w+, and none is recorded since\. It reviewed \d+ times before that, and those tokens were never kept\.$/);
    expect(card.queryByText("No Codex calls in this period.")).toBeNull();
    expect(card.queryByText(/^Codex's use is recorded from \d+ \w+\. /)).toBeNull();
  });
});

describe("what OpenAI charged, from its billing", () => {
  it("without an admin key: the estimate, and one line with the way to Settings to show the charge", () => {
    show(sample());
    const codex = section("Codex");
    expect(codex.getByText("An estimate at list prices")).toBeTruthy();
    const link = codex.getByRole("link", { name: "Add an OpenAI admin key in Settings" });
    expect(link.getAttribute("href")).toBe("/settings?tab=connectors&edit=codex");
    expect(link.parentElement!.textContent).toBe("Add an OpenAI admin key in Settings to show what OpenAI charged, instead of an estimate.");
    expect(codex.queryByText(/Charged by OpenAI/)).toBeNull();
    // Claude Code is never touched by it.
    expect(section("Claude Code").queryByText(/OpenAI/)).toBeNull();
  });

  it("read: charged by OpenAI in the period, the other keys together and never named, no estimate but by run", () => {
    const view = sample("charged");
    const charged = view.charged!;
    expect(charged.state).toBe("read");
    show(view);
    const codex = section("Codex");
    expect(codex.getByText("From OpenAI's billing")).toBeTruthy();
    expect(codex.getByText("Charged by OpenAI")).toBeTruthy();
    expect(codex.getByText("Read 12 min ago.")).toBeTruthy();
    expect(codex.getByText(othersWords(charged.othersUsd))).toBeTruthy();
    expect(othersWords(4.256)).toBe("Other keys on this OpenAI account: $4.26 in the period.");
    expect(codex.queryByText(/estimate/i)).toBeNull();
    // The reviews before Codex's use was recorded go: the billing covers those days.
    expect(codex.queryByText(/It reviewed \d+ times before that/)).toBeNull();
    // By day, newest first: today so far.
    const days = codex.getAllByRole("row").slice(1);
    expect(days.some((row) => /today so far/.test(row.textContent ?? ""))).toBe(true);
    expect(text()).not.toMatch(/key_|laptop|key_other/);
    // By run: the estimate, and why.
    fireEvent.click(codex.getByRole("radio", { name: "By run" }));
    expect(codex.getByRole("columnheader", { name: "Estimate" })).toBeTruthy();
    expect(codex.getByText(RUN_ESTIMATE_WORDS)).toBeTruthy();
    fireEvent.click(codex.getByRole("radio", { name: "By month" }));
    expect(codex.getAllByRole("columnheader", { name: "Charged" }).length).toBeGreaterThan(0);
  });

  it("reaching back before the billing read: from when it is known, and the reviews before recording still said", () => {
    show(sample("charged", 70));
    const codex = section("Codex");
    expect(codex.getByText(/^What OpenAI charged is known from \d+ \w+\.$/)).toBeTruthy();
    expect(codex.getByText(/It reviewed \d+ times before that/)).toBeTruthy();
  });

  it("a failed read keeps the last one and says so in one line", () => {
    const view = sample("chargefailed");
    show(view);
    expect(section("Codex").getByText("OpenAI refused the admin key, so what OpenAI charged could not be read. The figures here are as read 3 h ago.")).toBeTruthy();
    expect(billingAsOf({ ...view.charged!, failed: null, readAt: null }, NOW)).toBeNull();
  });

  it("asks which key is Autopilot's when it cannot tell, and keeps the estimate until then", () => {
    show(sample("choose"));
    const codex = section("Codex");
    expect(codex.getByText("An estimate at list prices")).toBeTruthy();
    expect(codex.getByRole("link", { name: "Choose which OpenAI key is Autopilot's in Settings" })).toBeTruthy();
  });

  it("follows Codex's sign-in: on a ChatGPT plan nothing is charged by the token", () => {
    const view = sample("charged");
    show({ ...view, signIn: view.signIn.map((one) => (one.company === "openai" ? { ...one, kind: "subscription" as const } : one)) });
    expect(section("Codex").queryByText(/Charged by OpenAI|admin key/)).toBeNull();
  });
});

describe("each person's plan (Team, step 4)", () => {
  const forView = (view: string | null, scenario: string | null = null) => sampleUsageFor(scenario, 30, view, NOW);

  it("gives an admin's Everyone one row per plan, the shared token's first, and the team's use added up", () => {
    const view = forView("everyone");
    expect(readUsageView(JSON.parse(JSON.stringify(view)))!.shown).toEqual(view.shown);
    show(view);
    const card = screen.getByRole("heading", { name: "Plans" }).closest("section")!;
    const rows = within(card).getAllByRole("row").slice(1);
    expect(rows.map((one) => within(one).getByRole("rowheader").textContent)).toEqual(["Shared token", "backend-dev", "Sample Dev · sample-dev"]);
    // An API key has no plan windows: its share is not a thing.
    expect(within(rows[1]!).getByText("API key")).toBeTruthy();
    expect(within(rows[2]!).getAllByText(/\d+%/).length).toBe(2);
    // The team's use is each plan's, added up once.
    const claude = view.page!.companies.find((one) => one.company === "anthropic")!;
    expect(claude.runs).toBe(view.shown!.plans!.reduce((sum, row) => sum + row.runs, 0));
  });

  it("shows one person's own plan as they see it, and Codex as their runs' share", () => {
    show(forView("9100006"));
    expect(screen.getByText(/^sample-dev's own Claude plan · On a subscription/)).toBeTruthy();
    expect(screen.getByText("Codex is one key for the team: this is sample-dev's runs' share of it.")).toBeTruthy();
    cleanup();
    const own = sampleUsageFor("member", 30, null, NOW);
    expect(own.shown).toMatchObject({ view: "mine", canSwitch: false, plan: { whose: "person" }, codex: "own" });
    show(own);
    expect(screen.getByText(/^Your own Claude plan · /)).toBeTruthy();
    expect(screen.getByText("Codex is one key for the team: this is your runs' share of it.")).toBeTruthy();
  });

  it("says a person with no token of their own has no plan, and never asks to read one", () => {
    const theirs = forView("9100004");
    expect(wantsFreshRead(theirs, NOW)).toBe(false);
    show(theirs);
    expect(screen.getByText("mobile-dev has no Claude token of their own, and the shared token is not theirs, so there is no plan of theirs to read.")).toBeTruthy();
    cleanup();
    show(sampleUsageFor("no-token", 30, null, NOW));
    expect(screen.getByText(/^You have no Claude token of your own, so there is no plan to read\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add your Claude token" })).toBeTruthy();
  });

  it("keeps a member's page their own, whatever the address asks", () => {
    for (const asked of ["everyone", "9100001"]) {
      const view = sampleUsageFor("member", 30, asked, NOW);
      expect(view.shown).toMatchObject({ view: "mine", person: { login: "sample-dev" } });
      expect(view.shown!.plans).toBeUndefined();
    }
  });
});

describe("each person's use, by the one rule", () => {
  const forView = (view: string | null, scenario: string | null = null) => sampleUsageFor(scenario, 30, view, NOW);

  it("gives an admin's Everyone a row for each person and one for nobody's, adding up to the team's use", () => {
    const view = forView("everyone");
    expect(readUsageView(JSON.parse(JSON.stringify(view)))!.people).toEqual(view.people);
    const people = view.people!.people;
    const claude = view.page!.companies.find((one) => one.company === "anthropic")!;
    expect(people.reduce((sum, one) => sum + one.runs, 0)).toBe(claude.runs);
    const money = people.reduce((sum, one) => sum + (one.claude!.subscription ?? 0) + (one.claude!.tokens ?? 0), 0);
    expect(Math.abs(money - claude.costUsd!)).toBeLessThan(0.01);
    // By login, every person in the team, nobody's last.
    expect(people.map((one) => one.login)).toEqual(["backend-dev", "mobile-dev", "qa-tester", "sample-approver", "sample-dev", "sample-lead", "web-dev", null]);
    // web-dev has no Linear account linked: their runs are the unassigned tickets they sent.
    expect(people.find((one) => one.login === "web-dev")!.runs).toBeGreaterThan(0);
  });

  it("shows the table with each name opening that person's page, and the days stacked by person", () => {
    const pick = vi.fn();
    const view = forView("everyone");
    render(<UsageBody view={{ ...view, page: view.page! }} now={NOW} pick={pick} />);
    const card = screen.getByRole("heading", { name: "Each person" }).closest("section")!;
    const rows = within(card).getAllByRole("row").slice(1);
    expect(rows.at(-1)!.textContent).toContain("Not anyone's · unassigned, nobody sent them, and their creator isn't in the team");
    const link = within(card).getByRole("link", { name: "Sample Dev" });
    expect(link.getAttribute("href")).toBe("/usage?view=9100006");
    fireEvent.click(link);
    expect(pick).toHaveBeenCalledWith("9100006");
    expect(within(card).getByRole("img", { name: "Claude Code tokens by day, by person" })).toBeTruthy();
    expect(within(card).getByRole("img", { name: "Claude Code's cost by day, by person" })).toBeTruthy();
    // Only people with runs take a colour in the key.
    const key = within(within(card).getByRole("list", { name: "Key" })).getAllByRole("listitem").map((one) => one.textContent);
    expect(key).not.toContain("Mobile Dev");
    expect(key.at(-1)).toBe("Not anyone's");
  });

  it("shows one person's runs with their charts, and their week with the pace on a plan of their own", () => {
    const view = forView("9100006");
    expect(view.people!.people.map((one) => one.login)).toEqual(["sample-dev"]);
    render(<UsageBody view={{ ...view, page: view.page! }} now={NOW} />);
    const card = screen.getByRole("heading", { name: "sample-dev's runs" }).closest("section")!;
    expect(within(card).getByRole("img", { name: "Claude Code tokens by day, sample-dev's runs" })).toBeTruthy();
    expect(within(card).getByText(/of their own plan$/)).toBeTruthy();
    expect(within(card).getByText("At this pace")).toBeTruthy();
  });

  it("shows no money where the server sends none", () => {
    const view = forView("everyone");
    const people = { ...view.people!, money: false, people: view.people!.people.map((one) => ({ ...one, claude: null, codex: null })) };
    render(<UsageBody view={{ ...view, page: view.page!, people }} now={NOW} />);
    const card = screen.getByRole("heading", { name: "Each person" }).closest("section")!;
    expect(within(card).queryByRole("columnheader", { name: "Claude Code" })).toBeNull();
    expect(within(card).queryByRole("columnheader", { name: "Codex" })).toBeNull();
    expect(within(card).queryByText(/\$/)).toBeNull();
  });

  it("gives a member only their own row, and an admin's pick of someone not in the team says so", () => {
    const own = sampleUsageFor("member", 30, "everyone", NOW);
    expect(own.people!.people.map((one) => one.login)).toEqual(["sample-dev"]);
    const nobody = forView("9100999");
    expect(nobody.shown).toMatchObject({ view: "person", notInTeam: true });
    expect(nobody.people).toBeUndefined();
  });
});
