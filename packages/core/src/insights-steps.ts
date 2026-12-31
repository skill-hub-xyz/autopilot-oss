import type { AskKind } from "./ask";
import { STEP_TAGS, type EventKind, type ReviewVerdict, type StepTag } from "./events";

/**
 * A run's steps, for Insights: who had the ball during each stretch of the run, folded from the
 * run's own events (events.ts). One fold, used in two places: the worker folds the events it
 * printed and hands the steps in with its result, and the fill of the past folds a run's events
 * read back from the log group. So a filled run and a recorded run read the same.
 *
 * Stretches cover the run from its first event to its end, one after another, without overlap:
 * - `codex`: Codex reviewing the plan (`role` "plan") or the pull request ("code"), with its round
 *   and verdict when it gave one.
 * - `checks`: the run waiting for the checks on its pull request.
 * - `person`: a question or the plan waiting on a person (`turn`), from the ask to the answer, with
 *   who answered. One left open as the run ended has `to` null: its answer, which may come after
 *   the run, is kept on the run's record by the control function (run-record.ts, `answers`).
 *   An answer Autopilot gave by itself (`auto`, Settings, Runs) makes it no person's turn: its
 *   seconds are Claude's.
 * - `limit`: a wait on the Claude plan's usage limit. It cuts into whatever stretch it falls in:
 *   a wait inside a review is not Codex's time.
 * - `claude`: everything else of the run: Claude Code working, and the worker's own steps.
 * Markers (`from` only): the pull request opened; tests that failed on the change before it, and
 * were fixed or left; checks that failed, a fix of them pushed, checks passed, checks left.
 *
 * Events are taken in the order of their number (their time when it is missing), up to the first
 * `end`. A gap in the numbers is a line lost: the fold goes on without it. A stretch whose end was
 * lost ends at the next stretch's start or at the run's end: a review or the checks left open end
 * as the next review, checks or person's turn begins. A wait on the limit left open ends at the
 * first event that shows work went on after it: a question or plan asked (Claude worked), Codex's
 * start, verdict or none, and every moment of the checks, the tests and the pull request. None of
 * these comes while a run waits on the limit, which nothing of the run's goes on beside but a
 * step's own wait. What may come then ends no wait: the wait's own note again (`limit_start`), a
 * person's answer or message (a person answers when they will, also while a merge beside the
 * session waits), and any event the fold does not know. Bounded: RUN_STEPS_MAX steps.
 *
 * Browser-safe.
 */

export const STRETCH_KINDS = ["claude", "codex", "checks", "person", "limit"] as const;
export type StretchKind = (typeof STRETCH_KINDS)[number];
export const MARK_KINDS = [
  "pr_opened",
  "tests_caught",
  "tests_fixed",
  "tests_left",
  "checks_failed",
  "check_fixed",
  "checks_passed",
  "checks_left",
] as const;
export type MarkKind = (typeof MARK_KINDS)[number];
export type StepKind = StretchKind | MarkKind;

export interface RunStep {
  k: StepKind;
  /** Epoch ms. */
  from: number;
  /** Epoch ms, for a stretch. Null: a person's turn still open as the run ended. Left out on a marker. */
  to?: number | null;
  /** Who answered, on a `person` stretch. */
  by?: string;
  /** Codex's verdict on a `codex` stretch; a plan approved or sent back on a `person` stretch. */
  verdict?: ReviewVerdict;
  /** A review's round, from 1. */
  round?: number;
  /** What Codex reviewed. */
  role?: "plan" | "code";
  /** What a person was asked: the plan or a question. */
  turn?: AskKind;
  askId?: string;
}

/** The most steps a run keeps: the first and the last half of them when it has more. */
export const RUN_STEPS_MAX = 200;

/** What the fold needs of an event: every RunEvent is one. */
export interface FoldEvent {
  seq?: number;
  /** ISO 8601. */
  ts: string;
  phase?: number;
  kind: EventKind;
  title: string;
  step?: StepTag;
  verdict?: ReviewVerdict;
  round?: number;
  by?: string;
  /** On an answer: Autopilot gave it by itself (Settings, Runs), so the wait was nobody's turn. */
  auto?: boolean;
  askId?: string;
  ask?: { askId: string; kind: AskKind };
}

export interface Folded {
  steps: RunStep[];
  /** Steps left out in the middle to keep RUN_STEPS_MAX. */
  cut: number;
  /** When the run opened its pull request. Null: it opened none, or the event was lost. */
  prOpenedAt: number | null;
  /** The waits on the plan's limit the events show, in order: for a run that handed in none. */
  limits: { from: number; to: number | null }[];
  /** Whether any event said something the fold knows besides the run's start and end. */
  known: boolean;
}

/**
 * Events from before the worker tagged them, told by their titles: every title the worker printed
 * for these moments since the log group's oldest runs (checked against the worker's history in
 * git). Frozen: new events carry `step`, so this table never grows, and it can go once the log
 * group holds no run from before the tags.
 */
export const PAST_TITLES: readonly (readonly [RegExp, StepTag])[] = [
  [/^Claude Code (sent|revised) its plan$/, "codex_start"],
  [/^Asked Codex to review (the pull request|the change|the change again)$/, "codex_start"],
  [/^Codex (did not review the plan|gave no verdict on the plan|did not review the change( again)?)$/, "codex_none"],
  [/^(Waiting for the checks|Looking for checks) on the pull request$/, "checks_start"],
  [/^Pushed fix \d+ of \d+$/, "check_fix"],
  [/^CI checks passed( after \d+ fix(es)?)?$/, "checks_pass"],
  [/^CI checks (failed|did not pass)$/, "checks_fail"],
  [/^(Could not read the checks|No check started on the pull request|Stopped waiting for the checks|.+ runs no checks on pull requests)$/, "checks_end"],
  [/^(The failed checks were not fixed|No time was left to fix the failed checks)$/, "checks_left"],
  [/^\d+ tests? fails? because of the change$/, "tests_fail"],
  [/^(No test fails because of the change|All tests passed)$/, "tests_pass"],
  [/^(The failed tests were not fixed|No time was left to fix the failed tests)$/, "tests_left"],
  [/^Waiting for the Claude plan's usage limit to reset$/, "limit_start"],
  [/^Carrying on: the usage limit has reset$/, "limit_end"],
  [/^Opened pull request #\d+$/, "pr_opened"],
];

/** An event's moment: its tag, or for an event from before the tags, its title's. */
export function tagOf(event: Pick<FoldEvent, "step" | "kind" | "title">): StepTag | null {
  if (event.step !== undefined) return (STEP_TAGS as readonly string[]).includes(event.step) ? event.step : null;
  if (event.kind !== "run" && event.kind !== "note") return null;
  return PAST_TITLES.find(([title]) => title.test(event.title))?.[1] ?? null;
}

/** A plan's answer, from its verdict, or for an event from before it, from its title. */
function planAnswer(event: FoldEvent): ReviewVerdict | undefined {
  if (event.verdict !== undefined) return event.verdict;
  if (/ approved the plan$/.test(event.title)) return "approved";
  if (/ asked for changes to the plan$/.test(event.title)) return "changes";
  return undefined;
}

interface Open {
  k: StretchKind;
  /** Where its present piece began. */
  since: number;
  /** Its pieces so far, as steps: given their facts at the end. */
  pieces: RunStep[];
  facts: Omit<RunStep, "k" | "from" | "to">;
  /** A person's turn still open as the run ended. */
  open?: boolean;
}

const timeOf = (event: FoldEvent): number => Date.parse(event.ts);

/** The events in order, up to the first end. */
function inOrder(events: readonly FoldEvent[]): FoldEvent[] {
  const sorted = events
    .filter((event) => Number.isFinite(timeOf(event)))
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const bySeq = a.event.seq !== undefined && b.event.seq !== undefined ? a.event.seq - b.event.seq : 0;
      return bySeq || timeOf(a.event) - timeOf(b.event) || a.index - b.index;
    })
    .map(({ event }) => event);
  const end = sorted.findIndex((event) => event.kind === "end");
  return end === -1 ? sorted : sorted.slice(0, end + 1);
}

export function foldSteps(events: readonly FoldEvent[]): Folded {
  const ordered = inOrder(events);
  const none: Folded = { steps: [], cut: 0, prOpenedAt: null, limits: [], known: false };
  const first = ordered[0];
  if (!first) return none;
  // Times never go back: an event out of order in time counts at the time already reached.
  let now = timeOf(first);
  const base: Open = { k: "claude", since: now, pieces: [], facts: {} };
  const stack: Open[] = [base];
  const marks: RunStep[] = [];
  const all: Open[] = [base];
  let known = false;
  let prOpenedAt: number | null = null;
  let caught = false;
  let checksFailed = false;
  let lastChecks: "pass" | "fail" | null = null;

  const top = () => stack[stack.length - 1]!;
  const piece = (one: Open, to: number) => {
    if (to > one.since) one.pieces.push({ k: one.k, from: one.since, to });
  };
  const open = (k: StretchKind, facts: Open["facts"] = {}) => {
    // A review or the checks whose end was lost end as the next of these begins: they never
    // resume under it. A limit cuts into what it falls in and gives it back.
    if (k !== "limit") {
      for (let i = stack.length - 1; i > 0; i--) {
        const one = stack[i]!;
        if (one.k === "codex" || one.k === "checks") close(one.k, {}, (other) => other === one);
      }
    }
    piece(top(), now);
    const one: Open = { k, since: now, pieces: [], facts };
    stack.push(one);
    all.push(one);
    return one;
  };
  /** Ends the newest open stretch of kind `k` that `match` takes. False when none is open. */
  const close = (k: StretchKind, facts: Open["facts"] = {}, match: (one: Open) => boolean = () => true): boolean => {
    for (let i = stack.length - 1; i > 0; i--) {
      const one = stack[i]!;
      if (one.k !== k || !match(one)) continue;
      // Only the top one has a piece going: one under it was cut by what came after it, which
      // goes on as it was. When the top one ends, the one under it resumes.
      const onTop = i === stack.length - 1;
      if (onTop) piece(one, now);
      one.facts = { ...one.facts, ...facts };
      stack.splice(i, 1);
      if (onTop) top().since = now;
      return true;
    }
    return false;
  };
  const mark = (k: MarkKind) => marks.push({ k, from: now });
  /** Work went on: a wait on the limit still open lost its end, and ends now. */
  const resumed = () => {
    while (close("limit"));
  };

  for (const event of ordered) {
    now = Math.max(now, timeOf(event));
    if (event.kind === "end") break;
    if (event.kind === "ask" && event.ask) {
      known = true;
      resumed();
      open("person", { turn: event.ask.kind, askId: event.ask.askId });
      continue;
    }
    if (event.kind === "answer" && event.askId !== undefined && event.auto === true) {
      // Autopilot answered by itself (Settings, Runs): nobody's turn, and no person's wait. The
      // seconds from the ask to the answer are Claude's, as if it had not asked.
      known = true;
      const asked = stack.find((one) => one.k === "person" && one.facts.askId === event.askId);
      if (asked) {
        asked.k = "claude";
        for (const one of asked.pieces) one.k = "claude";
        asked.facts = {};
        close("claude", {}, (one) => one === asked);
      }
      continue;
    }
    if (event.kind === "answer" && event.askId !== undefined) {
      known = true;
      const isPlan = stack.some((one) => one.k === "person" && one.facts.askId === event.askId && one.facts.turn === "plan");
      const verdict = isPlan ? planAnswer(event) : undefined;
      close("person", { ...(event.by ? { by: event.by } : {}), ...(verdict ? { verdict } : {}) }, (one) => one.facts.askId === event.askId);
      continue;
    }
    if (event.kind === "review" && event.verdict !== undefined) {
      known = true;
      resumed();
      const facts = { verdict: event.verdict, ...(event.round ? { round: event.round } : {}) };
      if (!close("codex", facts)) {
        // Its start was lost: the review counts, with no time.
        all.push({ k: "codex", since: now, pieces: [{ k: "codex", from: now, to: now }], facts: { ...facts, role: event.phase === 2 ? "plan" : "code" } });
      }
      continue;
    }
    const tag = tagOf(event);
    if (tag === null) continue;
    known = true;
    if (tag !== "limit_start" && tag !== "limit_end") resumed();
    switch (tag) {
      case "codex_start":
        close("codex");
        open("codex", { role: event.phase === 2 ? "plan" : "code" });
        break;
      case "codex_none":
        close("codex");
        break;
      case "checks_start":
        if (!stack.some((one) => one.k === "checks")) open("checks");
        break;
      case "check_fix":
        mark("check_fixed");
        if (!stack.some((one) => one.k === "checks")) open("checks");
        break;
      case "checks_pass":
        close("checks");
        lastChecks = "pass";
        mark("checks_passed");
        break;
      case "checks_fail":
        close("checks");
        checksFailed = true;
        lastChecks = "fail";
        mark("checks_failed");
        break;
      case "checks_end":
        close("checks");
        break;
      case "checks_left":
        if (checksFailed && !marks.some((one) => one.k === "checks_left")) mark("checks_left");
        break;
      case "tests_fail":
        // Caught before the pull request: after it, the checks catch them.
        if (prOpenedAt === null && !caught) {
          caught = true;
          mark("tests_caught");
        }
        break;
      case "tests_pass":
        if (caught && !marks.some((one) => one.k === "tests_fixed" || one.k === "tests_left")) mark("tests_fixed");
        break;
      case "tests_left":
        if (caught && !marks.some((one) => one.k === "tests_fixed" || one.k === "tests_left")) mark("tests_left");
        break;
      case "limit_start":
        if (top().k !== "limit") open("limit");
        break;
      case "limit_end":
        close("limit");
        break;
      case "pr_opened":
        if (prOpenedAt === null) {
          prOpenedAt = now;
          mark("pr_opened");
        }
        break;
    }
  }

  // Checks that failed last, and tests caught and never passed, were left as the run ended.
  if (checksFailed && lastChecks === "fail" && !marks.some((one) => one.k === "checks_left")) mark("checks_left");
  if (caught && !marks.some((one) => one.k === "tests_fixed" || one.k === "tests_left")) mark("tests_left");

  // The run's end: every stretch still open ends with it, but a person's turn, which goes on.
  const t = top();
  if (t.k === "person") t.open = true;
  piece(t, now);
  // A person's turn under the top one goes on past the end too: from the end, not over the top one's time.
  for (const one of stack) {
    if (one.k !== "person") continue;
    if (one !== t) one.pieces.push({ k: "person", from: now, to: now });
    one.open = true;
  }

  const limits: Folded["limits"] = [];
  const stretches: RunStep[] = [];
  for (const one of all) {
    one.pieces.forEach((p, index) => {
      const last = index === one.pieces.length - 1;
      const step: RunStep = { ...p, ...one.facts, ...(one.open && last ? { to: null } : {}) };
      stretches.push(step);
    });
    // A person's turn asked as the run ended: its piece may be empty, and it still counts.
    if (one.k === "person" && one.open && one.pieces.length === 0) stretches.push({ k: "person", from: one.since, to: null, ...one.facts });
    if (one.k === "limit") {
      const from = one.pieces[0]?.from;
      if (from !== undefined) limits.push({ from, to: stack.includes(one) ? null : (one.pieces[one.pieces.length - 1]!.to ?? null) });
    }
  }
  stretches.sort((a, b) => a.from - b.from || (a.to ?? Infinity) - (b.to ?? Infinity));
  // Two pieces of Claude's work side by side are one.
  const joined: RunStep[] = [];
  for (const step of stretches) {
    const before = joined[joined.length - 1];
    if (before && before.k === "claude" && step.k === "claude" && before.to === step.from) before.to = step.to ?? null;
    else joined.push({ ...step });
  }
  const steps = [...joined, ...marks].sort((a, b) => a.from - b.from);
  const bounded = boundSteps(steps);
  return { steps: bounded.steps, cut: bounded.cut, prOpenedAt, limits, known };
}

/** At most RUN_STEPS_MAX steps: the first half and the last half, and how many were left out. */
export function boundSteps(steps: readonly RunStep[]): { steps: RunStep[]; cut: number } {
  if (steps.length <= RUN_STEPS_MAX) return { steps: [...steps], cut: 0 };
  const half = RUN_STEPS_MAX / 2;
  return { steps: [...steps.slice(0, half), ...steps.slice(-half)], cut: steps.length - RUN_STEPS_MAX };
}

const LOGIN = /^[\w.@-]{1,100}$/;
const ASK = /^[\w-]{1,64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const msOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null);

/** One step as kept, checked. Null when it is not one. */
export function readRunStep(value: unknown): RunStep | null {
  if (!isRecord(value)) return null;
  const k = value.k;
  const isStretch = (STRETCH_KINDS as readonly unknown[]).includes(k);
  if (!isStretch && !(MARK_KINDS as readonly unknown[]).includes(k)) return null;
  const from = msOf(value.from);
  if (from === null) return null;
  const step: RunStep = { k: k as StepKind, from };
  if (isStretch) {
    const to = value.to === null ? null : msOf(value.to);
    if (to === null && !(value.to === null && k === "person")) return null;
    if (to !== null && to < from) return null;
    step.to = to;
  }
  if (typeof value.by === "string" && LOGIN.test(value.by)) step.by = value.by;
  if (value.verdict === "approved" || value.verdict === "changes" || value.verdict === "blocked") step.verdict = value.verdict;
  if (typeof value.round === "number" && Number.isInteger(value.round) && value.round >= 1 && value.round <= 99) step.round = value.round;
  if (value.role === "plan" || value.role === "code") step.role = value.role;
  if (value.turn === "plan" || value.turn === "questions") step.turn = value.turn;
  if (typeof value.askId === "string" && ASK.test(value.askId)) step.askId = value.askId;
  return step;
}

/** Steps as kept or handed in, checked: a step that does not read is left out. Undefined when it is not a list. */
export function readRunSteps(value: unknown): RunStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .slice(0, RUN_STEPS_MAX)
    .map(readRunStep)
    .filter((step): step is RunStep => step !== null);
}
