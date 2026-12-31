import type { LimitReading } from "./plan-limit";

/**
 * The Claude plan's weekly window, accounted in its own share (the daily roll-up, usage-rollup.ts).
 *
 * Within one allowance of a weekly window the share only rises. So two stretches of time overlap
 * exactly when their stretches of share do, and a stretch of share is as long as the rise in it.
 *
 * The plan may renew its allowance within a week, keeping the reset (seen in production: 0.99,
 * then 0.04 fourteen minutes later with the same reset). A fall is a renewal: a point below its
 * allowance's top by more than RENEWAL_FALL, later than the piece at that top. The point starts a
 * new allowance of the same reset, kept as an entry of its own with when it began (`begins`); a
 * fall within one run's own points splits them the same way. Every point goes to the allowance its
 * time lies in, or to the next one when it shows a fall against that. The ledger does not guess
 * why the allowance was renewed. A point earlier than the top of its allowance and higher than it
 * (a renewal learned backwards: not seen with runs handed in in order) is left out, with a note. The roll-up
 * keeps, for each window, which stretches of its share are accounted and as what: Autopilot's
 * (a run's own readings cover it), outside use (no run of Autopilot's went then) or unclear
 * (one may have). Every point of share is counted once by construction, and nothing is shared
 * out by time.
 *
 * As a run hands in its weekly readings, oldest first, window by window:
 * 1. the gap between the window's top and its first reading becomes a new piece: Autopilot's when
 *    the run went across the reset; unclear and kept when a lost run went then; unclear when
 *    another open run started before it; unclear and kept for the first window the document ever
 *    held (what was used before recording began is not known); else outside;
 * 2. its own span, from its first reading to its last, is Autopilot's: new pieces above the top,
 *    and whatever lay there already turned Autopilot's;
 * 3. then, with the run out of the open list, every unclear piece that is not kept and that no
 *    open run started before becomes outside.
 * A run that stops without handing in (or ages out of the open list) is lost: the unclear pieces
 * of its time stay unclear for good, unless it hands in after all (then they settle as above,
 * unless another lost run's time keeps them).
 *
 * The day sums (RollupDay.limit) move with the pieces: a new piece adds its length to the day of
 * its `at` and its kind; a piece that changes kind moves its length on that same day.
 *
 * Runs hand in out of order (overlapping runs every day; a fill of the past after live runs), and
 * the ledger comes out as it would in time order:
 * - every point a run read closes all share below it by its time: a piece below it dated later is
 *   split at the point and its lower part dated then, its length moved to that day (closeBy). So a
 *   piece's `at` never falls as its share rises;
 * - a window's first gap is not told apart, and kept so (`early`), when the window began before the
 *   earliest reading the ledger holds (`from`): what was used before recording began is not known.
 *   When an earlier reading comes later, such a gap of a window that began after it is no longer
 *   before recording: it is unclear, and settles as any other.
 *
 * Bounded: WEEKLY_WINDOWS windows, WEEKLY_PIECES pieces each (the lowest go below the floor, still
 * counted in the days), LOST_RUNS lost runs. Shares are rounded to 6 places.
 */

export type WeeklyKind = "autopilot" | "outside" | "unclear";

export interface WeeklyPiece {
  lo: number;
  hi: number;
  kind: WeeklyKind;
  /** Epoch ms of the reading that closed the piece (its upper end): it gives the piece its day. */
  at: number;
  /** An unclear piece that stays unclear. */
  kept?: true;
  /** Kept unclear because its window began before recording did. */
  early?: true;
}

export interface WeeklyWindow {
  /** Epoch ms. */
  resetsAt: number;
  /** Epoch ms: when a renewed allowance of this reset began (its first point after the fall). Absent: the week's first. */
  begins?: number;
  /** Below it the window is accounted and no longer kept piece by piece. */
  floor: number;
  /** Sorted, touching, from the floor up. */
  pieces: WeeklyPiece[];
}

export interface LostRun {
  runId: string;
  from: number;
  to: number;
}

/** What the ledger reads and changes in the roll-up document. */
export interface LedgerState {
  weekly: WeeklyWindow[];
  lost: LostRun[];
  open: { runId: string; at: number }[];
  /** When an allowance was renewed within its week, epoch ms, oldest first: at most RENEWALS. */
  renewals: number[];
  /** The earliest weekly reading the ledger has taken, epoch ms. Null: none yet, or not kept. */
  from: number | null;
  /** Adds `amount` (may be below zero) of `kind` to the day of `at`. The roll-up keeps the days. */
  addToDay(at: number, kind: WeeklyKind, amount: number): void;
}

/** Allowances kept: a week renewed more than once, and the weeks around it. */
export const WEEKLY_WINDOWS = 8;
/** Renewals kept, for the page's period: they outlive the allowances. */
export const RENEWALS = 20;
/**
 * A point this far below its allowance's top, later than the top, is a renewal. Shares are read
 * from the plan as whole percents or finer, and a plan's own reading never falls within an
 * allowance; a dip of a point or two is taken as rounding between two readings, not as a renewal.
 */
export const RENEWAL_FALL = 0.02;
export const WEEKLY_PIECES = 400;
export const LOST_RUNS = 50;
/** The weekly window's name in a reading. */
export const WEEKLY_NAME = "seven_day";
const WEEK_MS = 7 * 86_400_000;
/** Two resets within this are the same reset. */
const SAME_RESET_MS = 60 * 60_000;
/** A new window is taken when its reset is at least this after the newest. */
const NEXT_WINDOW_MS = 6 * 86_400_000;

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface Point {
  at: number;
  share: number;
}

const topOf = (w: WeeklyWindow) => (w.pieces.length > 0 ? w.pieces[w.pieces.length - 1]!.hi : w.floor);
const startOf = (w: WeeklyWindow) => w.begins ?? w.resetsAt - WEEK_MS;
/** When the allowance's top was read: its last piece's time, else its start. */
const topAtOf = (w: WeeklyWindow) => (w.pieces.length > 0 ? w.pieces[w.pieces.length - 1]!.at : startOf(w));
/** Allowances in order: by reset, then by when each began. */
const inOrder = (a: WeeklyWindow, b: WeeklyWindow) => a.resetsAt - b.resetsAt || (a.begins ?? 0) - (b.begins ?? 0);

/** A piece's time: from the piece below's `at` (or the window's start) to its own `at`. */
function timeOf(w: WeeklyWindow, index: number): [number, number] {
  const below = index > 0 ? w.pieces[index - 1]!.at : startOf(w);
  const piece = w.pieces[index]!;
  return [Math.min(below, piece.at), piece.at];
}

const overlaps = (a: [number, number], b: [number, number]) => a[0] < b[1] && b[0] < a[1];

function addPiece(state: LedgerState, w: WeeklyWindow, piece: WeeklyPiece): void {
  if (piece.hi - piece.lo <= 0) return;
  w.pieces.push(piece);
  state.addToDay(piece.at, piece.kind, piece.hi - piece.lo);
}

function changeKind(state: LedgerState, piece: WeeklyPiece, kind: WeeklyKind): void {
  if (piece.kind === kind) return;
  const length = piece.hi - piece.lo;
  state.addToDay(piece.at, piece.kind, -length);
  state.addToDay(piece.at, kind, length);
  piece.kind = kind;
  delete piece.kept;
  delete piece.early;
}

/** Dates a piece earlier, its length moved to that day. */
function moveTo(state: LedgerState, piece: WeeklyPiece, at: number): void {
  const length = piece.hi - piece.lo;
  state.addToDay(piece.at, piece.kind, -length);
  state.addToDay(at, piece.kind, length);
  piece.at = at;
}

/**
 * A point read `share` at `at`: all share below it was used by then. A piece below it dated later
 * (accounted from a later reading before this one came) is split at the point, and its lower part
 * dated `at`.
 */
function closeBy(state: LedgerState, w: WeeklyWindow, share: number, at: number): void {
  const pieces: WeeklyPiece[] = [];
  for (const piece of w.pieces) {
    if (piece.lo >= share || piece.at <= at) {
      pieces.push(piece);
      continue;
    }
    if (piece.hi > share) {
      const below: WeeklyPiece = { ...piece, hi: share };
      const above: WeeklyPiece = { ...piece, lo: share };
      // The split piece's length was on its day whole: the lower part moves.
      moveTo(state, below, at);
      pieces.push(below, above);
    } else {
      moveTo(state, piece, at);
      pieces.push(piece);
    }
  }
  w.pieces = pieces;
}

/** Turns [lo, hi] of the window's pieces Autopilot's, splitting pieces at the ends. */
function claim(state: LedgerState, w: WeeklyWindow, lo: number, hi: number): void {
  const pieces: WeeklyPiece[] = [];
  for (const piece of w.pieces) {
    if (piece.hi <= lo || piece.lo >= hi || piece.kind === "autopilot") {
      pieces.push(piece);
      continue;
    }
    const cuts = [piece.lo, Math.max(piece.lo, lo), Math.min(piece.hi, hi), piece.hi];
    for (let i = 0; i < 3; i++) {
      if (cuts[i + 1]! - cuts[i]! <= 0) continue;
      const part: WeeklyPiece = { ...piece, lo: cuts[i]!, hi: cuts[i + 1]! };
      if (i === 1) changeKind(state, part, "autopilot");
      pieces.push(part);
    }
  }
  w.pieces = pieces;
}

/** Joins touching pieces of the same kind, kept and day; keeps the bound, the lowest going below the floor. */
function tidy(w: WeeklyWindow): void {
  const joined: WeeklyPiece[] = [];
  for (const piece of w.pieces) {
    const last = joined[joined.length - 1];
    if (last && last.kind === piece.kind && last.kept === piece.kept && last.early === piece.early && dayOf(last.at) === dayOf(piece.at) && Math.abs(last.hi - piece.lo) < 1e-9) {
      last.hi = piece.hi;
      last.at = Math.max(last.at, piece.at);
    } else joined.push({ ...piece });
  }
  while (joined.length > WEEKLY_PIECES) w.floor = joined.shift()!.hi;
  w.pieces = joined.map((one) => ({ ...one, lo: round(one.lo), hi: round(one.hi) }));
  w.floor = round(w.floor);
}

/** Unclear pieces that nothing keeps unclear any more become outside use. */
export function settle(state: LedgerState): void {
  for (const w of state.weekly) {
    for (const piece of w.pieces) {
      if (piece.kind !== "unclear" || piece.kept) continue;
      if (state.open.some((one) => one.at < piece.at)) continue;
      changeKind(state, piece, "outside");
    }
    tidy(w);
  }
}

/** A run that stopped without handing in, or aged out of the open list: lost from `from` to `to`. */
export function loseRun(state: LedgerState, runId: string, from: number, to: number): void {
  state.open = state.open.filter((one) => one.runId !== runId);
  if (!state.lost.some((one) => one.runId === runId)) state.lost = [...state.lost, { runId, from, to }].slice(-LOST_RUNS);
  for (const w of state.weekly) {
    w.pieces.forEach((piece, index) => {
      if (piece.kind === "unclear" && overlaps(timeOf(w, index), [from, to])) piece.kept = true;
    });
  }
  settle(state);
}

/** The weekly points of a run's readings, allowance by allowance, and why any were left out. */
interface Grouped {
  groups: { window: WeeklyWindow; isNew: boolean; renewed: boolean; points: Point[] }[];
  why: string | null;
}

function groupReadings(state: LedgerState, runId: string, readings: readonly LimitReading[]): Grouped {
  const raw = readings
    .flatMap((one) => {
      const w = one.windows.find((each) => each.name === WEEKLY_NAME);
      return w && w.share !== null ? [{ at: one.at, share: w.share, resetsAt: w.resetsAt }] : [];
    })
    .sort((a, b) => a.at - b.at);
  const windows = [...state.weekly];
  const isNew = new Set<WeeklyWindow>();
  const renewed = new Set<WeeklyWindow>();
  const byWindow = new Map<WeeklyWindow, Point[]>();
  // Each allowance's top as this run's points so far leave it, and when it was read.
  const tops = new Map<WeeklyWindow, Point>();
  const topIn = (w: WeeklyWindow): Point => tops.get(w) ?? { share: topOf(w), at: topAtOf(w) };
  let why: string | null = null;
  for (const point of raw) {
    let reset: number;
    if (point.resetsAt === null) {
      // The reset the reading's time lies in: the earliest after it, whose week began by then.
      const found = [...windows].sort(inOrder).find((w) => w.resetsAt > point.at && w.resetsAt - WEEK_MS <= point.at);
      if (!found) continue;
      reset = found.resetsAt;
    } else {
      const found = windows.find((w) => Math.abs(w.resetsAt - point.resetsAt!) <= SAME_RESET_MS);
      if (found) reset = found.resetsAt;
      else {
        const resets = windows.map((w) => w.resetsAt);
        const newest = resets.length > 0 ? Math.max(...resets) : null;
        const oldest = resets.length > 0 ? Math.min(...resets) : null;
        const apart = resets.every((r) => Math.abs(r - point.resetsAt!) >= NEXT_WINDOW_MS);
        const moved = newest !== null && point.resetsAt > newest && point.at >= newest;
        if (!apart && !moved) {
          why = "the weekly window's reset moved: the plan reports no fixed weekly window";
          continue;
        }
        // A window older than every kept one, with the bound reached, fell out: it is not counted again.
        if (oldest !== null && point.resetsAt < oldest && new Set(resets).size >= WEEKLY_WINDOWS) continue;
        const w: WeeklyWindow = { resetsAt: point.resetsAt, floor: 0, pieces: [] };
        windows.push(w);
        isNew.add(w);
        reset = w.resetsAt;
      }
    }
    // The allowances of the reset, in order; the point's is the last begun by its time.
    const allowances = windows.filter((w) => w.resetsAt === reset).sort(inOrder);
    let index = allowances.reduce((found, w, i) => ((w.begins ?? -Infinity) <= point.at ? i : found), 0);
    let window = allowances[index]!;
    const top = topIn(window);
    if (point.share < top.share - RENEWAL_FALL && point.at > top.at) {
      // A renewal: the point is the next allowance's, begun by its time at the latest.
      index += 1;
      let next = allowances[index];
      if (!next) {
        next = { resetsAt: reset, begins: point.at, floor: 0, pieces: [] };
        windows.push(next);
        isNew.add(next);
        renewed.add(next);
        state.renewals = [...state.renewals, point.at].sort((a, b) => a - b).slice(-RENEWALS);
      } else if (next.begins !== undefined && point.at < next.begins) {
        const was = next.begins;
        next.begins = point.at;
        state.renewals = state.renewals.map((at) => (at === was ? point.at : at)).sort((a, b) => a - b);
      }
      window = next;
    } else if (point.share > top.share + RENEWAL_FALL && point.at < top.at && (window.pieces.length > 0 || tops.has(window))) {
      why = "a reading earlier and higher than the weekly window's top was left out: a renewal learned backwards";
      continue;
    }
    const points = byWindow.get(window) ?? [];
    points.push({ at: point.at, share: point.share });
    byWindow.set(window, points);
    const now = topIn(window);
    if (point.share >= now.share) tops.set(window, { share: point.share, at: point.at });
  }
  const groups = [...byWindow.entries()]
    .sort((a, b) => inOrder(a[0], b[0]))
    .map(([window, points]) => {
      // Within an allowance a dip within RENEWAL_FALL is taken as the reading before.
      let high = 0;
      return { window, isNew: isNew.has(window), renewed: renewed.has(window) || window.begins !== undefined, points: points.map((p) => ({ at: p.at, share: (high = Math.max(high, p.share)) })) };
    });
  return { groups, why };
}

/**
 * A run hands in its readings: its gaps and spans are accounted, it leaves the open list (and the
 * lost one), and what it made unclear settles. Gives why some or all were not split, when so.
 */
export function accountRun(state: LedgerState, runId: string, readings: readonly LimitReading[]): string | null {
  const grouped = groupReadings(state, runId, readings);
  // The earliest reading the ledger holds, with this run's.
  const earliest = Math.min(...grouped.groups.flatMap((one) => one.points.map((p) => p.at)));
  if (Number.isFinite(earliest) && (state.from === null || earliest < state.from)) {
    state.from = earliest;
    // A gap kept as before recording, of a window that began after this earlier reading, was not.
    for (const w of state.weekly) {
      if (startOf(w) < earliest) continue;
      w.pieces.forEach((piece, index) => {
        if (!piece.early) return;
        delete piece.early;
        if (!state.lost.some((one) => overlaps(timeOf(w, index), [one.from, one.to]))) delete piece.kept;
      });
    }
  }
  for (const [g, { window: w, isNew, renewed, points }] of grouped.groups.entries()) {
    if (isNew) {
      state.weekly = [...state.weekly, w].sort(inOrder).slice(-WEEKLY_WINDOWS);
      if (!state.weekly.includes(w)) continue;
    }
    const first = points[0]!;
    let top = topOf(w);
    // 1. The gap below its first reading.
    if (first.share > top) {
      const from = w.pieces.length > 0 ? w.pieces[w.pieces.length - 1]!.at : startOf(w);
      const time: [number, number] = [Math.min(from, first.at), first.at];
      let piece: WeeklyPiece;
      if (g > 0) piece = { lo: top, hi: first.share, kind: "autopilot", at: first.at };
      // The window began before the earliest reading held: what was used before recording began is not known.
      else if (!renewed && w.pieces.length === 0 && w.floor === 0 && state.from !== null && startOf(w) < state.from)
        piece = { lo: top, hi: first.share, kind: "unclear", at: first.at, kept: true, early: true };
      else if (state.lost.some((one) => overlaps(time, [one.from, one.to]))) piece = { lo: top, hi: first.share, kind: "unclear", at: first.at, kept: true };
      else if (state.open.some((one) => one.runId !== runId && one.at < first.at)) piece = { lo: top, hi: first.share, kind: "unclear", at: first.at };
      else piece = { lo: top, hi: first.share, kind: "outside", at: first.at };
      addPiece(state, w, piece);
      top = first.share;
    }
    // 2. Its own span: Autopilot's.
    for (let i = 1; i < points.length; i++) {
      const lo = points[i - 1]!.share;
      const hi = points[i]!.share;
      if (hi <= lo) continue;
      claim(state, w, Math.max(lo, w.floor), Math.min(hi, top));
      if (hi > top) {
        addPiece(state, w, { lo: Math.max(lo, top), hi, kind: "autopilot", at: points[i]!.at });
        top = hi;
      }
    }
    // 3. Each point closes the share below it by its time: what it claimed, and any gap below it.
    for (const point of points) closeBy(state, w, point.share, point.at);
    tidy(w);
  }
  // 4. Settle. A run lost before it handed in holds nothing unclear any more: what its time kept
  // stays kept only when another lost run's time, or the start before recording, keeps it.
  state.open = state.open.filter((one) => one.runId !== runId);
  const was = state.lost.find((one) => one.runId === runId);
  state.lost = state.lost.filter((one) => one.runId !== runId);
  if (was) {
    for (const w of state.weekly) {
      w.pieces.forEach((piece, index) => {
        if (piece.kind !== "unclear" || !piece.kept || piece.early) return;
        const time = timeOf(w, index);
        if (overlaps(time, [was.from, was.to]) && !state.lost.some((one) => overlaps(time, [one.from, one.to]))) delete piece.kept;
      });
    }
  }
  settle(state);
  return grouped.why;
}

/** The ledger's parts as kept, checked. Bad parts are left out. */
export function readWeekly(value: unknown): WeeklyWindow[] {
  if (!Array.isArray(value)) return [];
  const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return value
    .flatMap((w): WeeklyWindow[] => {
      if (typeof w !== "object" || w === null || !isNum((w as WeeklyWindow).resetsAt) || !isNum((w as WeeklyWindow).floor) || !Array.isArray((w as WeeklyWindow).pieces)) return [];
      const pieces = (w as WeeklyWindow).pieces.filter(
        (p): p is WeeklyPiece =>
          typeof p === "object" && p !== null && isNum(p.lo) && isNum(p.hi) && p.hi >= p.lo && isNum(p.at) && (p.kind === "autopilot" || p.kind === "outside" || p.kind === "unclear"),
      );
      const begins = (w as WeeklyWindow).begins;
      return [{ resetsAt: w.resetsAt, ...(isNum(begins) ? { begins } : {}), floor: w.floor, pieces: pieces.slice(-WEEKLY_PIECES).map((p) => ({ lo: p.lo, hi: p.hi, kind: p.kind, at: p.at, ...(p.kept === true ? { kept: true as const } : {}), ...(p.kept === true && p.early === true ? { early: true as const } : {}) })) }];
    })
    .sort(inOrder)
    .slice(-WEEKLY_WINDOWS);
}

/** The renewals as kept, checked: oldest first, at most RENEWALS. */
export function readRenewals(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((one): one is number => typeof one === "number" && Number.isFinite(one) && one > 0).sort((a, b) => a - b).slice(-RENEWALS);
}

export function readLost(value: unknown): LostRun[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (one): one is LostRun =>
        typeof one === "object" && one !== null && typeof one.runId === "string" && /^[\w-]{1,64}$/.test(one.runId) && Number.isFinite(one.from) && Number.isFinite(one.to),
    )
    .map((one) => ({ runId: one.runId, from: one.from, to: one.to }))
    .slice(-LOST_RUNS);
}
