import { describe, expect, it } from "vitest";
import {
  BALL_KINDS,
  barOf,
  insightsOf,
  readInsights,
  readInsightsRows,
  withBoard,
  withDropped,
  type InsightsDays,
  type InsightsQuery,
  type InsightsRow,
  type RowRun,
  type RowStretch,
} from "../src/index";

// A small team's month, made up: three people, three repositories, two models.
const NOW = Date.UTC(2026, 11, 13, 18, 0, 0);
const H = 3_600_000;
const DAY = 24 * H;
const at = (daysAgo: number, hour = 0) => NOW - daysAgo * DAY + hour * H;

let n = 0;
function run(over: Partial<RowRun> & { startedAt: number; endedAt: number | null }): RowRun {
  n += 1;
  const stretches: RowStretch[] = over.stretches ?? [{ k: "claude", from: over.startedAt, to: over.endedAt }];
  return {
    runId: `run${String(n).padStart(9, "0")}`,
    rev: 1,
    kind: "code",
    lostAt: null,
    repo: "example-org/web",
    model: "opus",
    effort: "max",
    sentBy: "dev-one",
    sentAt: over.startedAt - 0.1 * H,
    reason: "pr_opened",
    note: "pr_opened",
    stoppedBy: null,
    pr: null,
    steps: true,
    reviews: [],
    marks: { testsCaught: 0, testsFixed: 0, testsLeft: 0, checksFailed: 0, checksFixed: 0, checksLeft: 0 },
    asked: { questions: 0, sentBack: 0 },
    approvals: [],
    cost: { subscription: 2, tokens: null, missing: 0 },
    costDay: over.endedAt === null ? null : new Date(over.endedAt).toISOString().slice(0, 10),
    limitHours: 0,
    ...over,
    stretches,
  };
}

function rows(): InsightsRow[] {
  n = 0;
  const pr = (k: number, s: number) => ({ url: `https://github.com/example-org/web/pull/${k}`, openedAt: s, added: false });
  return [
    // Shipped hands-off: Claude, Codex approved first time, checks, merged by someone else.
    {
      key: "ENG-1",
      title: "Debounce the search box",
      runs: [
        run({
          startedAt: at(10),
          endedAt: at(10, 3),
          pr: pr(1, at(10, 2)),
          stretches: [
            { k: "claude", from: at(10), to: at(10, 1) },
            { k: "codex", from: at(10, 1), to: at(10, 2) },
            { k: "checks", from: at(10, 2), to: at(10, 3) },
          ],
          reviews: [{ role: "code", round: 1, verdict: "approved" }],
          marks: { testsCaught: 1, testsFixed: 1, testsLeft: 0, checksFailed: 0, checksFixed: 0, checksLeft: 0 },
        }),
      ],
      merges: [{ url: "https://github.com/example-org/web/pull/1", at: at(9), by: "dev-two", how: "autopilot" }],
      dropped: null,
      at: at(9),
    },
    // A question, a limit wait, two rounds of review, merged by its sender; on the token, on the backend.
    {
      key: "ENG-2",
      title: "Retry the webhook",
      runs: [
        run({
          startedAt: at(6),
          endedAt: at(6, 2),
          repo: "example-org/backend",
          model: "sonnet",
          effort: "high",
          sentBy: "dev-two",
          reason: "question",
          note: "blocked",
          pr: null,
          stretches: [
            { k: "claude", from: at(6), to: at(6, 1) },
            { k: "person", from: at(6, 1), to: null, turn: "question" },
          ],
          asked: { questions: 1, sentBack: 0 },
          cost: { subscription: null, tokens: 3, missing: 1 },
        }),
        run({
          startedAt: at(5),
          endedAt: at(5, 4),
          repo: "example-org/backend",
          model: "sonnet",
          effort: "high",
          sentBy: "dev-two",
          pr: pr(2, at(5, 3)),
          stretches: [
            { k: "claude", from: at(5), to: at(5, 1) },
            { k: "limit", from: at(5, 1), to: at(5, 2) },
            { k: "codex", from: at(5, 2), to: at(5, 3) },
            { k: "checks", from: at(5, 3), to: at(5, 4) },
          ],
          reviews: [
            { role: "code", round: 1, verdict: "changes" },
            { role: "code", round: 2, verdict: "approved" },
          ],
          marks: { testsCaught: 0, testsFixed: 0, testsLeft: 0, checksFailed: 1, checksFixed: 1, checksLeft: 0 },
          cost: { subscription: null, tokens: 4, missing: 0 },
          limitHours: 1,
        }),
      ],
      merges: [{ url: "https://github.com/example-org/web/pull/2", at: at(4), by: "dev-two", how: "github" }],
      dropped: null,
      at: at(4),
    },
    // Stopped by a person, then lost: waiting to be sent again, still open.
    {
      key: "ENG-3",
      title: "Cache the profile",
      runs: [
        run({ startedAt: at(3), endedAt: at(3, 1), reason: "stopped", note: "stopped", stoppedBy: "dev-three", sentBy: "dev-three", repo: "example-org/mobile" }),
        run({ startedAt: at(2), endedAt: null, lostAt: at(2, 1), reason: "lost", note: "worker_quiet", sentBy: "dev-three", repo: "example-org/mobile" }),
      ],
      merges: [],
      dropped: null,
      at: at(2),
    },
    // From before steps were recorded: a plain bar, merged with nobody recorded.
    {
      key: "ENG-4",
      title: "Rename the settings",
      runs: [run({ startedAt: at(20), endedAt: at(20, 2), steps: false, stretches: [{ k: "working", from: at(20), to: at(20, 2) }], sentBy: null, sentAt: null })],
      merges: [{ url: "https://github.com/example-org/web/pull/4", at: at(19), by: null, how: "github" }],
      dropped: null,
      at: at(19),
    },
    // Sent long ago, by someone who sent nothing since: counts among the senders only.
    {
      key: "ENG-5",
      title: "Old work",
      runs: [run({ startedAt: at(150), endedAt: at(150, 1), sentBy: "dev-four", model: "haiku" })],
      merges: [],
      dropped: null,
      at: at(150),
    },
  ];
}

const days: InsightsDays = {
  v: 1,
  days: [
    { day: new Date(at(5)).toISOString().slice(0, 10), busiest: 3, home: { openTickets: 12, ready: 4, openPulls: 2, shippedWeek: 3, drafts: 1, oldestOpenAt: null, at: new Date(at(5)).toISOString() } },
  ],
};

const answer = (query: Partial<InsightsQuery> = {}, login = "dev-one") => insightsOf({ rows: rows(), days, query: { period: 30, ...query }, login, nowMs: NOW });

const FILTERS: Partial<InsightsQuery>[] = [
  {},
  { mine: true },
  { repo: "example-org/web" },
  { repo: "example-org/backend" },
  { model: "sonnet" },
  { model: "opus", repo: "example-org/web" },
  { mine: true, model: "opus" },
];

describe("Insights' answer", () => {
  it("reads as the contract's", () => {
    expect(readInsights(JSON.parse(JSON.stringify(answer())))).not.toBeNull();
  });

  it("covers every hour of a bar from Send to merged, with an owner for the hours between runs", () => {
    const bars = answer().tickets;
    for (const bar of bars) {
      let reached = 0;
      for (const s of bar.stretches) {
        expect(s.from).toBeCloseTo(reached, 3);
        expect(BALL_KINDS).toContain(s.kind);
        reached = s.from + s.hours;
      }
      const end = bar.merged ? Date.parse(bar.merged.at) : NOW;
      expect(reached).toBeCloseTo((end - Date.parse(bar.sentAt)) / H, 3);
    }
    const two = bars.find((bar) => bar.key === "ENG-2")!;
    // The question waits until the next run; the limit is its own.
    expect(two.stretches.map((s) => s.kind)).toEqual(["waiting", "claude", "person", "claude", "limit", "codex", "checks", "person"]);
    expect(two.stretches[7]).toMatchObject({ kind: "person", turn: "merge", who: "dev-two" });
    const three = bars.find((bar) => bar.key === "ENG-3")!;
    expect(three.stretches.filter((s) => s.kind === "person").map((s) => [s.turn, s.who])).toEqual([["again", "dev-three"], ["again", "dev-three"]]);
    const four = bars.find((bar) => bar.key === "ENG-4")!;
    expect(new Set(four.stretches.map((s) => s.kind))).toEqual(new Set(["working", "waiting"]));
    expect(four.steps).toBe(false);
  });

  it("totals over the bars are the sums of the bars shown, and the limit card agrees with them, for every filter", () => {
    for (const filter of FILTERS) {
      const data = answer(filter);
      for (const kind of BALL_KINDS) {
        const sum = data.tickets.reduce((total, bar) => total + bar.stretches.filter((s) => s.kind === kind).reduce((h, s) => h + s.hours, 0), 0);
        expect(data.totals.hours[kind]).toBeCloseTo(sum, 3);
      }
      const people = data.totals.byPerson.reduce((total, one) => total + one.hours, 0);
      expect(people).toBeCloseTo(data.totals.hours.person, 3);
      expect(data.limit.hours).toBeCloseTo(data.totals.hours.limit, 6);
    }
    const all = answer();
    expect(all.limit).toEqual({ hours: 1, peakHourUtc: new Date(at(5, 1)).getUTCHours(), busiest: 3 });
  });

  it("never cuts senders, repositories and models by the filters; cuts everything else", () => {
    for (const filter of FILTERS) {
      const data = answer(filter);
      expect(data.senders).toBe(4);
      expect(data.repos).toEqual(["example-org/backend", "example-org/mobile", "example-org/web"]);
      expect(data.modelNames).toEqual(["opus", "sonnet"]);
    }
    expect(answer({ period: 7 }).repos).toEqual(["example-org/backend", "example-org/mobile"]);
    expect(answer({ repo: "example-org/backend" }).tickets.map((bar) => bar.key)).toEqual(["ENG-2"]);
    expect(answer({ mine: true }).tickets.map((bar) => bar.key)).toEqual(["ENG-1"]);
    expect(answer({ model: "sonnet" }).headline.shipped).toBe(1);
  });

  it("has no money under mine, anywhere", () => {
    const data = answer({ mine: true });
    expect(data.headline.cost).toBeNull();
    expect(data.models.every((row) => row.cost === null)).toBe(true);
    expect(data.repoCost.every((row) => row.cost === null)).toBe(true);
    expect(JSON.stringify(data)).not.toMatch(/"(subscription|tokens)"/);
  });

  it("keeps each way of paying apart, on the day a run handed in its result", () => {
    expect(answer().headline.cost).toEqual({ subscription: 6, tokens: 7, missing: 1 });
    expect(answer({ period: 7 }).headline.cost).toEqual({ subscription: 2, tokens: 7, missing: 1 });
    expect(answer().repoCost.find((row) => row.repo === "example-org/backend")).toEqual({ repo: "example-org/backend", shipped: 1, cost: { subscription: null, tokens: 7, missing: 1 } });
  });

  it("counts the headline, quality and stops from real endings only", () => {
    const data = answer();
    expect(data.headline).toMatchObject({ shipped: 3, handsOff: 2, reviewed: 2, firstTime: 1 });
    expect(data.quality.rounds).toEqual([1, 1, 0, 0]);
    expect(data.quality).toMatchObject({ testsCaught: 1, checksFixed: 1, checksFailed: 1 });
    expect(data.quality.stops).toEqual([
      { reason: "question", label: "A question", count: 1, tickets: ["ENG-2"] },
      { reason: "person", label: "Stopped by a person", count: 1, tickets: ["ENG-3"] },
      { reason: "other", label: "Another reason", count: 1, tickets: ["ENG-3"] },
    ]);
    expect(data.mergedByOther).toEqual({ other: 1, of: 2 });
  });

  it("gives the flow, what is stuck, and the person's own row", () => {
    const data = answer({}, "dev-three");
    expect(data.flow.map((step) => [step.stage, step.now])).toEqual([
      ["open", 12],
      ["ready", 4],
      ["sent", 1],
      ["approved", 0],
      ["pull", 0],
      ["merged", 3],
    ]);
    expect(data.stuck).toEqual([{ key: "ENG-3", title: "Cache the profile", stage: "sent", days: 3, who: "dev-three", why: "Waiting to be sent again" }]);
    expect(data.you).toMatchObject({ login: "dev-three", sent: 1, merged: 0, waitingNow: ["ENG-3"] });
    expect(answer({}, "nobody").you).toBeNull();
  });

  it("is a plain bar for a ticket with any run from before steps were recorded", () => {
    const [one] = rows();
    const mixed = { ...one!, runs: [...one!.runs, run({ startedAt: at(9.5), endedAt: at(9.4), steps: false })] };
    const bar = barOf({ row: mixed, key: "ENG-1", title: "x", sentAt: at(10, -0.1), sender: "dev-one", repo: "example-org/web", model: "opus", effort: "max", steps: false, merged: null, droppedAt: null, firstReview: null } as never, NOW);
    expect(new Set(bar.stretches.map((s) => s.kind))).toEqual(new Set(["working", "waiting"]));
  });
});

describe("tickets that end, and whose turn it is", () => {
  const one = (over: Partial<InsightsRow>, runs: RowRun[]): InsightsRow => ({ key: "ENG-9", title: "A ticket", runs, merges: [], dropped: null, at: at(1), ...over });

  it("ends a dropped ticket's bar at the drop: no stage, not stuck, nobody's turn; a run after the drop forgets it", () => {
    n = 0;
    const stopped = run({ startedAt: at(6), endedAt: at(6, 1), reason: "stopped", note: "stopped", sentBy: "dev-one" });
    const row = one({ dropped: { at: at(5) } }, [stopped]);
    const data = insightsOf({ rows: [row], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW });
    const bar = data.tickets[0]!;
    expect(bar.dropped).toEqual({ at: new Date(at(5)).toISOString() });
    const end = bar.stretches[bar.stretches.length - 1]!;
    expect(end.from + end.hours).toBeCloseTo((at(5) - Date.parse(bar.sentAt)) / H, 3);
    expect(data.flow.find((step) => step.stage === "sent")!.now).toBe(0);
    expect(data.stuck).toEqual([]);
    expect(data.you?.waitingNow ?? []).toEqual([]);
    // Sent again after the drop: the drop is forgotten.
    const again = one({ dropped: { at: at(5) } }, [stopped, run({ startedAt: at(4), endedAt: null, reason: null, note: null, sentBy: "dev-one" })]);
    expect(insightsOf({ rows: [again], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW }).tickets[0]!.dropped).toBeNull();
  });

  it("drops from a board that is not whole: on it and cancelled at Linear's time, off it and newer at its last sign, off it and older left", () => {
    n = 0;
    const done = (start: number) => run({ startedAt: start, endedAt: start + H, reason: "stopped", note: "stopped" });
    const going = run({ startedAt: at(0.1), endedAt: null, reason: null, note: null });
    const doc = {
      v: 1 as const,
      rows: [one({ key: "ENG-1" }, [done(at(6))]), one({ key: "ENG-2" }, [done(at(3))]), one({ key: "ENG-3" }, [done(at(20))]), one({ key: "ENG-4" }, [going])],
    };
    const board = new Map([["ENG-1", { stateType: "canceled", overAt: at(5) }]]);
    const once = withBoard(doc, board, at(10), NOW)!;
    expect(once.rows.map((row) => [row.key, row.dropped])).toEqual([
      ["ENG-1", { at: at(5) }],
      ["ENG-2", { at: at(3) + H }],
      ["ENG-3", null],
      ["ENG-4", null],
    ]);
    // The same board again changes nothing.
    expect(withBoard(once, board, at(10), NOW + H)).toBeNull();
    // A whole board judges the older one too; open on the board again, it is back.
    const whole = withBoard(once, new Map([["ENG-1", { stateType: "started", overAt: null }]]), null, NOW)!;
    expect(whole.rows.map((row) => [row.key, row.dropped])).toEqual([
      ["ENG-1", null],
      ["ENG-2", { at: at(3) + H }],
      ["ENG-3", { at: at(20) + H }],
      ["ENG-4", null],
    ]);
    expect(readInsightsRows(JSON.parse(JSON.stringify(whole)))).toEqual(whole);
  });

  it("stamps a press over an older stamp, and a ticket dropped, sent again and over again is dropped again", () => {
    n = 0;
    const first = run({ startedAt: at(9), endedAt: at(9, 1), reason: "stopped", note: "stopped" });
    const doc = { v: 1 as const, rows: [one({ dropped: { at: at(8) } }, [first])] };
    expect(withDropped(doc, "ENG-9", at(2), NOW)!.rows[0]!.dropped).toEqual({ at: at(2) });
    expect(withDropped(withDropped(doc, "ENG-9", at(2), NOW), "ENG-9", at(2), NOW)).toBeNull();
    // Sent again after the drop, over again on the board: stamped again.
    const again = { v: 1 as const, rows: [one({ dropped: { at: at(8) } }, [first, run({ startedAt: at(4), endedAt: at(4, 1), reason: "stopped", note: "stopped" })])] };
    const over = withBoard(again, new Map([["ENG-9", { stateType: "completed", overAt: at(3) }]]), at(30), NOW)!;
    expect(over.rows[0]!.dropped).toEqual({ at: at(3) });
    expect(insightsOf({ rows: over.rows, days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW }).tickets[0]!.dropped).toEqual({ at: new Date(at(3)).toISOString() });
  });

  it("counts a row over on the board whose merge arrives later as merged", () => {
    n = 0;
    const opened = run({ startedAt: at(6), endedAt: at(6, 1), pr: { url: "https://github.com/example-org/web/pull/8", openedAt: at(6, 1), added: false } });
    const over = withBoard({ v: 1, rows: [one({}, [opened])] }, new Map([["ENG-9", { stateType: "completed", overAt: at(5) }]]), null, NOW)!;
    expect(over.rows[0]!.dropped).toEqual({ at: at(5) });
    const merged = { ...over.rows[0]!, merges: [{ url: "https://github.com/example-org/web/pull/8", at: at(4), by: "dev-two", how: "github" as const }] };
    const bar = insightsOf({ rows: [merged], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW }).tickets[0]!;
    expect(bar.merged).toEqual({ at: new Date(at(4)).toISOString(), by: "dev-two" });
    expect(bar.dropped).toBeNull();
  });

  it("leaves an old unfinished row written today out of the flow", () => {
    n = 0;
    const old = one({ at: NOW }, [run({ startedAt: at(60), endedAt: at(60, 1), reason: "stopped", note: "stopped" })]);
    const data = insightsOf({ rows: [old], days: null, query: { period: 90 }, login: "dev-one", nowMs: NOW });
    expect(data.flow.find((step) => step.stage === "sent")!.now).toBe(0);
    expect(data.stuck).toEqual([]);
    expect(data.you?.waitingNow ?? []).toEqual([]);
  });

  it("gives the merge's wait to whoever merged it, or to the sender while it is open; an open question to the sender; an answered one to nobody until the next run", () => {
    n = 0;
    const opened = run({ startedAt: at(6), endedAt: at(6, 1), pr: { url: "https://github.com/example-org/web/pull/7", openedAt: at(6, 1), added: false }, sentBy: "dev-one" });
    const merged = insightsOf({ rows: [one({ merges: [{ url: "https://github.com/example-org/web/pull/7", at: at(5), by: "dev-two", how: "autopilot" }] }, [opened])], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW });
    expect(merged.tickets[0]!.stretches.at(-1)).toMatchObject({ kind: "person", turn: "merge", who: "dev-two" });
    const open = insightsOf({ rows: [one({}, [opened])], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW });
    expect(open.tickets[0]!.stretches.at(-1)).toMatchObject({ kind: "person", turn: "merge", who: "dev-one" });
    expect(open.stuck[0]).toMatchObject({ stage: "pull", who: "dev-one", why: "Waiting to be merged" });

    const asking = run({ startedAt: at(6), endedAt: at(6, 1), reason: "question", note: "blocked", stretches: [{ k: "person", from: at(6, 0.5), to: null, turn: "question" }] });
    const waiting = insightsOf({ rows: [one({}, [asking])], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW });
    expect(waiting.tickets[0]!.stretches.at(-1)).toMatchObject({ kind: "person", turn: "question", who: "dev-one" });
    const answered = run({ startedAt: at(6), endedAt: at(6, 1), reason: "question", note: "blocked", stretches: [{ k: "person", from: at(6, 0.5), to: at(6, 2), turn: "question", who: "dev-two" }] });
    const after = insightsOf({ rows: [one({}, [answered])], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW }).tickets[0]!.stretches;
    expect(after.map((s) => [s.kind, s.who ?? null])).toEqual([
      ["waiting", null],
      ["claude", null],
      ["person", "dev-two"],
      ["waiting", null],
    ]);
  });

  it("is shipped only when every pull request its runs opened is merged: at the latest, by its person", () => {
    n = 0;
    const pr = (repo: string, k: number) => ({ url: `https://github.com/example-org/${repo}/pull/${k}`, openedAt: at(6, 1), added: false });
    const runs = [run({ startedAt: at(6), endedAt: at(6, 1), pr: pr("web", 1) }), run({ startedAt: at(6, 2), endedAt: at(6, 3), repo: "example-org/backend", pr: pr("backend", 2) })];
    const half = one({ merges: [{ url: pr("web", 1).url, at: at(5), by: "dev-two", how: "autopilot" }] }, runs);
    const first = insightsOf({ rows: [half], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW });
    expect(first.tickets[0]!.merged).toBeNull();
    expect(first.headline.shipped).toBe(0);
    expect(first.tickets[0]!.stretches.at(-1)).toMatchObject({ kind: "person", turn: "merge", who: "dev-one" });
    const whole = { ...half, merges: [...half.merges, { url: pr("backend", 2).url, at: at(4), by: "dev-three", how: "github" as const }] };
    expect(insightsOf({ rows: [whole], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW }).tickets[0]!.merged).toEqual({ at: new Date(at(4)).toISOString(), by: "dev-three" });
  });

  it("counts only the turns that ended in the person's own median", () => {
    n = 0;
    const opened = (k: number, start: number) => run({ startedAt: start, endedAt: start + H, pr: { url: `https://github.com/example-org/web/pull/${k}`, openedAt: start + H, added: false }, sentBy: "dev-one" });
    const rowsOf = [
      one({ key: "ENG-1", merges: [{ url: "https://github.com/example-org/web/pull/1", at: at(9) + 3 * H, by: "dev-one", how: "autopilot" }] }, [opened(1, at(9))]),
      one({ key: "ENG-2" }, [opened(2, at(8))]),
    ];
    const you = insightsOf({ rows: rowsOf, days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW }).you!;
    expect(you.waitHours).toBe(2);
    expect(you.waitingNow).toEqual(["ENG-2"]);
  });
});

describe("past runs as the fill knows them", () => {
  const only = (runs: RowRun[], merges: InsightsRow["merges"] = []) =>
    insightsOf({ rows: [{ key: "ENG-9", title: "A ticket", runs, merges, dropped: null, at: at(1) }], days: null, query: { period: 30 }, login: "dev-one", nowMs: NOW });

  it("counts a run that ended on a note with no reason as a stop, and its sender's turn to send it again", () => {
    n = 0;
    const data = only([run({ startedAt: at(6), endedAt: at(6, 1), reason: null, note: "blocked" })]);
    expect(data.quality.stops).toEqual([{ reason: "other", label: "Another reason", count: 1, tickets: ["ENG-9"] }]);
    expect(data.tickets[0]!.stretches.at(-1)).toMatchObject({ kind: "person", turn: "again", who: "dev-one" });
  });

  it("says tests, else checks, for an error or an unexplained end that left them failing; lost stays another reason", () => {
    n = 0;
    const left = (over: Partial<Omit<RowRun, "startedAt" | "endedAt">>) => run({ startedAt: at(6), endedAt: at(6, 1), ...over });
    const marks = (testsLeft: number, checksLeft: number) => ({ testsCaught: 0, testsFixed: 0, testsLeft, checksFailed: 0, checksFixed: 0, checksLeft });
    const reasons = (r: RowRun) => only([r]).quality.stops.map((one) => one.reason);
    expect(reasons(left({ reason: "error", note: "failed", marks: marks(1, 1) }))).toEqual(["tests"]);
    expect(reasons(left({ reason: null, note: "blocked", marks: marks(0, 1) }))).toEqual(["checks"]);
    expect(reasons(left({ reason: "error", note: "failed", marks: marks(0, 0) }))).toEqual(["other"]);
    expect(reasons(left({ reason: "lost", note: "worker_quiet", marks: marks(1, 1) }))).toEqual(["other"]);
  });

  it("leaves tickets from before steps were recorded out of a model's work hours", () => {
    n = 0;
    const plain = run({ startedAt: at(6), endedAt: at(6, 2), steps: false, stretches: [{ k: "working", from: at(6), to: at(6, 2) }], pr: { url: "https://github.com/example-org/web/pull/1", openedAt: at(6, 2), added: false } });
    const data = only([plain], [{ url: "https://github.com/example-org/web/pull/1", at: at(5), by: "dev-one", how: "github" }]);
    expect(data.models[0]).toMatchObject({ model: "opus", shipped: 1, workHours: null });
  });

  it("is not hands-off when a run ended on a question, steps or not", () => {
    n = 0;
    const asking = run({ startedAt: at(7), endedAt: at(7, 1), steps: false, reason: "question", note: "blocked", stretches: [{ k: "working", from: at(7), to: at(7, 1) }] });
    const shipping = run({ startedAt: at(6), endedAt: at(6, 1), steps: false, stretches: [{ k: "working", from: at(6), to: at(6, 1) }], pr: { url: "https://github.com/example-org/web/pull/2", openedAt: at(6, 1), added: false } });
    const data = only([asking, shipping], [{ url: "https://github.com/example-org/web/pull/2", at: at(5), by: "dev-one", how: "github" }]);
    expect(data.headline).toMatchObject({ shipped: 1, handsOff: 0 });
  });
});

describe("what the page says at least, and too long", () => {
  const only = (runs: RowRun[], query: Partial<InsightsQuery> = {}) =>
    insightsOf({ rows: [{ key: "ENG-9", title: "A ticket", runs, merges: [], dropped: null, at: at(1) }], days: null, query: { period: 30, ...query }, login: "dev-one", nowMs: NOW });

  it("counts a run in the cost window with no cost recorded among those missing, everywhere cost is said", () => {
    n = 0;
    const known = run({ startedAt: at(6), endedAt: at(6, 1) });
    const unknown = run({ startedAt: at(5), endedAt: at(5, 1), cost: null });
    const data = only([known, unknown]);
    expect(data.headline.cost).toEqual({ subscription: 2, tokens: null, missing: 1 });
    expect(data.models[0]!.cost).toEqual({ subscription: 2, tokens: null, missing: 1 });
    expect(data.repoCost[0]!.cost).toEqual({ subscription: 2, tokens: null, missing: 1 });
    // None known: the amounts stay null, and only the missing count.
    expect(only([unknown]).headline.cost).toEqual({ subscription: null, tokens: null, missing: 1 });
    expect(only([known, unknown], { mine: true }).headline.cost).toBeNull();
  });

  it("says a ticket sat too long after more than a day in one step", () => {
    n = 0;
    const stopped = (start: number) => run({ startedAt: start, endedAt: start + H, reason: "stopped", note: "stopped", sentAt: start });
    expect(only([stopped(NOW - 1.5 * DAY)]).stuck.map((one) => one.days)).toEqual([1]);
    expect(only([stopped(NOW - 0.5 * DAY)]).stuck).toEqual([]);
  });
});
