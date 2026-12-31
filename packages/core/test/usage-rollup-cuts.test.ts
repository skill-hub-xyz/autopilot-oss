import { describe, expect, it } from "vitest";
import {
  OPEN_KEPT_MS,
  ROLLUP_DAYS,
  ROLLUP_MAX_BYTES,
  ROLLUP_TICKETS,
  ROLLUP_TICKET_NAMES,
  ROLLUP_WAIT_TICKETS,
  TICKET_TITLE_MAX,
  addToRollup,
  keptTitle,
  readSessionUsage,
  readUsageRollup,
  runLost,
  runOpened,
  usageTotal,
  usageWindow,
  type SessionUsage,
  type UsageRollup,
} from "../src/index";

/**
 * The daily roll-up from part 3 on (usage-rollup.ts): the cuts the Usage page needs, the waits by
 * hour, and runs
 * that start and never hand in. Every figure is made up.
 */

const NOW = Date.UTC(2026, 11, 14, 10, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const claude = (step: SessionUsage["step"], costUsd: number, effort = "max"): SessionUsage => ({
  company: "anthropic",
  step,
  model: "claude-opus-5-5",
  effort,
  costUsd,
  tokens: { input: 10, output: 100, cacheRead: 1000, cacheWrite: 50 },
  turns: 3,
  ms: 60_000,
});
const codex = (costUsd: number | null): SessionUsage => ({
  company: "openai",
  step: "code_review",
  model: "gpt-5.6-sol",
  effort: "high",
  costUsd,
  tokens: { input: 5, output: 50, cacheRead: 0, cacheWrite: 0 },
  turns: 1,
  ms: 30_000,
});
const facts = (ticket: string, repo: string | null) => ({ ticket, repo, waits: [] });

/** A roll-up as it was kept before part 3: models only. */
const before: UsageRollup = {
  v: 1,
  since: new Date(NOW - 2 * DAY).toISOString(),
  days: [
    {
      day: new Date(NOW - DAY).toISOString().slice(0, 10),
      models: [{ company: "anthropic", model: "claude-opus-5-5", costUsd: 4, costMissing: 0, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, runs: 2 }],
      runs: { anthropic: 2 },
    },
  ],
  ids: ["old-run-1", "old-run-2"],
};

describe("the daily roll-up's cuts", () => {
  it("cuts a day by repository, model and effort, step and ticket, each per company, and counts each run once per cut", () => {
    let doc = addToRollup(before, "run-a", NOW, [claude("work", 2), claude("explain", 0.5), codex(0.25)], facts("ENG-1", "example-org/web"))!;
    doc = addToRollup(doc, "run-b", NOW + 60_000, [claude("plan", 1, "high")], facts("ENG-2", null))!;
    const today = doc.days.at(-1)!;
    expect(today.cuts!.repos.map((one) => [one.key, one.company, one.costUsd, one.runs])).toEqual([
      ["example-org/web", "anthropic", 2.5, 1],
      ["example-org/web", "openai", 0.25, 1],
      ["", "anthropic", 1, 1],
    ]);
    expect(today.cuts!.efforts.map((one) => [one.key, one.company, one.runs])).toEqual([
      ["claude-opus-5-5 max", "anthropic", 1],
      ["gpt-5.6-sol high", "openai", 1],
      ["claude-opus-5-5 high", "anthropic", 1],
    ]);
    expect(today.cuts!.steps.map((one) => one.key)).toEqual(["work", "explain", "code_review", "plan"]);
    expect(today.cuts!.tickets.map((one) => [one.key, one.company, one.costUsd])).toEqual([
      ["ENG-1", "anthropic", 2.5],
      ["ENG-1", "openai", 0.25],
      ["ENG-2", "anthropic", 1],
    ]);
    // The cuts add up to the models, company by company: the two companies are never added.
    const sum = (cuts: { company: string; costUsd: number | null }[], company: string) =>
      cuts.filter((one) => one.company === company).reduce((total, one) => total + (one.costUsd ?? 0), 0);
    for (const cut of ["repos", "efforts", "steps", "tickets"] as const) {
      expect(sum(today.cuts![cut], "anthropic")).toBe(3.5);
      expect(sum(today.cuts![cut], "openai")).toBe(0.25);
    }
    // Neither run was open (started as a ticket's run): neither counts as ended.
    expect(today.ended).toBeUndefined();
  });
  it("lets a model's name with a colon through as a cut's key", () => {
    const doc = addToRollup(null, "run-a", NOW, [{ ...claude("work", 1), model: "vendor:model-1" }], facts("ENG-1", "example-org/web"))!;
    expect(readUsageRollup(JSON.parse(JSON.stringify(doc)))!.days[0]!.cuts!.efforts[0]!.key).toBe("vendor:model-1 max");
  });
  it("skips a malformed day, never the whole document", () => {
    const doc = addToRollup(null, "run-a", NOW, [claude("work", 1)], facts("ENG-1", "example-org/web"))!;
    const read = readUsageRollup({ ...doc, days: [{ day: "not a day" }, ...doc.days] })!;
    expect(read.days).toEqual(doc.days);
  });

  it("keeps what was there before part 3 as it was, marks since when the cuts are, and counts no run twice", () => {
    const doc = addToRollup(before, "run-a", NOW, [claude("work", 2)], facts("ENG-1", "example-org/web"))!;
    expect(doc.since).toBe(before.since);
    expect(doc.cutsSince).toBe(new Date(NOW).toISOString());
    expect(doc.days[0]).toEqual(before.days[0]);
    expect(doc.ids).toEqual(["old-run-1", "old-run-2", "run-a"]);
    expect(addToRollup(doc, "run-a", NOW, [claude("work", 2)], facts("ENG-1", "example-org/web"))).toBeNull();
    expect(addToRollup(doc, "old-run-1", NOW, [claude("work", 2)], facts("ENG-9", "example-org/web"))).toBeNull();
    // Read back as kept, and the 30-day window by model is what it was plus the new run.
    expect(readUsageRollup(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(usageWindow(doc, NOW).companies[0]!.costUsd).toBe(6);
  });

  it("cuts at most ROLLUP_TICKETS tickets a day, the rest together", () => {
    let doc: UsageRollup | null = null;
    for (let i = 0; i < ROLLUP_TICKETS + 5; i++) doc = addToRollup(doc, `run-${i}`, NOW, [claude("work", 1)], facts(`ENG-${i + 1}`, "example-org/web"));
    const tickets = doc!.days.at(-1)!.cuts!.tickets;
    expect(tickets).toHaveLength(ROLLUP_TICKETS + 1);
    expect(tickets.at(-1)).toMatchObject({ key: "", costUsd: 5, runs: 5 });
  });

  // 2,760 runs added one by one, each call copying and measuring the whole document as it grows
  // to its cap: about 19 s on CI's machines (seen 2026-12-13), against the 20 s every test has.
  // So this one has a time limit of its own. In production a run's end is one such call.
  it("is kept under its size, the oldest days going first", { timeout: 120_000 }, () => {
    let doc: UsageRollup | null = null;
    for (let d = 0; d < 69; d++) {
      for (let i = 0; i < 40; i++) {
        doc = addToRollup(doc, `run-${d}-${i}`, NOW - (68 - d) * DAY, [claude("work", 1), codex(0.1)], facts(`ENG-${d * 100 + i + 1}`, "example-org/web"));
      }
    }
    expect(JSON.stringify(doc).length).toBeLessThanOrEqual(ROLLUP_MAX_BYTES);
    expect(doc!.days.at(-1)!.day).toBe(new Date(NOW).toISOString().slice(0, 10));
  });
});

describe("waits on the plan's limit by day and hour", () => {
  it("adds each wait hour by hour, in UTC, on the day each hour falls on; a wait the run ended in ends with it", () => {
    const midnight = Date.UTC(2026, 11, 14);
    const waits = [
      { step: "work" as const, from: midnight - 30 * 60_000, to: midnight + 90 * 60_000, window: "five_hour" },
      { step: "tests" as const, from: midnight + 3 * HOUR, to: null, window: null },
    ];
    const doc = addToRollup(null, "run-a", midnight + 3 * HOUR + 15 * 60_000, [claude("work", 1)], { ticket: "ENG-1", repo: "example-org/web", waits })!;
    const [yesterday, today] = doc.days;
    expect(yesterday!.waits!.ms).toBe(30 * 60_000);
    expect(yesterday!.waits!.byHour[23]).toBe(30 * 60_000);
    expect(today!.waits!.byHour.slice(0, 4)).toEqual([HOUR, 30 * 60_000, 0, 15 * 60_000]);
    expect(today!.waits!.byWindow).toEqual({ five_hour: 90 * 60_000, "": 15 * 60_000 });
    expect(yesterday!.waits!.tickets).toEqual([{ key: "ENG-1", ms: 30 * 60_000 }]);
    expect(today!.waits!.tickets).toEqual([{ key: "ENG-1", ms: 105 * 60_000 }]);
  });

  it("keeps how long each ticket waited in a day: the ROLLUP_WAIT_TICKETS that waited longest", () => {
    let doc: UsageRollup | null = null;
    for (let i = 1; i <= ROLLUP_WAIT_TICKETS + 5; i++) {
      const from = NOW - 3 * HOUR;
      doc = addToRollup(doc, `run-${i}`, NOW, [claude("work", 1)], { ticket: `ENG-${i}`, repo: null, waits: [{ step: "work", from, to: from + i * 60_000, window: "five_hour" }] })!;
    }
    // A wait of no ticket's run counts in the day, never among the tickets.
    doc = addToRollup(doc, "run-none", NOW, [claude("work", 1)], { ticket: null, repo: null, waits: [{ step: "work", from: NOW - HOUR, to: NOW - HOUR + 99 * 60_000, window: null }] })!;
    const tickets = doc.days.at(-1)!.waits!.tickets!;
    expect(tickets).toHaveLength(ROLLUP_WAIT_TICKETS);
    expect(tickets[0]).toEqual({ key: `ENG-${ROLLUP_WAIT_TICKETS + 5}`, ms: (ROLLUP_WAIT_TICKETS + 5) * 60_000 });
    expect(tickets.at(-1)!.key).toBe("ENG-6");
    expect(readUsageRollup(JSON.parse(JSON.stringify(doc)))!.days.at(-1)!.waits!.tickets).toEqual(tickets);
  });
});

describe("entries the worker joined past its cap", () => {
  it("count as the sessions they stand for, and keep their missing costs, in totals and in the roll-up", () => {
    const joined: SessionUsage = { ...claude("work", 3), joined: 5, joinedMissing: 2 };
    const total = usageTotal([joined, claude("work", 1)])!;
    expect(total.by[0]).toMatchObject({ sessions: 6, costMissing: 2 });
    const doc = addToRollup(null, "run-j", NOW, [joined], facts("ENG-1", "example-org/web"))!;
    expect(doc.days[0]!.models[0]!.costMissing).toBe(2);
    expect(doc.days[0]!.cuts!.steps[0]!.costMissing).toBe(2);
    // Read back bounded: a joined count under 2 is none; missing never more than joined, at least 1 when the cost is not known.
    expect(readSessionUsage(JSON.parse(JSON.stringify(joined)))).toEqual(joined);
    expect(readSessionUsage({ ...joined, joined: 1 })).not.toHaveProperty("joined");
    expect(readSessionUsage({ ...joined, joinedMissing: 99 })!.joinedMissing).toBe(5);
    expect(readSessionUsage({ ...joined, costUsd: null, joinedMissing: 0 })!.joinedMissing).toBe(1);
  });
});

describe("waits whose ends are far off", () => {
  it("returns at once for an end of 1e300 or a start of 1, counting only what lies in the days kept, up to the run's end", () => {
    const kept = Date.parse(`${new Date(NOW - (ROLLUP_DAYS - 1) * DAY).toISOString().slice(0, 10)}T00:00:00Z`);
    const began = Date.now();
    const doc = addToRollup(null, "run-far", NOW, [claude("work", 1)], {
      ticket: "ENG-1",
      repo: null,
      waits: [
        { step: "work", from: NOW - HOUR, to: 1e300, window: "five_hour" },
        { step: "work", from: 1, to: NOW - 2 * HOUR, window: null },
      ],
    })!;
    expect(Date.now() - began).toBeLessThan(2000);
    const total = doc.days.reduce((sum, day) => sum + (day.waits?.ms ?? 0), 0);
    expect(total).toBe(HOUR + (NOW - 2 * HOUR - kept));
    expect(doc.days[0]!.day).toBe(new Date(kept).toISOString().slice(0, 10));
  });
});

describe("a run that hands in after OPEN_KEPT_MS", () => {
  it("is ended, never lost by its own hand-in; another as old is still lost", () => {
    let doc = runOpened(null, "run-long", NOW)!;
    doc = runOpened(doc, "run-other", NOW)!;
    const at = NOW + 15 * DAY;
    doc = addToRollup(doc, "run-long", at, [claude("work", 1)], facts("ENG-1", null))!;
    const today = doc.days.at(-1)!;
    expect(today.ended).toBe(1);
    expect(today.lost).toBe(1);
    expect((doc.lost ?? []).map((one) => one.runId)).toEqual(["run-other"]);
    expect(doc.open).toEqual([]);
  });

  it("is ended once and lost never when another run's start gave it up as lost before it handed in", () => {
    let doc = runOpened(null, "run-long", NOW)!;
    // Another run starts 15 days on: run-long has been open too long, and is lost that day.
    const lostAt = NOW + 15 * DAY;
    doc = runOpened(doc, "run-next", lostAt)!;
    expect(doc.days.find((one) => one.day === dayOf(lostAt))!.lost).toBe(1);
    expect(doc.lost!.map((one) => one.runId)).toEqual(["run-long"]);
    // It hands in the day after.
    const endedAt = lostAt + DAY;
    doc = addToRollup(doc, "run-long", endedAt, [claude("work", 1)], facts("ENG-1", null))!;
    const days = doc.days.map((one) => ({ day: one.day, started: one.started ?? 0, ended: one.ended ?? 0, lost: one.lost ?? 0 }));
    expect(days.reduce((sum, one) => sum + one.ended, 0)).toBe(1);
    expect(days.reduce((sum, one) => sum + one.lost, 0)).toBe(0);
    expect(doc.days.find((one) => one.day === dayOf(endedAt))!.ended).toBe(1);
    expect(doc.lost ?? []).toEqual([]);
    // Handed in again: nothing changes.
    expect(addToRollup(doc, "run-long", endedAt + 1, [claude("work", 1)], facts("ENG-1", null))).toBeNull();
  });

  it("is ended once and lost never when its task was found stopped before it handed in", () => {
    let doc = runOpened(null, "run-late", NOW)!;
    doc = runLost(doc, "run-late", NOW + HOUR)!;
    expect(doc.days.at(-1)!.lost).toBe(1);
    doc = addToRollup(doc, "run-late", NOW + 2 * HOUR, [], facts("ENG-1", null))!;
    expect(doc.days.at(-1)).toMatchObject({ started: 1, ended: 1 });
    expect(doc.days.at(-1)!.lost ?? 0).toBe(0);
  });
});

describe("the tickets the page names", () => {
  it("keeps a ticket's title and repository once, as its run starts; a hand-in keeps the title", () => {
    let doc = runOpened(null, "run-1", NOW - HOUR, { key: "ENG-7", title: "  Paginate the\norders endpoint ", repo: "example-org/backend" })!;
    expect(doc.tickets).toEqual([{ key: "ENG-7", title: "Paginate the orders endpoint", repo: "example-org/backend" }]);
    doc = addToRollup(doc, "run-1", NOW, [claude("work", 1)], facts("ENG-7", "example-org/backend"))!;
    expect(doc.tickets).toEqual([{ key: "ENG-7", title: "Paginate the orders endpoint", repo: "example-org/backend" }]);
    // A planning run of it: no repository, the one kept stays.
    doc = runOpened(doc, "run-2", NOW, { key: "ENG-7", title: "Paginate the orders endpoint, again", repo: null })!;
    expect(doc.tickets).toEqual([{ key: "ENG-7", title: "Paginate the orders endpoint, again", repo: "example-org/backend" }]);
    // A run from before (no ticket given at its start) names nothing; nor does a key that is not one.
    expect(runOpened(null, "run-3", NOW)!.tickets).toBeUndefined();
    expect(runOpened(null, "run-4", NOW, { key: "not a key", title: "x", repo: null })!.tickets).toBeUndefined();
  });

  it("keeps the newest ROLLUP_TICKET_NAMES, a title cut to TICKET_TITLE_MAX, and reads back only what is one", () => {
    let doc: UsageRollup | null = null;
    for (let i = 1; i <= ROLLUP_TICKET_NAMES + 3; i++) doc = runOpened(doc, `run-${i}`, NOW, { key: `ENG-${i}`, title: `Ticket ${i}`, repo: "example-org/web" })!;
    expect(doc!.tickets).toHaveLength(ROLLUP_TICKET_NAMES);
    expect(doc!.tickets![0]!.key).toBe("ENG-4");
    const long = keptTitle("x".repeat(500))!;
    expect(long).toHaveLength(TICKET_TITLE_MAX);
    expect(long.endsWith("…")).toBe(true);
    expect(keptTitle("   ")).toBeNull();
    const read = readUsageRollup({
      ...JSON.parse(JSON.stringify(doc)),
      tickets: [{ key: "ENG-1", title: "<b>kept as text</b>", repo: "example-org/web" }, { key: "bad", title: "x", repo: null }, { key: "ENG-2", title: 5, repo: "not a repo" }],
    })!;
    expect(read.tickets).toEqual([
      { key: "ENG-1", title: "<b>kept as text</b>", repo: "example-org/web" },
      { key: "ENG-2", title: null, repo: null },
    ]);
  });
});

describe("runs that start and never hand in", () => {
  it("are open from their start, count as started, and add nothing else; one that hands in leaves the list", () => {
    let doc = runOpened(null, "run-lost", NOW)!;
    doc = runOpened(doc, "run-a", NOW + 1000)!;
    expect(runOpened(doc, "run-a", NOW + 2000)).toBeNull();
    expect(doc.days.at(-1)).toMatchObject({ started: 2, models: [] });
    doc = addToRollup(doc, "run-a", NOW + HOUR, [claude("work", 1)], facts("ENG-1", "example-org/web"))!;
    expect(doc.open!.map((one) => one.runId)).toEqual(["run-lost"]);
    expect(doc.days.at(-1)).toMatchObject({ started: 2, ended: 1 });
    // Past OPEN_KEPT_MS a lost run is no longer taken as maybe going.
    const later = runOpened(doc, "run-b", NOW + OPEN_KEPT_MS + 1)!;
    expect(later.open!.map((one) => one.runId)).toEqual(["run-b"]);
    // A run that used nothing still leaves the list.
    const none = addToRollup(runOpened(null, "run-c", NOW)!, "run-c", NOW + 1, [], facts("ENG-3", "example-org/web"))!;
    expect(none.open).toEqual([]);
  });
});
