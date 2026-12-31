import { describe, expect, it } from "vitest";
import {
  LEDGER_VERSION,
  rebuiltLedger,
  RENEWAL_FALL,
  usagePage,
  WEEKLY_PIECES,
  WEEKLY_WINDOWS,
  addToRollup,
  readUsageRollup,
  runLost,
  runOpened,
  type LimitReading,
  type SessionUsage,
  type UsageRollup,
} from "../src/index";

/**
 * The weekly window's ledger (weekly-ledger.ts), through the roll-up's own changes: runs open,
 * hand in, or are lost. Every figure is made up.
 */

const NOW = Date.UTC(2026, 11, 14, 10, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const RESET = NOW + 3 * DAY;

const used: SessionUsage = {
  company: "anthropic",
  step: "work",
  model: "claude-opus-5-5",
  effort: "max",
  costUsd: 1,
  tokens: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  turns: 1,
  ms: 1000,
};

const reading = (at: number, share: number, resetsAt: number | null = RESET): LimitReading => ({
  at,
  status: "allowed",
  limiting: "seven_day",
  windows: [{ name: "seven_day", share, resetsAt, status: "allowed" }],
});

/** A run handing in readings `[minute, share]` at `atMs`. */
function handIn(doc: UsageRollup | null, runId: string, atMs: number, points: [number, number][], resetsAt: number | null = RESET, notes?: string[]) {
  const sessions = [{ ...used, limits: points.map(([m, share]) => reading(NOW + m * MIN, share, resetsAt)) }];
  return addToRollup(doc, runId, atMs, sessions, { ticket: "ENG-1", repo: "example-org/web", waits: [], readings: sessions[0]!.limits }, notes);
}

const open = (doc: UsageRollup | null, runId: string, minute: number) => runOpened(doc, runId, NOW + minute * MIN)!;

/** The day sums, added up over every day. */
function parts(doc: UsageRollup) {
  const sum = { autopilot: 0, outside: 0, unclear: 0 };
  for (const day of doc.days) {
    sum.autopilot += day.limit?.autopilot ?? 0;
    sum.outside += day.limit?.outside ?? 0;
    sum.unclear += day.limit?.unclear ?? 0;
  }
  return sum;
}
const total = (p: ReturnType<typeof parts>) => p.autopilot + p.outside + p.unclear;
/** The highest share accounted, over every window. */
const accounted = (doc: UsageRollup) => (doc.weekly ?? []).reduce((all, w) => all + (w.pieces.at(-1)?.hi ?? w.floor), 0);

/** Every window's pieces sorted and touching, from the floor up. */
function expectWellFormed(doc: UsageRollup) {
  for (const w of doc.weekly ?? []) {
    let at = w.floor;
    for (const piece of w.pieces) {
      expect(piece.lo).toBeCloseTo(at, 6);
      expect(piece.hi).toBeGreaterThan(piece.lo);
      at = piece.hi;
    }
  }
}

/** A document whose window is accounted up to 0.10 (an earlier run read 0.05 then 0.10, at -60 and -50). */
function accountedTo010() {
  const doc = handIn(open(null, "run-0", -70), "run-0", NOW - 49 * MIN, [
    [-60, 0.05],
    [-50, 0.1],
  ])!;
  expect(parts(doc)).toEqual({ autopilot: 0.05, outside: 0, unclear: 0.05 });
  return doc;
}

// S(t), the weekly share at minute t: S(-50)=0.10, S(1)=0.20, S(11)=0.25, S(19)=0.30, S(55)=0.40, S(98)=0.50.
const A: [number, number][] = [
  [1, 0.2],
  [55, 0.4],
  [98, 0.5],
];
const B: [number, number][] = [
  [11, 0.25],
  [19, 0.3],
];

describe("the weekly window's ledger", () => {
  it("counts two overlapping runs once, the same way whichever hands in first", () => {
    for (const order of [
      ["B", "A"],
      ["A", "B"],
    ]) {
      let doc = accountedTo010();
      const base = parts(doc);
      doc = open(doc, "run-a", 0);
      doc = open(doc, "run-b", 10);
      let rose = 0.1;
      for (const which of order) {
        doc = which === "A" ? handIn(doc, "run-a", NOW + 100 * MIN, A)! : handIn(doc, "run-b", NOW + 20 * MIN, B)!;
        rose = Math.max(rose, which === "A" ? 0.5 : 0.3);
        const now = parts(doc);
        // Never more than the window rose.
        expect(total(now) - total(base)).toBeLessThanOrEqual(rose - 0.1 + 1e-9);
        expectWellFormed(doc);
      }
      const end = parts(doc);
      expect(end.outside - base.outside).toBeCloseTo(0.1, 6); // S(1) - S(-50)
      expect(end.autopilot - base.autopilot).toBeCloseTo(0.3, 6); // S(98) - S(1)
      expect(end.unclear - base.unclear).toBeCloseTo(0, 6);
    }
  });

  it("while B is in and A still going, the gap below B is unclear; A's hand-in settles it", () => {
    let doc = open(open(accountedTo010(), "run-a", 0), "run-b", 10);
    doc = handIn(doc, "run-b", NOW + 20 * MIN, B)!;
    expect(parts(doc).unclear).toBeCloseTo(0.05 + 0.15, 6);
    doc = handIn(doc, "run-a", NOW + 100 * MIN, A)!;
    // 0.10..0.20 became outside, 0.20..0.25 Autopilot's; the first window's kept 0.05 stays.
    expect(parts(doc)).toEqual({ autopilot: expect.closeTo(0.05 + 0.3, 6), outside: expect.closeTo(0.1, 6), unclear: expect.closeTo(0.05, 6) });
  });

  it("runs one after another: each gap outside, each span Autopilot's", () => {
    let doc = accountedTo010();
    doc = handIn(open(doc, "run-1", 0), "run-1", NOW + 30 * MIN, [
      [5, 0.12],
      [25, 0.2],
    ])!;
    doc = handIn(open(doc, "run-2", 40), "run-2", NOW + 70 * MIN, [
      [45, 0.23],
      [65, 0.3],
    ])!;
    expect(parts(doc)).toEqual({ autopilot: expect.closeTo(0.05 + 0.08 + 0.07, 6), outside: expect.closeTo(0.02 + 0.03, 6), unclear: expect.closeTo(0.05, 6) });
  });

  it("keeps the day sums equal to the share accounted, at every step, over random runs and hand-in orders", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const share = (m: number) => 0.1 + m * 0.001 + Math.floor(m / 7) * 0.0005;
    for (let trial = 0; trial < 40; trial++) {
      let doc = accountedTo010();
      const runs = Array.from({ length: 2 + Math.floor(random() * 6) }, (_, i) => {
        const from = Math.floor(random() * 300);
        const to = from + 1 + Math.floor(random() * 120);
        const minutes = [...new Set(Array.from({ length: 1 + Math.floor(random() * 4) }, () => from + Math.floor(random() * (to - from))))].sort((a, b) => a - b);
        return { id: `run-${trial}-${i}`, from, to, points: minutes.map((m): [number, number] => [m, share(m)]), lost: random() < 0.2 };
      });
      for (const run of [...runs].sort((a, b) => a.from - b.from)) doc = open(doc, run.id, run.from);
      for (const run of [...runs].sort(() => random() - 0.5)) {
        const next = run.lost ? runLost(doc, run.id, NOW + run.to * MIN) : handIn(doc, run.id, NOW + run.to * MIN, run.points);
        if (next) doc = next;
        expect(total(parts(doc))).toBeCloseTo(accounted(doc), 5);
        for (const value of Object.values(parts(doc))) expect(value).toBeGreaterThanOrEqual(0);
        expectWellFormed(doc);
      }
      // With no run left open, nothing is unclear but the first window's kept start and the lost runs' time.
      expect(doc.open).toEqual([]);
      if (!runs.some((run) => run.lost)) expect(parts(doc).unclear).toBeCloseTo(0.05, 6);
    }
  });

  it("changes nothing for a run handed in twice", () => {
    const doc = handIn(open(accountedTo010(), "run-a", 0), "run-a", NOW + 100 * MIN, A)!;
    expect(handIn(doc, "run-a", NOW + 101 * MIN, A)).toBeNull();
  });

  it("counts a run across the reset in both windows: the new window's start is Autopilot's", () => {
    const NEXT = RESET + 7 * DAY;
    let doc = accountedTo010();
    const late = [reading(RESET - 10 * MIN, 0.6), reading(RESET + 20 * MIN, 0.04, NEXT)];
    doc = addToRollup(runOpened(doc, "run-x", RESET - 20 * MIN)!, "run-x", RESET + 30 * MIN, [{ ...used, limits: late }], {
      ticket: "ENG-2",
      repo: null,
      waits: [],
      readings: late,
    })!;
    expect(doc.weekly!.map((w) => w.resetsAt)).toEqual([RESET, NEXT]);
    expect(doc.weekly![1]!.pieces).toEqual([{ lo: 0, hi: 0.04, kind: "autopilot", at: RESET + 20 * MIN }]);
    // The old window's gap 0.10..0.60 is outside: no run went then.
    expect(parts(doc).outside).toBeCloseTo(0.5, 6);
    // A reading with no reset time goes to the newest window whose reset is after it.
    const noReset = [reading(RESET + 60 * MIN, 0.06, null)];
    doc = addToRollup(doc, "run-y", RESET + 61 * MIN, [{ ...used, limits: noReset }], { ticket: "ENG-3", repo: null, waits: [], readings: noReset })!;
    expect(doc.weekly![1]!.pieces.at(-1)).toMatchObject({ hi: 0.06, kind: "outside" });
  });

  it("keeps unclear only the gaps that overlap a lost run's time; later gaps are outside", () => {
    let doc = open(accountedTo010(), "run-lost", 0);
    doc = runLost(doc, "run-lost", NOW + 30 * MIN)!;
    expect(doc.lost).toEqual([{ runId: "run-lost", from: NOW, to: NOW + 30 * MIN }]);
    expect(doc.days.at(-1)!.lost).toBe(1);
    expect(runLost(doc, "run-lost", NOW + 31 * MIN)).toBeNull();
    doc = handIn(open(doc, "run-1", 40), "run-1", NOW + 60 * MIN, [
      [45, 0.2],
      [55, 0.25],
    ])!;
    expect(parts(doc).unclear).toBeCloseTo(0.05 + 0.1, 6);
    doc = handIn(open(doc, "run-2", 70), "run-2", NOW + 90 * MIN, [
      [75, 0.3],
      [85, 0.32],
    ])!;
    expect(parts(doc)).toEqual({ autopilot: expect.closeTo(0.05 + 0.05 + 0.02, 6), outside: expect.closeTo(0.05, 6), unclear: expect.closeTo(0.15, 6) });
    // A gap made unclear by a run that is then lost stays unclear.
    let other = open(open(accountedTo010(), "run-gone", 0), "run-3", 5);
    other = handIn(other, "run-3", NOW + 20 * MIN, [
      [10, 0.2],
      [15, 0.22],
    ])!;
    other = runLost(other, "run-gone", NOW + 25 * MIN)!;
    expect(parts(other).unclear).toBeCloseTo(0.05 + 0.1, 6);
  });

  it("holds nothing unclear for a lost run once it hands in, but what another lost run still holds", () => {
    // run-lost goes from 0 and is found stopped at 30; run-1 then reads 0.20 at 45 and 0.25 at 55:
    // the gap 0.10..0.20 rose while run-lost may have gone, so it is held unclear.
    let doc = runLost(open(accountedTo010(), "run-lost", 0), "run-lost", NOW + 30 * MIN)!;
    doc = handIn(open(doc, "run-1", 40), "run-1", NOW + 60 * MIN, [
      [45, 0.2],
      [55, 0.25],
    ])!;
    expect(parts(doc).unclear).toBeCloseTo(0.05 + 0.1, 6);
    // It was not lost after all: it hands in late, having read 0.12 at 5 and 0.18 at 25.
    const late = handIn(doc, "run-lost", NOW + 70 * MIN, [
      [5, 0.12],
      [25, 0.18],
    ])!;
    // Its own span is Autopilot's; the rest of the gap rose while no run was open: outside. Only
    // the first window's start, from before recording, stays unclear.
    expect(parts(late)).toEqual({ autopilot: expect.closeTo(0.05 + 0.06 + 0.05, 6), outside: expect.closeTo(0.04, 6), unclear: expect.closeTo(0.05, 6) });
    expect(late.weekly![0]!.pieces.filter((piece) => piece.kept && !piece.early)).toEqual([]);
    expectWellFormed(late);

    // With another lost run in the same time, what it went in stays held.
    let both = open(open(accountedTo010(), "run-lost", 0), "run-gone", 10);
    both = runLost(runLost(both, "run-lost", NOW + 30 * MIN)!, "run-gone", NOW + 35 * MIN)!;
    both = handIn(open(both, "run-1", 40), "run-1", NOW + 60 * MIN, [
      [45, 0.2],
      [55, 0.25],
    ])!;
    both = handIn(both, "run-lost", NOW + 70 * MIN, [])!;
    expect(parts(both).unclear).toBeCloseTo(0.05 + 0.1, 6);
    expect(both.lost!.map((one) => one.runId)).toEqual(["run-gone"]);
  });

  it("keeps unclear the rest of a gap whose lower part another run's span took, when a lost run went in it", () => {
    // run-gone goes from 0 and is found stopped at 60. run-c reads 0.11 at 12 and 0.15 at 20;
    // run-b reads 0.20 at 40. The gap 0.10..0.20 rose between -50 and 40.
    let doc = open(open(open(accountedTo010(), "run-gone", 0), "run-c", 10), "run-b", 35);
    doc = handIn(doc, "run-b", NOW + 50 * MIN, [
      [40, 0.2],
      [45, 0.22],
    ])!;
    doc = handIn(doc, "run-c", NOW + 55 * MIN, [
      [12, 0.11],
      [20, 0.15],
    ])!;
    // run-c's span is Autopilot's; below and above it the gap waits on run-gone.
    expect(parts(doc)).toEqual({ autopilot: expect.closeTo(0.05 + 0.04 + 0.02, 6), outside: 0, unclear: expect.closeTo(0.05 + 0.01 + 0.05, 6) });
    doc = runLost(doc, "run-gone", NOW + 60 * MIN)!;
    // What is left of the gap on both sides of run-c's span rose while run-gone went: it stays unclear for good.
    expect(parts(doc)).toEqual({ autopilot: expect.closeTo(0.11, 6), outside: 0, unclear: expect.closeTo(0.11, 6) });
    expect(doc.open).toEqual([]);
    expect(doc.weekly![0]!.pieces.filter((piece) => piece.kind === "unclear").every((piece) => piece.kept === true)).toBe(true);
    // The next gap rose from 45 on, while run-gone may still have gone (it was found stopped at 60): unclear, kept.
    doc = handIn(open(doc, "run-d", 70), "run-d", NOW + 90 * MIN, [
      [75, 0.3],
      [85, 0.31],
    ])!;
    expect(parts(doc)).toEqual({ autopilot: expect.closeTo(0.12, 6), outside: 0, unclear: expect.closeTo(0.19, 6) });
    // The one after rose from 85 on, after it: outside.
    doc = handIn(open(doc, "run-e", 100), "run-e", NOW + 120 * MIN, [
      [105, 0.35],
      [110, 0.36],
    ])!;
    expect(parts(doc)).toEqual({ autopilot: expect.closeTo(0.13, 6), outside: expect.closeTo(0.04, 6), unclear: expect.closeTo(0.19, 6) });
    expectWellFormed(doc);
  });

  it("keeps the first window's first gap unclear, and splits nothing when the reset moves", () => {
    const first = handIn(open(null, "run-1", 0), "run-1", NOW + 10 * MIN, [[5, 0.3]])!;
    expect(first.weekly![0]!.pieces).toEqual([{ lo: 0, hi: 0.3, kind: "unclear", at: NOW + 5 * MIN, kept: true, early: true }]);
    const notes: string[] = [];
    const moved = handIn(open(first, "run-2", 20), "run-2", NOW + 40 * MIN, [[30, 0.4]], RESET + 3 * HOUR, notes)!;
    expect(moved.weekly).toEqual(first.weekly);
    expect(moved.open).toEqual([]);
    expect(notes).toEqual([expect.stringContaining("run run-2")]);
  });

  it("keeps its bounds: the lowest pieces go below the floor, and only the newest windows stay", () => {
    let doc = accountedTo010();
    for (let i = 0; i < WEEKLY_PIECES / 2 + 10; i++) {
      const m = i * 2;
      doc = handIn(doc, `run-${i}`, NOW + (m + 1) * MIN, [
        [m, 0.1 + i * 0.001 + 0.0005],
        [m + 1, 0.1 + (i + 1) * 0.001],
      ])!;
    }
    const w = doc.weekly![0]!;
    expect(w.pieces.length).toBeLessThanOrEqual(WEEKLY_PIECES);
    expect(w.floor).toBeGreaterThan(0);
    expect(total(parts(doc))).toBeCloseTo(accounted(doc), 5);
    expect(readUsageRollup(JSON.parse(JSON.stringify(doc)))!.weekly).toEqual(doc.weekly);

    let weeks: UsageRollup | null = null;
    for (let k = 0; k < WEEKLY_WINDOWS + 1; k++) {
      const reset = RESET + k * 7 * DAY;
      const at = reset - DAY;
      const r = [reading(at, 0.1, reset)];
      weeks = addToRollup(weeks, `run-w${k}`, at + 1, [{ ...used, limits: r }], { ticket: "ENG-4", repo: null, waits: [], readings: r })!;
    }
    expect(weeks!.weekly!.map((one) => one.resetsAt)).toEqual(Array.from({ length: WEEKLY_WINDOWS }, (_, i) => RESET + (i + 1) * 7 * DAY));
  });

  it("puts a reading that names no reset in the window its time lies in, whichever run hands in first", () => {
    const NEXT = RESET + 7 * DAY;
    const before = 3 * 24 * 60; // RESET, in minutes after NOW
    for (const order of ["next first", "next last"] as const) {
      let doc = handIn(null, "run-a", NOW + 70 * MIN, [[0, 0.1], [60, 0.2]])!;
      const next = (d: UsageRollup) => handIn(d, "run-b", NOW + (before + 130) * MIN, [[before + 60, 0.05], [before + 120, 0.1]], NEXT)!;
      const late = (d: UsageRollup) => handIn(d, "run-c", NOW + (before - 5) * MIN, [[before - 20, 0.85], [before - 10, 0.9]], null)!;
      doc = order === "next first" ? late(next(doc)) : next(late(doc));
      const kept = readUsageRollup(JSON.parse(JSON.stringify(doc)))!;
      const top = (resetsAt: number) => Math.max(...kept.weekly!.find((w) => w.resetsAt === resetsAt)!.pieces.map((p) => p.hi));
      expect([order, top(RESET)]).toEqual([order, 0.9]);
      expect([order, top(NEXT)]).toEqual([order, 0.1]);
    }
  });
});

describe("an allowance renewed within its week", () => {
  // The shape production showed, in made-up numbers: the share rises to 0.97, a run reads 0.03
  // fourteen minutes later with the same reset, then it rises again.
  const H = 60; // minutes
  const shape = (): UsageRollup => {
    let doc = handIn(null, "run-1", NOW - 60 * H, [[-62 * H, 0.3], [-61 * H, 0.5]])!;
    doc = handIn(doc, "run-2", NOW - 40 * H, [[-42 * H, 0.6], [-41 * H, 0.97]])!;
    doc = handIn(doc, "run-3", NOW - 39 * H, [[-41 * H + 14, 0.03], [-40 * H, 0.2]])!;
    doc = handIn(doc, "run-4", NOW - 2 * H, [[-4 * H, 0.25], [-3 * H, 0.6]])!;
    return doc;
  };

  it("starts a new allowance for the same reset at the fall, and every day sums what rose in each", () => {
    const notes: string[] = [];
    const doc = shape();
    expect(doc.weekly!.map((w) => [w.resetsAt, w.begins ?? null, w.pieces.at(-1)!.hi])).toEqual([
      [RESET, null, 0.97],
      [RESET, NOW + (-41 * H + 14) * MIN, 0.6],
    ]);
    expect(doc.renewals).toEqual([NOW + (-41 * H + 14) * MIN]);
    expect(notes).toEqual([]);
    expectWellFormed(doc);
    // Each point of share counted once in each allowance: 0.97 + 0.6.
    expect(total(parts(doc))).toBeCloseTo(1.57, 6);
    expect(accounted(doc)).toBeCloseTo(1.57, 6);
    // The renewed allowance's first gap (0 to 0.03): no run went across, none was open: outside.
    const second = doc.weekly![1]!;
    expect(second.pieces[0]).toMatchObject({ lo: 0, hi: 0.03, kind: "outside" });
    expect(second.pieces.filter((p) => p.kind === "autopilot").reduce((a, p) => a + p.hi - p.lo, 0)).toBeCloseTo(0.17 + 0.35, 6);
    // Kept and read back as it is.
    expect(readUsageRollup(JSON.parse(JSON.stringify(doc)))!.weekly).toEqual(doc.weekly);
    expect(readUsageRollup(JSON.parse(JSON.stringify(doc)))!.renewals).toEqual(doc.renewals);
  });

  it("splits one run's own points at a fall, and its first gap in the new allowance is Autopilot's", () => {
    let doc = handIn(null, "run-1", NOW - 60 * H, [[-62 * H, 0.3], [-61 * H, 0.5]])!;
    // Opened before the fall, spanning it.
    doc = open(doc, "run-span", -43 * H);
    doc = open(doc, "run-other", -42 * H);
    doc = handIn(doc, "run-span", NOW - 39 * H, [[-42 * H, 0.9], [-41 * H, 0.97], [-41 * H + 14, 0.04], [-40 * H, 0.1]])!;
    const [first, second] = doc.weekly!;
    expect(first!.pieces.at(-1)!.hi).toBe(0.97);
    // Its gap and its span, joined: all of the new allowance so far is the run's.
    expect(second!.pieces).toMatchObject([{ lo: 0, hi: 0.1, kind: "autopilot" }]);
    // The overlapping run hands in after: its points go to the allowance each lies in.
    doc = handIn(doc, "run-other", NOW - 39 * H, [[-42 * H + 30, 0.93], [-41 * H + 30, 0.06], [-40 * H + 30, 0.12]])!;
    expect(doc.weekly).toHaveLength(2);
    expect(doc.renewals).toHaveLength(1);
    expect(doc.weekly![1]!.pieces.at(-1)).toMatchObject({ hi: 0.12, kind: "autopilot" });
    expect(total(parts(doc))).toBeCloseTo(accounted(doc), 6);
    expectWellFormed(doc);
  });

  it("keeps an older run handed in after the renewal is known inside the allowance its time lies in", () => {
    let doc = handIn(null, "run-1", NOW - 60 * H, [[-62 * H, 0.3], [-61 * H, 0.97]])!;
    doc = handIn(doc, "run-3", NOW - 39 * H, [[-41 * H, 0.03], [-40 * H, 0.2]])!;
    const before = structuredClone(doc.weekly);
    doc = handIn(doc, "run-old", NOW - 30 * H, [[-61 * H - 30, 0.6], [-61 * H - 10, 0.7]])!;
    expect(doc.weekly!.map((w) => w.begins ?? null)).toEqual(before!.map((w) => w.begins ?? null));
    expect(doc.renewals).toHaveLength(1);
    expect(doc.weekly![0]!.pieces.at(-1)!.hi).toBe(0.97);
    expect(total(parts(doc))).toBeCloseTo(0.97 + 0.2, 6);
  });

  it("takes two renewals in one week, and a dip within the tolerance as none", () => {
    let doc = handIn(null, "run-1", NOW - 80 * H, [[-82 * H, 0.3], [-81 * H, 0.8]])!;
    doc = handIn(doc, "run-2", NOW - 60 * H, [[-62 * H, 0.05], [-61 * H, 0.9]])!;
    doc = handIn(doc, "run-3", NOW - 40 * H, [[-42 * H, 0.1], [-41 * H, 0.4]])!;
    expect(doc.weekly!.filter((w) => w.resetsAt === RESET)).toHaveLength(3);
    expect(doc.renewals).toEqual([NOW - 62 * H * MIN, NOW - 42 * H * MIN]);
    expect(total(parts(doc))).toBeCloseTo(0.8 + 0.9 + 0.4, 6);
    // A dip of less than the tolerance: the same allowance.
    let dip = handIn(null, "run-1", NOW - 60 * H, [[-62 * H, 0.3], [-61 * H, 0.5]])!;
    dip = handIn(dip, "run-2", NOW - 40 * H, [[-41 * H, 0.5 - RENEWAL_FALL / 2], [-40 * H, 0.55]])!;
    expect(dip.weekly).toHaveLength(1);
    expect(dip.renewals).toBeUndefined();
    expect(total(parts(dip))).toBeCloseTo(0.55, 6);
  });

  it("leaves out a renewal learned backwards, with a note", () => {
    const notes: string[] = [];
    let doc = handIn(null, "run-3", NOW - 39 * H, [[-41 * H, 0.03], [-40 * H, 0.2]])!;
    doc = handIn(doc, "run-1", NOW - 30 * H, [[-62 * H, 0.3], [-61 * H, 0.97]], RESET, notes)!;
    expect(notes.join(" ")).toContain("renewal learned backwards");
    expect(doc.weekly).toHaveLength(1);
    expect(total(parts(doc))).toBeCloseTo(0.2, 6);
  });

  it("shows this week's newest allowance, its pace from when it began, and the renewals in the period", () => {
    const doc = shape();
    const page = usagePage(doc, NOW, 7);
    const renewedAt = NOW + (-41 * H + 14) * MIN;
    expect(page.renewed).toEqual([renewedAt]);
    expect(page.week).toMatchObject({ resetsAt: RESET, renewedAt, latest: { share: 0.6 } });
    expect(page.week!.pieces[0]).toMatchObject({ lo: 0, hi: 0.03 });
    // 0.6 in the 38 hours since it began: at that pace it is used up before the reset.
    const rate = 0.6 / (NOW - 3 * H * MIN - renewedAt);
    expect(page.week!.reachesAt).toBeCloseTo(renewedAt + 1 / rate, -1);
    expect(page.limit.autopilot + page.limit.outside + page.limit.unclear).toBeCloseTo(1.57, 6);
    expect(usagePage(handIn(null, "run-1", NOW - 60 * H, [[-62 * H, 0.3]])!, NOW, 7).week!.renewedAt).toBeNull();
  });

  it("draws the week from a live reading that shows a renewal the ledger has not learned, and writes nothing", () => {
    let doc = handIn(null, "run-1", NOW - 60 * H, [[-62 * H, 0.3], [-61 * H, 0.5]])!;
    doc = handIn(doc, "run-2", NOW - 40 * H, [[-42 * H, 0.6], [-41 * H, 0.97]])!;
    const before = JSON.stringify(doc);
    const at = NOW - 10 * MIN;
    const page = usagePage(doc, NOW, 7, reading(at, 0.04));
    expect(page.week).toMatchObject({ resetsAt: RESET, renewedAt: at, pieces: [{ lo: 0, hi: 0.04, kind: "unclear", at }], latest: { at, share: 0.04 }, reachesAt: null });
    expect(page.renewed).toEqual([at]);
    expect(JSON.stringify(doc)).toBe(before);
    // A share of 0: no piece.
    expect(usagePage(doc, NOW, 7, reading(at, 0)).week!.pieces).toEqual([]);
    // Within the tolerance below the top: nothing changes.
    const plain = usagePage(doc, NOW, 7);
    const dip = usagePage(doc, NOW, 7, reading(at, 0.97 - RENEWAL_FALL / 2));
    expect(dip.week).toEqual(plain.week);
    expect(dip.renewed).toEqual([]);
    // Once the run hands in, the ledger agrees.
    const learned = handIn(doc, "run-3", NOW - 5 * MIN, [[-10, 0.04]])!;
    const after = usagePage(learned, NOW, 7, reading(at, 0.04));
    expect(after.renewed).toEqual([at]);
    expect(after.week).toMatchObject({ renewedAt: at, latest: { at, share: 0.04 } });
  });
});


describe("runs handed in out of order", () => {
  // Made-up numbers in production's shape: a week whose readings begin days after it did, the next
  // week's first runs, and two overlapping live runs a day later.
  const RA = NOW - 2 * DAY; // the first window resets
  const RB = RA + 7 * DAY;
  type Run = { runId: string; reset: number; points: [number, number][] };
  const at = (days: number, hours = 0) => RA - 7 * DAY + days * DAY + hours * HOUR; // from the first window's start
  const runs: Run[] = [
    { runId: "fill-1", reset: RA, points: [[at(2), 0.36], [at(2, 1), 0.4]] },
    { runId: "fill-2", reset: RA, points: [[at(4), 0.5], [at(4, 2), 0.6]] },
    { runId: "fill-3", reset: RB, points: [[at(7, 2), 0.05], [at(7, 3), 0.1]] },
    { runId: "fill-4", reset: RB, points: [[at(7, 5), 0.12], [at(7, 6), 0.2]] },
    { runId: "live-2", reset: RB, points: [[at(8, 1), 0.32], [at(8, 2), 0.4]] },
    { runId: "live-1", reset: RB, points: [[at(8), 0.3], [at(8, 3), 0.44]] },
  ];
  const readingsOf = (run: Run) => run.points.map(([t, share]) => reading(t, share, run.reset));
  const lastAt = (run: Run) => Math.max(...run.points.map(([t]) => t));
  const handInAll = (order: Run[], doc: UsageRollup | null = null) => {
    for (const run of order) {
      const r = readingsOf(run);
      doc = addToRollup(doc, run.runId, lastAt(run), [{ ...used, limits: r }], { ticket: "ENG-1", repo: null, waits: [], readings: r }, undefined, NOW)!;
    }
    return doc!;
  };
  const inTime = [...runs].sort((a, b) => lastAt(a) - lastAt(b));
  // The deploy: the live runs first, then the fill, oldest first.
  const deploy = [...runs.filter((r) => r.runId.startsWith("live")), ...inTime.filter((r) => r.runId.startsWith("fill"))];
  const limits = (doc: UsageRollup) => doc.days.filter((d) => d.limit).map((d) => [d.day, d.limit]);

  it("gives the same ledger and day sums in the deploy's order as in time order", () => {
    const timed = handInAll(inTime);
    const deployed = handInAll(deploy);
    expect(deployed.weekly).toEqual(timed.weekly);
    expect(limits(deployed)).toEqual(limits(timed));
    expect(deployed.cutsSince).toBe(timed.cutsSince);
    expect(deployed.cutsSince).toBe(new Date(lastAt(runs[0]!)).toISOString());
    expect(deployed.ledgerFrom).toBe(at(2));
    // Before recording began: not told apart, kept, in both orders.
    const first = deployed.weekly!.find((w) => w.resetsAt === RA)!;
    expect(first.pieces[0]).toMatchObject({ lo: 0, hi: 0.36, kind: "unclear", kept: true });
    // The next week's first gap: readings were held before it, and no run was going: outside.
    const next = deployed.weekly!.find((w) => w.resetsAt === RB)!;
    expect(next.pieces[0]).toMatchObject({ lo: 0, hi: 0.05, kind: "outside", at: at(7, 2) });
    // Its rise on its first day counts on that day, not on the live runs' day.
    expect(limits(deployed)).toEqual(limits(timed));
    expect(total(parts(deployed))).toBeCloseTo(0.6 + 0.44, 6);
    expectWellFormed(deployed);
  });

  it("dates a part a run claims, and the gap below its reading, by its readings", () => {
    let doc = handIn(null, "later", NOW + 2 * DAY, [[2 * 24 * 60, 0.4]])!;
    expect(doc.days.map((d) => [d.day, d.limit])).toEqual([[new Date(NOW + 2 * DAY).toISOString().slice(0, 10), { autopilot: 0, outside: 0, unclear: 0.4 }]]);
    doc = handIn(doc, "earlier", NOW + 1 * DAY, [[24 * 60, 0.1], [24 * 60 + 60, 0.2]])!;
    const day1 = new Date(NOW + DAY).toISOString().slice(0, 10);
    const day2 = new Date(NOW + 2 * DAY).toISOString().slice(0, 10);
    expect(Object.fromEntries(doc.days.filter((d) => d.limit).map((d) => [d.day, d.limit]))).toEqual({
      [day1]: { autopilot: 0.1, outside: 0, unclear: 0.1 },
      [day2]: { autopilot: 0, outside: 0, unclear: 0.2 },
    });
    // The pieces' times rise with their shares.
    const pieces = doc.weekly![0]!.pieces;
    expect(pieces.map((p) => p.at)).toEqual([...pieces.map((p) => p.at)].sort((a, b) => a - b));
  });

  it("rebuilds a ledger kept in the deploy's order, once, as time order gives it, leaving open runs open", () => {
    const timed = handInAll(inTime);
    // As production keeps it: written before this version, its pieces dated wrong.
    const kept = structuredClone(handInAll(deploy));
    delete kept.ledgerVersion;
    delete kept.ledgerFrom;
    for (const w of kept.weekly!) for (const p of w.pieces) p.at = at(8);
    kept.cutsSince = new Date(at(8, 3)).toISOString();
    const withOpen = runOpened(kept, "still-going", at(8, 4))!;
    const readings = [...runs.flatMap((run) => readingsOf(run).map((r) => ({ ...r, runId: run.runId }))), { ...reading(at(8, 5), 0.5, RB), runId: "still-going" }];
    const rebuilt = rebuiltLedger(withOpen, readings, NOW)!;
    expect(rebuilt.ledgerVersion).toBe(LEDGER_VERSION);
    expect(rebuilt.weekly).toEqual(timed.weekly);
    expect(limits(rebuilt)).toEqual(limits(timed));
    expect(rebuilt.cutsSince).toBe(timed.cutsSince);
    expect(rebuilt.open?.map((one) => one.runId)).toEqual(["still-going"]);
    // Cost and runs untouched.
    expect(rebuilt.days.map((d) => [d.day, d.models, d.runs])).toEqual(withOpen.days.map((d) => [d.day, d.models, d.runs]));
    expect(rebuiltLedger(rebuilt, readings, NOW)).toBeNull();
    expect(readUsageRollup(JSON.parse(JSON.stringify(rebuilt)))).toEqual(rebuilt);
  });
});
