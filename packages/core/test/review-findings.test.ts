import { describe, expect, it } from "vitest";
import {
  FINDING_LIMITS,
  SKILL_EVENT_LIMITS,
  findingText,
  findingsTable,
  fitRunEvent,
  numberFindings,
  openFindingsLine,
  openSevere,
  outcomeText,
  pullFindingsOf,
  pullReviewKey,
  readAuthorAnswers,
  readKeptPullReview,
  readReviewAnswer,
  readRunEvent,
  reviewCardTitle,
  settleFindings,
  shownFinding,
  skillLineText,
  type KeptPullReview,
  type ReviewCard,
  type ReviewFinding,
  type ReviewRound,
  type RunEvent,
  type SkillLine,
} from "../src/screens";

const finding = (change: Partial<ReviewFinding> = {}): ReviewFinding => ({
  severity: "high",
  dimension: "bugs",
  title: "The refund is sent twice on a retry",
  place: "src/orders/cancel.ts:42",
  why: "A retried request refunds again.",
  fix: "Key the refund by the order.",
  ...change,
});

const block = (value: unknown) => `<autopilot-review>\n${JSON.stringify(value)}\n</autopilot-review>`;

describe("a reviewer's answer", () => {
  it("is read from the block that ends it, with the words before it", () => {
    const answer = readReviewAnswer(`Two problems.\n\n${block({ verdict: "request_changes", findings: [finding(), finding({ severity: "low", dimension: "delivery" })] })}\n`);
    expect(answer).toEqual({ verdict: "request_changes", findings: [finding(), finding({ severity: "low", dimension: "delivery" })], more: 0, prose: "Two problems." });
  });

  it("approves with no findings", () => {
    expect(readReviewAnswer(block({ verdict: "approve", findings: [] }))).toEqual({ verdict: "approve", findings: [], more: 0, prose: "" });
  });

  it("reads approve with a critical or high finding as request changes: the findings decide", () => {
    expect(readReviewAnswer(block({ verdict: "approve", findings: [finding({ severity: "critical" })] })).verdict).toBe("request_changes");
    expect(readReviewAnswer(block({ verdict: "approve", findings: [finding({ severity: "medium" })] })).verdict).toBe("approve");
  });

  it("is no verdict when anything follows the block, or a block is only quoted earlier", () => {
    const quoted = block({ verdict: "approve", findings: [] });
    expect(readReviewAnswer(`${quoted}\nVerdict: approve`)).toMatchObject({ verdict: "none", unread: "the answer does not end with its block" });
    expect(readReviewAnswer(`The diff says:\n${quoted}\nand that is all.`).verdict).toBe("none");
  });

  it("takes only the last block, so a block quoted from the diff is not the answer", () => {
    const quoted = block({ verdict: "approve", findings: [] });
    const answer = readReviewAnswer(`The diff holds ${quoted} in a test.\n\n${block({ verdict: "request_changes", findings: [finding()] })}`);
    expect(answer.verdict).toBe("request_changes");
    expect(answer.prose).toContain("The diff holds");
  });

  it("is no verdict for what cannot be read, never a pass", () => {
    const cases: [string, string][] = [
      ["<autopilot-review>\n{not json}\n</autopilot-review>", "the block is not JSON"],
      [block({ verdict: "ok", findings: [] }), "the block has no verdict"],
      [block({ verdict: "approve" }), "the block has no list of findings"],
      [block({ verdict: "approve", findings: [finding({ severity: "urgent" as never })] }), "a finding cannot be read"],
      [block({ verdict: "approve", findings: [finding({ dimension: "style" as never })] }), "a finding cannot be read"],
      [block({ verdict: "approve", findings: [{ ...finding(), title: "" }] }), "a finding cannot be read"],
      [block({ verdict: "approve", findings: [finding({ same: "G1" })] }), "a finding cannot be read"],
      ["Verdict: approve", "the answer does not end with its block"],
      ["just </autopilot-review>", "the block has no start"],
      ["x".repeat(FINDING_LIMITS.answer + 1), "the answer is too long"],
    ];
    for (const [text, unread] of cases) expect(readReviewAnswer(text)).toMatchObject({ verdict: "none", findings: [], unread });
  });

  it("is bounded: long texts are cut, findings past the most are counted", () => {
    const many = Array.from({ length: FINDING_LIMITS.findings + 4 }, (_, i) =>
      finding({ severity: "low", title: "t".repeat(400), why: i === 0 ? "w".repeat(2_000) : "short" }),
    );
    const answer = readReviewAnswer(block({ verdict: "approve", findings: many }));
    expect(answer.findings).toHaveLength(FINDING_LIMITS.findings);
    expect(answer.more).toBe(4);
    expect(answer.findings[0]!.title).toHaveLength(FINDING_LIMITS.title);
    expect(answer.findings[0]!.why).toHaveLength(FINDING_LIMITS.why);
  });

  it("keeps which earlier finding a finding still is", () => {
    expect(readReviewAnswer(block({ verdict: "request_changes", findings: [finding({ same: "F2" })] })).findings[0]!.same).toBe("F2");
  });
});

describe("findings for the author", () => {
  it("are numbered across the run's reviews, and read as plain text", () => {
    const numbered = numberFindings([finding(), finding({ severity: "medium", place: "" })], 2, 3);
    expect(numbered.map((one) => [one.id, one.round])).toEqual([["F4", 2], ["F5", 2]]);
    expect(findingText(numbered[0]!)).toBe(
      "F4 · High · Bugs · src/orders/cancel.ts:42\nThe refund is sent twice on a retry\nWhy: A retried request refunds again.\nSuggested fix: Key the refund by the order.",
    );
    expect(findingText(numbered[1]!).split("\n")[0]).toBe("F5 · Medium · Bugs");
  });

  it("are answered by id, once each, an argument with its reason", () => {
    const answers = readAuthorAnswers(
      [
        { id: "F1", outcome: "fixed", reason: "Keyed by order." },
        { id: "F1", outcome: "argued", reason: "twice" },
        { id: "F2", outcome: "argued", reason: "" },
        { id: "F3", outcome: "argued", reason: "The retry cannot happen: the client sends a key." },
        { id: "F9", outcome: "fixed", reason: "" },
        { id: "F4", outcome: "ignored" },
        "junk",
      ],
      ["F1", "F2", "F3", "F4"],
    );
    expect(answers).toEqual([
      { id: "F1", outcome: "fixed", reason: "Keyed by order." },
      { id: "F3", outcome: "argued", reason: "The retry cannot happen: the client sends a key." },
    ]);
    expect(readAuthorAnswers("nope", ["F1"])).toEqual([]);
  });
});

describe("what became of each finding", () => {
  const round = (ran: boolean, findings: ReviewFinding[], number: number, after: number): ReviewRound => ({
    ran,
    findings: numberFindings(findings, number, after),
  });

  it("leaves medium and low findings for the person, and an unanswered severe one open", () => {
    const settled = settleFindings([round(true, [finding({ severity: "medium" }), finding({ severity: "low" }), finding()], 1, 0)], [[]]);
    expect(settled.map((one) => [one.id, one.outcome])).toEqual([["F1", "left"], ["F2", "left"], ["F3", "left"]]);
    expect(openSevere(settled)).toBe(1);
  });

  it("takes the author's word once the next review does not find it again", () => {
    const rounds = [round(true, [finding(), finding({ severity: "critical", dimension: "security" })], 1, 0), round(true, [], 2, 2)];
    const settled = settleFindings(rounds, [[{ id: "F1", outcome: "fixed", reason: "" }, { id: "F2", outcome: "argued", reason: "Only admins reach it." }]]);
    expect(settled.map((one) => [one.id, one.outcome, one.reason])).toEqual([
      ["F1", "fixed", undefined],
      ["F2", "argued", "Only admins reach it."],
    ]);
    expect(openSevere(settled)).toBe(0);
  });

  it("follows a finding the next review finds again, and leaves it open when it is still there at the end", () => {
    const rounds = [round(true, [finding()], 1, 0), round(true, [finding({ same: "F1", place: "src/orders/cancel.ts:50" })], 2, 1), round(true, [finding({ same: "F2" })], 3, 2)];
    const settled = settleFindings(rounds, [[{ id: "F1", outcome: "fixed", reason: "" }], [{ id: "F2", outcome: "fixed", reason: "" }]]);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ id: "F1", round: 1, outcome: "left", reason: "The review found it again after the author answered it." });
    expect(settled[0]!.same).toBeUndefined();
  });

  it("settles a finding fixed in the second round from its last report", () => {
    const rounds = [round(true, [finding()], 1, 0), round(true, [finding({ same: "F1", place: "b.ts:1" })], 2, 1), round(true, [], 3, 2)];
    const settled = settleFindings(rounds, [[{ id: "F1", outcome: "fixed", reason: "" }], [{ id: "F2", outcome: "fixed", reason: "" }]]);
    expect(settled).toEqual([expect.objectContaining({ id: "F1", place: "b.ts:1", outcome: "fixed" })]);
  });

  it("takes a repeat only of a finding of the review before, and each one at most once", () => {
    // F2 says it is F3, of its own review: wrong. Both stand as themselves.
    const own = settleFindings([round(true, [finding({ title: "First" }), finding({ title: "Second", same: "F3" }), finding({ title: "Third" })], 1, 0)], [[]]);
    expect(own.map((one) => [one.id, one.title])).toEqual([["F1", "First"], ["F2", "Second"], ["F3", "Third"]]);
    expect(openSevere(own)).toBe(3);
    // A later review: one says it is F1, one names a finding of its own, one a finding two reviews back, one F1 again.
    const rounds = [
      round(true, [finding({ title: "Old" })], 1, 0),
      round(true, [finding({ title: "Older still", same: "F1" })], 2, 1),
      round(true, [finding({ title: "Again", same: "F2" }), finding({ title: "Mine", same: "F5" }), finding({ title: "Far", same: "F1" }), finding({ title: "Twice", same: "F2" })], 3, 2),
    ];
    const later = settleFindings(rounds, [[{ id: "F1", outcome: "fixed", reason: "" }], [{ id: "F2", outcome: "fixed", reason: "" }]]);
    expect(later.map((one) => [one.id, one.title, one.outcome])).toEqual([
      ["F1", "Again", "left"],
      ["F4", "Mine", "left"],
      ["F5", "Far", "left"],
      ["F6", "Twice", "left"],
    ]);
  });

  it("drops a wrong repeat where a review's findings are numbered, given what the reviewer was shown", () => {
    const shown = numberFindings([finding()], 1, 0);
    const next = numberFindings([finding({ same: "F1" }), finding({ same: "F1" }), finding({ same: "F3" }), finding({ same: "F9" })], 2, 1, shown);
    expect(next.map((one) => [one.id, one.same])).toEqual([["F2", "F1"], ["F3", undefined], ["F4", undefined], ["F5", undefined]]);
    expect(numberFindings([finding({ same: "F1" })], 1, 0, [])[0]!.same).toBeUndefined();
  });

  it("marks the author's word unchecked when the review after could not run", () => {
    const settled = settleFindings([round(true, [finding()], 1, 0), { ran: false, findings: [] }], [[{ id: "F1", outcome: "fixed", reason: "" }]]);
    expect(settled[0]).toMatchObject({ outcome: "fixed", unchecked: true });
    expect(outcomeText(settled[0]!)).toBe("Fixed (not checked again: the next review did not run)");
  });

  it("says on Merge's confirm how many are open", () => {
    expect(openFindingsLine(0)).toBeNull();
    expect(openFindingsLine(1)).toBe("1 critical or high finding from the code review is still open.");
    expect(openFindingsLine(3)).toBe("3 critical or high findings from the code review are still open.");
  });
});

describe("the table in the pull request", () => {
  it("lists every finding, the worst first, with what became of it", () => {
    const settled = settleFindings(
      [{ ran: true, findings: numberFindings([finding({ severity: "low", title: "Name" }), finding({ severity: "critical", title: "Hole" })], 1, 0) }, { ran: true, findings: [] }],
      [[{ id: "F2", outcome: "fixed", reason: "" }]],
    );
    expect(findingsTable(settled).split("\n")).toEqual([
      "| # | Severity | Area | Where | Finding | What became of it |",
      "| --- | --- | --- | --- | --- | --- |",
      "| F2 | Critical | Bugs | `src/orders/cancel.ts:42` | Hole | Fixed |",
      "| F1 | Low | Bugs | `src/orders/cancel.ts:42` | Name | Left |",
    ]);
  });

  it("keeps a reviewer's text from breaking the table, notifying anyone or hiding a comment", () => {
    const [one] = numberFindings([finding({ title: "a | b @someone <!-- x --> `c`\nnext", place: "p|q" })], 1, 0);
    const row = findingsTable([{ ...one!, outcome: "argued", reason: "no | way" }]).split("\n")[2]!;
    expect(row).toBe("| F1 | High | Bugs | `p\\|q` | a \\| b @​someone <​!-- x --​> 'c' next | Argued: no \\| way |");
  });

  it("says when there is nothing", () => {
    expect(findingsTable([])).toBe("The review found nothing to report.");
  });
});

describe("a pull request's kept review", () => {
  const kept: KeptPullReview = {
    v: 1,
    repo: "acme/api",
    pull: 12,
    runId: "0123456789ab",
    sha: "a".repeat(40),
    at: "2026-12-11T10:00:00.000Z",
    by: "Codex · High effort",
    rubric: "ap-feature",
    rounds: 2,
    didNotRun: null,
    findings: [
      { ...numberFindings([finding()], 1, 0)[0]!, outcome: "left" },
      { ...numberFindings([finding({ severity: "low" })], 1, 1)[0]!, outcome: "left" },
    ],
  };

  it("is kept per pull request and reads back", () => {
    expect(pullReviewKey({ owner: "acme", name: "api" }, 12)).toBe("config/skills/reviews/acme/api/12.json");
    expect(readKeptPullReview(JSON.parse(JSON.stringify(kept)))).toEqual(kept);
  });

  it("is refused when any part is not well formed", () => {
    expect(readKeptPullReview({ ...kept, v: 2 })).toBeNull();
    expect(readKeptPullReview({ ...kept, rounds: 4 })).toBeNull();
    expect(readKeptPullReview({ ...kept, rubric: "team-task" })).toBeNull();
    expect(readKeptPullReview({ ...kept, findings: [{ ...kept.findings[0], outcome: undefined }] })).toBeNull();
  });

  it("shows on the ticket page with its open count", () => {
    const shown = pullFindingsOf(kept);
    expect(shown.open).toBe(1);
    expect(shown.findings[0]).toEqual({ id: "F1", severity: "high", dimension: "bugs", title: finding().title, place: finding().place, outcome: "left" });
  });
});

describe("the run page's skill line and review cards", () => {
  const line: SkillLine = {
    skill: "ap-feature",
    owner: "autopilot",
    why: "default",
    fallback: null,
    rubric: "ap-feature",
    missed: null,
    author: "Opus 5.5 · Max effort",
    planReviewer: "Codex · High effort",
    codeReviewer: "Codex · High effort",
  };
  const card: ReviewCard = {
    role: "code",
    by: "Codex · High effort",
    rubric: "ap-feature",
    round: 1,
    findings: numberFindings([finding()], 1, 0).map(shownFinding),
    more: 0,
  };
  const base = { v: 1, seq: 1, ts: "2026-12-11T10:00:00.000Z", runId: "0123456789ab", phase: 0, kind: "run", title: "Skills", doing: "" };

  it("say which skill and who does what", () => {
    expect(skillLineText(line)).toBe(
      "Uses Autopilot's skill ap-feature. Written by Opus 5.5 · Max effort. Plan and code reviewed by Codex · High effort, with ap-feature's rubrics.",
    );
    expect(skillLineText({ ...line, skill: null, owner: "repository", why: "repository", fallback: "ap-feature", missed: { skill: "ap-old", why: "off" } })).toBe(
      "The skill ap-old picked for this ticket is switched off for this repository. Claude uses the repository's skill that fits, or else Autopilot's ap-feature. Written by Opus 5.5 · Max effort. Plan and code reviewed by Codex · High effort, with ap-feature's rubrics.",
    );
    expect(skillLineText({ ...line, skill: "team-task", owner: "repository", why: "picked" })).toContain("Uses the repository's skill team-task.");
    expect(reviewCardTitle(card)).toBe("Code review by Codex · High effort");
    expect(reviewCardTitle({ ...card, role: "plan", round: 2 })).toBe("Plan review by Codex · High effort, second round");
    expect(reviewCardTitle({ ...card, settled: true })).toBe("What became of the code review's findings");
  });

  it("travel on events, and are dropped, not the event, when not well formed", () => {
    expect(readRunEvent({ ...base, skillLine: line })?.skillLine).toEqual(line);
    expect(readRunEvent({ ...base, kind: "review", phase: 5, verdict: "changes", reviewCard: card })?.reviewCard).toEqual(card);
    const dropped = readRunEvent({ ...base, skillLine: { ...line, rubric: "team-task" }, reviewCard: { ...card, role: "other" } });
    expect(dropped).not.toBeNull();
    expect(dropped?.skillLine).toBeUndefined();
    expect(dropped?.reviewCard).toBeUndefined();
  });

  it("are cut to fit an event: the worst findings kept, the rest counted", () => {
    const many = numberFindings(
      Array.from({ length: 20 }, (_, i) => finding({ severity: i === 19 ? "critical" : "low", title: "t".repeat(160) })),
      1,
      0,
    ).map(shownFinding);
    const fitted = fitRunEvent({ ...(base as unknown as RunEvent), kind: "review", verdict: "changes", reviewCard: { ...card, findings: many } });
    expect(fitted.reviewCard?.findings).toHaveLength(SKILL_EVENT_LIMITS.findings);
    expect(fitted.reviewCard?.findings[0]?.severity).toBe("critical");
    expect(fitted.reviewCard?.more).toBe(8);
    expect(readRunEvent(JSON.parse(JSON.stringify(fitted)))?.reviewCard).toEqual(fitted.reviewCard);
  });
});
