import { describe, expect, it } from "vitest";
import {
  INSIGHTS_DAYS,
  RECORD_ANSWERS,
  RUN_STEPS_MAX,
  endReasonOf,
  foldSteps,
  hasHomeLine,
  pullMergeKey,
  readInsightsDays,
  readPullMerge,
  readRunEvent,
  readRunRecord,
  readRunSteps,
  runAnswered,
  runEnded,
  runFoundLost,
  runStarted,
  runStopped,
  tagOf,
  withBusiest,
  withHomeLine,
  type FoldEvent,
  type RunStep,
} from "../src/index";

// Every figure here is made up.
const T0 = Date.UTC(2026, 11, 13, 9, 0, 0);
const MIN = 60_000;
const RUN = "aaaaaaaaaaaa";

/** Events a minute apart, numbered in the order given. */
function run(...events: (Omit<FoldEvent, "ts" | "seq"> & { at: number })[]): FoldEvent[] {
  return events.map(({ at, ...event }, index) => ({ ...event, seq: index + 1, ts: new Date(T0 + at * MIN).toISOString() }));
}
const start = (at = 0) => ({ at, kind: "run" as const, title: "Reading the ticket" });
const end = (at: number) => ({ at, kind: "end" as const, title: "Opened a pull request" });
const kinds = (steps: RunStep[]) => steps.map((step) => [step.k, (step.from - T0) / MIN, step.to == null ? step.to : (step.to - T0) / MIN]);

describe("the fold of a run's events into its steps", () => {
  it("is all Claude for a run with no review, no checks and nothing asked", () => {
    const folded = foldSteps(run(start(), { at: 30, kind: "run", title: "Collected the change: 2 files" }, end(40)));
    expect(kinds(folded.steps)).toEqual([["claude", 0, 40]]);
    expect(folded.known).toBe(false);
    expect(folded.prOpenedAt).toBeNull();
  });

  it("keeps each round of Codex's review with its verdict, and Claude's work between them", () => {
    const folded = foldSteps(
      run(
        start(),
        { at: 10, phase: 5, kind: "run", title: "Asked Codex to review the pull request", step: "codex_start" },
        { at: 15, phase: 5, kind: "review", title: "Codex asked for changes", verdict: "changes", round: 1 },
        { at: 20, phase: 5, kind: "run", title: "Asked Codex to review the change again", step: "codex_start" },
        { at: 22, phase: 5, kind: "review", title: "Codex asked for changes", verdict: "changes", round: 2 },
        { at: 30, phase: 5, kind: "run", title: "Asked Codex to review the change again", step: "codex_start" },
        { at: 31, phase: 5, kind: "review", title: "Codex approved the change", verdict: "approved", round: 3 },
        end(32),
      ),
    );
    expect(kinds(folded.steps)).toEqual([
      ["claude", 0, 10],
      ["codex", 10, 15],
      ["claude", 15, 20],
      ["codex", 20, 22],
      ["claude", 22, 30],
      ["codex", 30, 31],
      ["claude", 31, 32],
    ]);
    expect(folded.steps.filter((step) => step.k === "codex").map((step) => [step.round, step.verdict, step.role])).toEqual([
      [1, "changes", "code"],
      [2, "changes", "code"],
      [3, "approved", "code"],
    ]);
  });

  it("cuts a wait on the plan's limit out of the review it falls in", () => {
    const folded = foldSteps(
      run(
        start(),
        { at: 10, phase: 2, kind: "run", title: "Claude Code sent its plan", step: "codex_start" },
        { at: 12, kind: "run", title: "Waiting for the Claude plan's usage limit to reset", step: "limit_start" },
        { at: 72, kind: "run", title: "Carrying on: the usage limit has reset", step: "limit_end" },
        { at: 75, phase: 2, kind: "review", title: "Codex approved the plan", verdict: "approved", round: 1 },
        end(80),
      ),
    );
    expect(kinds(folded.steps)).toEqual([
      ["claude", 0, 10],
      ["codex", 10, 12],
      ["limit", 12, 72],
      ["codex", 72, 75],
      ["claude", 75, 80],
    ]);
    expect(folded.steps.filter((step) => step.k === "codex").every((step) => step.verdict === "approved" && step.role === "plan")).toBe(true);
    expect(folded.limits).toEqual([{ from: T0 + 12 * MIN, to: T0 + 72 * MIN }]);
  });

  it("keeps a question left open as the run ends open, and closes an answered plan with who and how", () => {
    const folded = foldSteps(
      run(
        start(),
        { at: 5, phase: 2, kind: "ask", title: "Asked for approval of the plan", ask: { askId: "ask-1", kind: "plan" } },
        { at: 25, phase: 2, kind: "answer", title: "dev-a asked for changes to the plan", askId: "ask-1", by: "dev-a" },
        { at: 40, phase: 1, kind: "ask", title: "Claude Code asked 1 question", ask: { askId: "ask-2", kind: "questions" } },
        { at: 41, kind: "end", title: "Ended without pushing anything" },
      ),
    );
    expect(kinds(folded.steps)).toEqual([
      ["claude", 0, 5],
      ["person", 5, 25],
      ["claude", 25, 40],
      ["person", 40, null],
    ]);
    expect(folded.steps[1]).toMatchObject({ turn: "plan", by: "dev-a", verdict: "changes", askId: "ask-1" });
    expect(folded.steps[3]).toMatchObject({ turn: "questions", askId: "ask-2" });
    expect(folded.steps[3]!.by).toBeUndefined();
  });

  it("counts an ask Autopilot answered by itself as Claude's time, never a person's wait", () => {
    const folded = foldSteps(
      run(
        start(),
        { at: 5, phase: 1, kind: "ask", title: "Claude Code asked 1 question", ask: { askId: "ask-1", kind: "questions" } },
        { at: 5, phase: 1, kind: "answer", title: "Autopilot took Claude's recommended answers", askId: "ask-1", by: "Autopilot", auto: true },
        { at: 20, phase: 2, kind: "ask", title: "Asked for approval of the plan", ask: { askId: "ask-2", kind: "plan" } },
        { at: 21, phase: 2, kind: "answer", title: "Autopilot approved the plan", askId: "ask-2", by: "Autopilot", verdict: "approved", auto: true },
        { at: 40, kind: "end", title: "Opened a pull request" },
      ),
    );
    expect(folded.steps.every((step) => step.k === "claude")).toBe(true);
    expect(folded.steps.some((step) => step.by !== undefined || step.verdict !== undefined)).toBe(false);
  });

  it("orders events by their numbers, and goes on past a lost line", () => {
    const events = run(
      start(),
      { at: 10, phase: 4, kind: "run", title: "Waiting for the checks on the pull request" },
      { at: 20, phase: 4, kind: "run", title: "CI checks passed" },
      end(25),
    );
    const shuffled = [events[2]!, events[3]!, events[0]!, events[1]!];
    const stretches = (steps: RunStep[]) => kinds(steps.filter((step) => step.to !== undefined));
    expect(stretches(foldSteps(shuffled).steps)).toEqual([
      ["claude", 0, 10],
      ["checks", 10, 20],
      ["claude", 20, 25],
    ]);
    // The checks' end was lost: the wait ends with the run.
    expect(stretches(foldSteps([events[0]!, events[1]!, events[3]!]).steps)).toEqual([
      ["claude", 0, 10],
      ["checks", 10, 25],
    ]);
    // A review whose start was lost counts, with no time.
    const lone = foldSteps(run(start(), { at: 3, phase: 5, kind: "review", title: "Codex approved the change", verdict: "approved", round: 1 }, end(4)));
    expect(lone.steps.find((step) => step.k === "codex")).toMatchObject({ verdict: "approved", round: 1, to: T0 + 3 * MIN });
    expect(foldSteps([])).toMatchObject({ steps: [], known: false });
  });

  it("marks tests caught and fixed before the pull request, checks fixed, and checks left", () => {
    const folded = foldSteps(
      run(
        start(),
        { at: 5, phase: 3, kind: "run", title: "2 tests fail because of the change" },
        { at: 9, phase: 3, kind: "run", title: "No test fails because of the change" },
        { at: 10, kind: "run", title: "Opened pull request #12" },
        { at: 11, phase: 4, kind: "run", title: "Waiting for the checks on the pull request" },
        { at: 20, phase: 4, kind: "run", title: "CI checks failed" },
        { at: 25, phase: 4, kind: "run", title: "Pushed fix 1 of 2" },
        { at: 30, phase: 4, kind: "run", title: "CI checks failed" },
        end(35),
      ),
    );
    const marks = folded.steps.filter((step) => step.to === undefined).map((step) => step.k);
    expect(marks).toEqual(["tests_caught", "tests_fixed", "pr_opened", "checks_failed", "check_fixed", "checks_failed", "checks_left"]);
    expect(folded.prOpenedAt).toBe(T0 + 10 * MIN);
    expect(kinds(folded.steps.filter((step) => step.to !== undefined))).toEqual([
      ["claude", 0, 11],
      ["checks", 11, 20],
      ["claude", 20, 25],
      ["checks", 25, 30],
      ["claude", 30, 35],
    ]);
  });

  it("tells events from before the tags by their titles, and the tag wins over the title", () => {
    expect(tagOf({ kind: "run", title: "Asked Codex to review the change" })).toBe("codex_start");
    expect(tagOf({ kind: "run", title: "backend runs no checks on pull requests" })).toBe("checks_end");
    expect(tagOf({ kind: "run", title: "CI checks passed after 2 fixes" })).toBe("checks_pass");
    expect(tagOf({ kind: "run", title: "1 test fails because of the change" })).toBe("tests_fail");
    expect(tagOf({ kind: "note", title: "Codex gave no verdict on the plan" })).toBe("codex_none");
    expect(tagOf({ kind: "edit", title: "CI checks failed" })).toBeNull();
    expect(tagOf({ kind: "run", title: "Something new", step: "pr_opened" })).toBe("pr_opened");
  });

  it("keeps at most RUN_STEPS_MAX steps, the first and the last, and says how many went", () => {
    const many: Parameters<typeof run>[0][] = [start()];
    for (let i = 0; i < 200; i++) {
      many.push({ at: 1 + i * 2, phase: 5, kind: "run", title: "Asked Codex to review the change again", step: "codex_start" });
      many.push({ at: 2 + i * 2, phase: 5, kind: "review", title: "Codex asked for changes", verdict: "changes", round: 1 });
    }
    many.push(end(1_000));
    const folded = foldSteps(run(...many));
    expect(folded.steps).toHaveLength(RUN_STEPS_MAX);
    expect(folded.cut).toBe(401 - RUN_STEPS_MAX);
    expect(folded.steps[0]!.from).toBe(T0);
  });

  it("reads steps back checked, and an event's tag only when it is one", () => {
    const steps = readRunSteps([
      { k: "claude", from: T0, to: T0 + 1 },
      { k: "person", from: T0, to: null, turn: "plan" },
      { k: "claude", from: T0, to: null },
      { k: "nonsense", from: T0 },
      { k: "codex", from: T0 + 5, to: T0 },
    ]);
    expect(steps).toEqual([
      { k: "claude", from: T0, to: T0 + 1 },
      { k: "person", from: T0, to: null, turn: "plan" },
    ]);
    const base = { v: 1, seq: 1, ts: new Date(T0).toISOString(), runId: RUN, phase: 0, kind: "run", title: "x", doing: "" };
    expect(readRunEvent({ ...base, step: "checks_pass" })?.step).toBe("checks_pass");
    expect(readRunEvent({ ...base, step: "made_up" })?.step).toBeUndefined();
  });
});

describe("the run's record for Insights", () => {
  const FACTS = { ticket: "ENG-12", kind: "code" as const, repos: ["example-org/web"], model: "m", effort: "high", sentBy: "dev-a", sentAt: T0 - MIN };
  const started = () => runStarted(RUN, T0, "subscription", FACTS);

  it("keeps how it ended, its pull request and its steps without the waits on the limit", () => {
    const steps: RunStep[] = [
      { k: "claude", from: T0, to: T0 + 5 },
      { k: "limit", from: T0 + 5, to: T0 + 9 },
      { k: "claude", from: T0 + 9, to: T0 + 10 },
      { k: "pr_opened", from: T0 + 8 },
    ];
    const ended = runEnded(started(), RUN, T0 + 10, {
      ending: { note: "pr_opened", reason: "pr_opened" },
      pr: { url: "https://github.com/example-org/web/pull/3", openedAt: T0 + 8, added: false },
      steps,
    })!;
    expect(ended.steps.map((step) => step.k)).toEqual(["claude", "claude", "pr_opened"]);
    expect(ended).toMatchObject({ stepsFrom: "worker", stepsCut: 0, ending: { note: "pr_opened", reason: "pr_opened" }, pr: { openedAt: T0 + 8 } });
    expect(readRunRecord(JSON.parse(JSON.stringify(ended)), RUN)).toEqual(ended);
  });

  it("reads a record from before these fields, with a start and an end, as not recorded", () => {
    const before = { v: 1, runId: RUN, ticket: "ENG-12", startedAt: T0, endedAt: T0 + 5, billing: "subscription" };
    expect(readRunRecord(before, RUN)).toMatchObject({ ending: null, pr: null, steps: [], stepsFrom: null, answers: [], stoppedBy: null, lostAt: null });
    // Its end is there: the result handed in again changes nothing, the fill completes it later.
    expect(runEnded(readRunRecord(before, RUN), RUN, T0 + 9, { ending: { note: "failed", reason: "error" } })).toBeNull();
  });

  it("keeps who stopped it, once, whatever the record holds", () => {
    const stopped = runStopped(null, RUN, T0, "dev-b")!;
    expect(stopped).toMatchObject({ stoppedBy: "dev-b", stoppedAt: T0, startedAt: null });
    expect(runStopped(stopped, RUN, T0 + 1, "dev-c")).toBeNull();
    expect(runStopped(null, RUN, T0, "not a login")).toBeNull();
    // Its end still comes after.
    expect(runEnded(stopped, RUN, T0 + 2, { ending: { note: "stopped", reason: "stopped" } })).toMatchObject({ stoppedBy: "dev-b", endedAt: T0 + 2 });
  });

  it("keeps a run found gone as lost, and never one that ended", () => {
    expect(runFoundLost(started(), RUN, T0 + 5, "worker_quiet")).toMatchObject({ lostAt: T0 + 5, endedAt: null, ending: { note: "worker_quiet", reason: "lost" } });
    expect(runFoundLost(runEnded(started(), RUN, T0 + 3)!, RUN, T0 + 5, "worker_quiet")).toBeNull();
  });

  it("keeps each answer once, also after the run ended, bounded", () => {
    const ended = runEnded(started(), RUN, T0 + 3)!;
    const answer = { askId: "ask-1", turn: "questions" as const, at: T0 + 60 * MIN, by: "dev-a" };
    const answered = runAnswered(ended, RUN, answer)!;
    expect(answered.answers).toEqual([answer]);
    expect(answered.endedAt).toBe(T0 + 3);
    expect(runAnswered(answered, RUN, { ...answer, by: "dev-b" })).toBeNull();
    let many = answered;
    for (let i = 0; i < RECORD_ANSWERS + 5; i++) many = runAnswered(many, RUN, { ...answer, askId: `ask-x${i}`, turn: "plan", verdict: "approved" })!;
    expect(many.answers).toHaveLength(RECORD_ANSWERS);
    expect(readRunRecord(JSON.parse(JSON.stringify(many)), RUN)!.answers).toHaveLength(RECORD_ANSWERS);
  });

  it("keeps an answer Autopilot gave marked as its own", () => {
    const answer = { askId: "ask-1", turn: "plan" as const, at: T0 + 6 * MIN, by: "Autopilot", verdict: "approved" as const, auto: true as const };
    const answered = runAnswered(started(), RUN, answer)!;
    expect(readRunRecord(JSON.parse(JSON.stringify(answered)), RUN)!.answers).toEqual([answer]);
    const person = runAnswered(started(), RUN, { ...answer, askId: "ask-2", by: "dev-a", auto: undefined })!;
    expect(readRunRecord(JSON.parse(JSON.stringify(person)), RUN)!.answers[0]!.auto).toBeUndefined();
  });

  it("tells why a run ended from its result", () => {
    expect(endReasonOf({ status: "pr_opened", stopped: true })).toBe("pr_opened");
    expect(endReasonOf({ status: "blocked", reason: "question" })).toBe("question");
    expect(endReasonOf({ status: "blocked", reason: "conflict" })).toBe("conflict");
    expect(endReasonOf({ status: "blocked", pullOver: true })).toBe("pull_over");
    expect(endReasonOf({ status: "failed", stopped: true, reason: "question" })).toBe("stopped");
    expect(endReasonOf({ status: "failed", reason: "lost" })).toBe("error");
    expect(endReasonOf({ status: "failed", waits: [{ step: "work", from: T0, to: null, window: null }] })).toBe("limit");
    expect(endReasonOf({ status: "timed_out" })).toBe("time_limit");
  });
});

describe("Insights' daily lines and merges", () => {
  const home = { openTickets: 9, ready: 3, openPulls: 4, shippedWeek: 2, drafts: 1, oldestOpenAt: "2026-11-01T00:00:00.000Z" };

  it("keeps the first whole count of Home's numbers in a day, and a fuller one over a partial one", () => {
    const partial = withHomeLine(null, T0, { ...home, openTickets: null })!;
    expect(hasHomeLine(partial, T0)).toBe(false);
    const whole = withHomeLine(partial, T0 + MIN, home)!;
    expect(whole.days[0]!.home).toMatchObject({ openTickets: 9, at: new Date(T0 + MIN).toISOString() });
    expect(hasHomeLine(whole, T0)).toBe(true);
    expect(withHomeLine(whole, T0 + 2 * MIN, { ...home, openTickets: 1 })).toBeNull();
    expect(readInsightsDays(JSON.parse(JSON.stringify(whole)))).toEqual(whole);
  });

  it("keeps the most runs at once in a day, and the last INSIGHTS_DAYS days only", () => {
    let doc = withBusiest(null, T0, 2)!;
    expect(withBusiest(doc, T0, 2)).toBeNull();
    doc = withBusiest(doc, T0, 3)!;
    expect(doc.days).toEqual([{ day: "2026-12-13", busiest: 3 }]);
    for (let d = 1; d <= INSIGHTS_DAYS + 3; d++) doc = withBusiest(doc, T0 + d * 86_400_000, 1)!;
    expect(doc.days).toHaveLength(INSIGHTS_DAYS);
    expect(doc.days[0]!.day > "2026-12-13").toBe(true);
    expect(readInsightsDays({ v: 2, days: [] })).toBeNull();
  });

  it("keys a merge by its pull request, and reads only one that is whole", () => {
    expect(pullMergeKey("Example-Org", "web", 7)).toBe("config/insights/pulls/example-org/web/7.json");
    expect(pullMergeKey("..", "web", 7)).toBeNull();
    expect(pullMergeKey("example-org", "web", 0)).toBeNull();
    const merge = { v: 1, repo: "example-org/web", number: 7, ticket: "ENG-3", mergedAt: T0, mergedBy: "dev-a", how: "after_fix" };
    expect(readPullMerge(merge)).toEqual(merge);
    expect(readPullMerge({ ...merge, how: "magic" })).toBeNull();
    expect(readPullMerge({ ...merge, mergedBy: "not a login" })).toMatchObject({ mergedBy: null });
  });
});

describe("the fold's stretches, whatever order things happen in", () => {
  /** Stretches (not marks), in order, with a run's end for an open one. */
  const covered = (steps: RunStep[], endAt: number) =>
    steps
      .filter((step) => step.to !== undefined)
      .map((step) => ({ k: step.k, from: step.from, to: step.to ?? endAt }))
      // A review whose start was lost counts with no time: a point, not a stretch.
      .filter((span) => span.to > span.from)
      .sort((a, b) => a.from - b.from || a.to - b.to);

  it("leaves no gap when a person answers during a wait on the limit", () => {
    // Asked at 10, the limit from 20, answered at 30, the limit over at 40.
    const folded = foldSteps(
      run(
        start(),
        { at: 10, kind: "ask", title: "Asked 1 question", ask: { askId: "q1", kind: "questions" } },
        { at: 20, kind: "run", title: "Waiting on the usage limit", step: "limit_start" },
        { at: 30, kind: "answer", title: "Answered", askId: "q1", by: "dev-one" },
        { at: 40, kind: "run", title: "The usage limit reset", step: "limit_end" },
        end(50),
      ),
    );
    expect(kinds(folded.steps)).toEqual([
      ["claude", 0, 10],
      ["person", 10, 20],
      ["limit", 20, 40],
      ["claude", 40, 50],
    ]);
  });

  it("ends a wait on the limit whose end was lost when later work shows, not at the run's end", () => {
    // The wait from 20, its end lost; Codex reviews from 40, the checks from 55.
    const folded = foldSteps(
      run(
        start(),
        { at: 20, kind: "run", title: "Waiting for the Claude plan's usage limit to reset", step: "limit_start" },
        { at: 40, phase: 5, kind: "run", title: "Asked Codex to review the pull request", step: "codex_start" },
        { at: 50, phase: 5, kind: "review", title: "Codex approved the change", verdict: "approved", round: 1 },
        { at: 55, phase: 6, kind: "run", title: "Waiting for the checks", step: "checks_start" },
        { at: 65, phase: 6, kind: "run", title: "CI checks passed", step: "checks_pass" },
        end(70),
      ),
    );
    expect(folded.limits).toEqual([{ from: T0 + 20 * MIN, to: T0 + 40 * MIN }]);
    expect(kinds(folded.steps.filter((step) => step.to !== undefined))).toEqual([
      ["claude", 0, 20],
      ["limit", 20, 40],
      ["codex", 40, 50],
      ["claude", 50, 55],
      ["checks", 55, 65],
      ["claude", 65, 70],
    ]);
  });

  it("ends an open wait at each event that shows work went on, and at none that may come while it waits", () => {
    const work: Parameters<typeof run>[number][] = [
      { at: 30, kind: "ask", title: "Claude has a question", ask: { askId: "q1", kind: "questions" } },
      { at: 30, phase: 5, kind: "review", title: "Codex asked for changes", verdict: "changes", round: 1 },
      ...(["codex_start", "codex_none", "checks_start", "check_fix", "checks_pass", "checks_fail", "checks_end", "checks_left", "tests_fail", "tests_pass", "tests_left", "pr_opened"] as const).map((step) => ({
        at: 30,
        phase: 5,
        kind: "run" as const,
        title: step,
        step,
      })),
    ];
    for (const event of work) {
      const folded = foldSteps(run(start(), { at: 10, kind: "run", title: "Waiting for the Claude plan's usage limit to reset", step: "limit_start" }, event, end(40)));
      expect(folded.limits, event.step ?? event.kind).toEqual([{ from: T0 + 10 * MIN, to: T0 + 30 * MIN }]);
    }
    // While it waits: its own note again, a person's answer or message, anything the fold does not know.
    const folded = foldSteps(
      run(
        start(),
        { at: 5, kind: "ask", title: "Claude has a question", ask: { askId: "q1", kind: "questions" } },
        { at: 10, kind: "run", title: "Waiting for the Claude plan's usage limit to reset", step: "limit_start" },
        { at: 15, kind: "answer", title: "dev-one answered", askId: "q1", by: "dev-one" },
        { at: 20, kind: "message", title: "dev-one wrote to Claude" },
        { at: 22, kind: "run", title: "Collected the change" },
        { at: 25, kind: "run", title: "Waiting for the Claude plan's usage limit to reset", step: "limit_start" },
        { at: 40, kind: "run", title: "Carrying on: the usage limit has reset", step: "limit_end" },
        end(50),
      ),
    );
    expect(folded.limits).toEqual([{ from: T0 + 10 * MIN, to: T0 + 40 * MIN }]);
  });

  it("ends a review whose verdict was lost when the checks begin: Claude's fixes are not Codex's time", () => {
    const folded = foldSteps(
      run(
        start(),
        { at: 10, phase: 5, kind: "run", title: "Asked Codex to review the pull request", step: "codex_start" },
        { at: 20, phase: 6, kind: "run", title: "Waiting for the checks", step: "checks_start" },
        { at: 30, phase: 6, kind: "run", title: "The checks failed", step: "checks_fail" },
        { at: 45, phase: 6, kind: "run", title: "Pushed a fix for the checks", step: "check_fix" },
        { at: 55, phase: 6, kind: "run", title: "The checks passed", step: "checks_pass" },
        end(60),
      ),
    );
    expect(kinds(folded.steps.filter((step) => step.to !== undefined))).toEqual([
      ["claude", 0, 10],
      ["codex", 10, 20],
      ["checks", 20, 30],
      ["claude", 30, 45],
      ["checks", 45, 55],
      ["claude", 55, 60],
    ]);
  });

  it("ends checks whose end was lost when a review begins", () => {
    const folded = foldSteps(
      run(
        start(),
        { at: 10, phase: 6, kind: "run", title: "Waiting for the checks", step: "checks_start" },
        { at: 20, phase: 5, kind: "run", title: "Asked Codex to review the change again", step: "codex_start" },
        { at: 25, phase: 5, kind: "review", title: "Codex approved the change", verdict: "approved", round: 2 },
        end(30),
      ),
    );
    expect(kinds(folded.steps.filter((step) => step.to !== undefined))).toEqual([
      ["claude", 0, 10],
      ["checks", 10, 20],
      ["codex", 20, 25],
      ["claude", 25, 30],
    ]);
  });

  it("covers the run from its first event to its end, with no gap and no overlap, over many shuffled runs", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
    const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    for (let trial = 0; trial < 500; trial++) {
      const events: Parameters<typeof run>[number][] = [start()];
      let at = 0;
      const asked: string[] = [];
      for (let i = 0; i < 4 + Math.floor(random() * 14); i++) {
        at += Math.floor(random() * 4);
        const choice = pick(["ask", "answer", "limit_start", "limit_end", "codex_start", "review", "codex_none", "checks_start", "checks_pass", "checks_fail", "checks_end", "check_fix", "plain"] as const);
        if (choice === "ask") {
          const askId = `q${i}`;
          asked.push(askId);
          events.push({ at, kind: "ask", title: "Asked", ask: { askId, kind: pick(["questions", "plan"] as const) } });
        } else if (choice === "answer") {
          events.push({ at, kind: "answer", title: "Answered", askId: asked.length > 0 ? pick(asked) : "q-none", by: "dev-one" });
        } else if (choice === "review") {
          events.push({ at, phase: 5, kind: "review", title: "Codex asked for changes", verdict: "changes", round: 1 });
        } else if (choice === "plain") {
          events.push({ at, kind: "run", title: "Collected the change" });
        } else events.push({ at, phase: 5, kind: "run", title: choice, step: choice });
      }
      at += 1 + Math.floor(random() * 3);
      events.push(end(at));
      const endAt = T0 + at * MIN;
      const spans = covered(foldSteps(run(...events)).steps, endAt);
      expect(spans[0]!.from).toBe(T0);
      let reached = T0;
      for (const span of spans) {
        expect(span.from).toBe(reached);
        expect(span.to).toBeGreaterThanOrEqual(span.from);
        reached = span.to;
      }
      expect(reached).toBe(endAt);
    }
  });
});
