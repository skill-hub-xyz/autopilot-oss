import { describe, expect, it } from "vitest";
import { GITHUB_LOGIN } from "../src/session";
import {
  ASK_LIMITS,
  OWN_READS,
  EVENT_LIMITS,
  EVENT_LINE_BYTES,
  LOGIN,
  AUTO_BY,
  PLAN_VERDICTS,
  REVIEW_VERDICTS,
  RUN_AUTO_OFF,
  answerExcerpt,
  answerForClaude,
  answerLength,
  answerParts,
  answerSummary,
  autoAnswerOf,
  checkAnswer,
  checkMessage,
  checkPlan,
  checkQuestions,
  excerpt,
  parseRunEventLine,
  readAnswerRecord,
  readAsk,
  readPendingAsk,
  readShownAsk,
  readAskPlan,
  readRunEvent,
  readSessionMessage,
  withReview,
  type Ask,
  type AskAnswer,
  type AskQuestion,
} from "../src/screens";
import { HISTORY_LIMITS, handover, readHistory, readLedger, shortenAnswer, wholeAnswerKey, withEntry } from "../src/history";

const question = {
  question: "After installing from an invite, what should the user see first?",
  header: "First screen",
  options: [
    { label: "Join your project card", description: "Uses the code the invite link carries." },
    { label: "Open the project", description: "Skips the welcome screen." },
  ],
};

const asked: Ask = { askId: "a0123456789ab", kind: "questions", questions: [question] };
const planned: Ask = {
  askId: "a0123456789ac",
  kind: "plan",
  plan: { summary: "Keep the project code through the install.", steps: ["Keep the code", "Show the card"] },
};

describe("Claude's questions", () => {
  it("takes 1 to 4 questions, each with 2 to 4 options, trimmed", () => {
    const checked = checkQuestions([{ ...question, question: `  ${question.question}  ` }]);
    expect(checked).toEqual({ ok: true, value: [question] });
    expect(checkQuestions([]).ok).toBe(false);
    expect(checkQuestions(Array.from({ length: 5 }, (_, i) => ({ ...question, question: `Q${i}` }))).ok).toBe(false);
  });

  it("says what to fix, for Claude to read", () => {
    const one = checkQuestions([{ ...question, options: [{ label: "Only" }] }]);
    expect(one).toEqual({ ok: false, why: expect.stringContaining("2 to 4 options") });
    const same = checkQuestions([{ ...question, options: [{ label: "Yes" }, { label: "yes" }] }]);
    expect(same).toEqual({ ok: false, why: expect.stringContaining("repeats another option") });
    const long = checkQuestions([{ ...question, header: "Far too long a header" }]);
    expect(long).toEqual({ ok: false, why: expect.stringContaining("header") });
    expect(checkQuestions([question, { ...question }])).toEqual({ ok: false, why: expect.stringContaining("repeats") });
  });

  it("keeps multiSelect only when it is true, and blank descriptions out", () => {
    const checked = checkQuestions([{ ...question, multiSelect: false, options: [{ label: "A", description: " " }, { label: "B" }] }]);
    expect(checked).toEqual({ ok: true, value: [{ question: question.question, header: "First screen", options: [{ label: "A" }, { label: "B" }] }] });
    expect(checkQuestions([{ ...question, multiSelect: "yes" }]).ok).toBe(false);
  });
});

describe("Claude's plan", () => {
  it("takes a summary and 1 to 12 steps", () => {
    expect(checkPlan({ summary: " Do it ", steps: [" one ", "two"], doneWhen: "" })).toEqual({
      ok: true,
      value: { summary: "Do it", steps: ["one", "two"] },
    });
    expect(checkPlan({ summary: "Do it", steps: [] }).ok).toBe(false);
    expect(checkPlan({ summary: "Do it", steps: Array.from({ length: ASK_LIMITS.steps + 1 }, () => "x") }).ok).toBe(false);
    expect(checkPlan({ summary: "", steps: ["x"] }).ok).toBe(false);
  });

  it("refuses a review Claude wrote in: Codex's verdict is Autopilot's to add", () => {
    expect(checkPlan({ summary: "s", steps: ["x"], review: { verdict: "approved", note: "Fine" } })).toEqual({
      ok: false,
      why: expect.stringContaining("Leave review out"),
    });
    const reviewed = withReview({ summary: "s", steps: ["x"] }, { verdict: "approved", note: " Fine " });
    expect(reviewed).toEqual({ summary: "s", steps: ["x"], review: { verdict: "approved", note: "Fine" } });
    expect(readAskPlan(reviewed)).toEqual(reviewed);
    expect(readAskPlan({ summary: "s", steps: ["x"], review: { verdict: "great" } })).toBeNull();
    expect([...PLAN_VERDICTS]).toEqual([...REVIEW_VERDICTS]);
  });

  it("keeps every ask small enough for its event line, in any script", () => {
    // Three bytes a character: within every count, too long in bytes.
    const wide = "界";
    const plan = { summary: wide.repeat(ASK_LIMITS.summary), steps: Array.from({ length: ASK_LIMITS.steps }, () => wide.repeat(ASK_LIMITS.step)), doneWhen: wide.repeat(ASK_LIMITS.doneWhen) };
    expect(checkPlan(plan)).toEqual({ ok: false, why: expect.stringContaining("too long in all") });
    const questions = Array.from({ length: 4 }, (_, i) => ({
      question: `${i}${wide.repeat(ASK_LIMITS.question - 1)}`,
      options: Array.from({ length: 4 }, (_, j) => ({ label: `${j}${wide.repeat(ASK_LIMITS.label - 1)}`, description: wide.repeat(ASK_LIMITS.description) })),
    }));
    expect(checkQuestions(questions)).toEqual({ ok: false, why: expect.stringContaining("too long in all") });
    // The biggest plan that passes, with the longest review, still fits once Autopilot adds it.
    const fits = { summary: wide.repeat(1_000), steps: Array.from({ length: 6 }, () => wide.repeat(ASK_LIMITS.step)) };
    expect(checkPlan(fits).ok).toBe(true);
    const reviewed = withReview(fits, { verdict: "changes", note: "\u0001".repeat(ASK_LIMITS.reviewNote) });
    expect(new TextEncoder().encode(JSON.stringify(reviewed)).length).toBeLessThanOrEqual(ASK_LIMITS.bytes);
    expect(readAskPlan(reviewed)).not.toBeNull();
  });
});

describe("an ask as it is kept", () => {
  it("reads back a pending ask, and refuses a bad id", () => {
    const pending = { ...asked, v: 1, runId: "0123456789ab", askedAt: "2026-12-09T04:00:00.000Z", waitUntil: "2026-12-09T06:00:00.000Z", ticket: "ENG-617", repo: "acme/app" };
    expect(readPendingAsk(pending)).toEqual(pending);
    expect(readPendingAsk({ ...pending, askId: "x1" })).toBeNull();
    expect(readPendingAsk({ ...pending, v: 2 })).toBeNull();
    expect(readAsk(planned)).toEqual(planned);
  });

  it("reads a page's ask with the answer kept for it only when the run left it for later, and never from a kept record", () => {
    const parked = { ...asked, v: 1, runId: "0123456789ab", askedAt: "2026-12-09T04:00:00.000Z", waitUntil: "2026-12-09T06:00:00.000Z", parkedAt: "2026-12-09T06:00:00.000Z" };
    const kept = { v: 1, askId: asked.askId, answer: { kind: "questions", answers: [{ picked: ["Open the project"] }] }, by: "octo-cat", at: "2026-12-09T07:00:00.000Z" };
    expect(readShownAsk({ ...parked, kept })).toEqual({ ...parked, kept });
    // Not left for later, another ask's, or an answer the ask does not take: the ask without it.
    const { parkedAt: _at, ...waiting } = parked;
    expect(readShownAsk({ ...waiting, kept })).toEqual(waiting);
    expect(readShownAsk({ ...parked, kept: { ...kept, askId: "a0000000000ff" } })).toEqual(parked);
    expect(readShownAsk({ ...parked, kept: { ...kept, answer: { kind: "questions", answers: [{ picked: ["Nope"] }] } } })).toEqual(parked);
    // A kept pending ask never carries one: what the worker and the answer route read.
    expect(readPendingAsk({ ...parked, kept })).toEqual(parked);
  });
});

describe("the person's answer", () => {
  it("picks only the question's own options, one unless it takes several", () => {
    expect(checkAnswer({ kind: "questions", answers: [{ picked: ["Open the project"] }] }, asked)).toEqual({
      ok: true,
      value: { kind: "questions", answers: [{ picked: ["Open the project"] }] },
    });
    expect(checkAnswer({ kind: "questions", answers: [{ picked: ["Something else"] }] }, asked).ok).toBe(false);
    expect(checkAnswer({ kind: "questions", answers: [{ picked: ["Open the project", "Join your project card"] }] }, asked).ok).toBe(false);
    const several: Ask = { ...asked, questions: [{ ...question, multiSelect: true }] } as Ask;
    expect(checkAnswer({ kind: "questions", answers: [{ picked: ["Open the project", "Join your project card"] }] }, several).ok).toBe(true);
  });

  it("takes the person's own words alone, but not an empty answer", () => {
    expect(checkAnswer({ kind: "questions", answers: [{ picked: [], own: " Ask the admin " }] }, asked)).toEqual({
      ok: true,
      value: { kind: "questions", answers: [{ picked: [], own: "Ask the admin" }] },
    });
    expect(checkAnswer({ kind: "questions", answers: [{ picked: [], own: " " }] }, asked).ok).toBe(false);
    expect(checkAnswer({ kind: "questions", answers: [] }, asked).ok).toBe(false);
    expect(checkAnswer({ kind: "plan", approved: true }, asked).ok).toBe(false);
  });

  it("approves a plan, or asks for changes in words", () => {
    expect(checkAnswer({ kind: "plan", approved: true }, planned)).toEqual({ ok: true, value: { kind: "plan", approved: true } });
    expect(checkAnswer({ kind: "plan", approved: false, feedback: " No backend change " }, planned)).toEqual({
      ok: true,
      value: { kind: "plan", approved: false, feedback: "No backend change" },
    });
    expect(checkAnswer({ kind: "plan", approved: false }, planned).ok).toBe(false);
  });

  it("names people by the same login rule as a signed-in session", () => {
    expect(LOGIN.source).toBe(GITHUB_LOGIN.source);
    expect(LOGIN.test("user-")).toBe(false);
    expect(LOGIN.test("a")).toBe(true);
  });

  it("is kept with who gave it, and read back only for its own ask", () => {
    const record = { v: 1, askId: asked.askId, answer: { kind: "questions", answers: [{ picked: ["Open the project"] }] }, by: "mona-lisa", at: "2026-12-09T04:10:00.000Z" };
    expect(readAnswerRecord(record, asked)).toEqual(record);
    expect(readAnswerRecord(record, planned)).toBeNull();
    expect(readAnswerRecord({ ...record, by: "not a login" }, asked)).toBeNull();
  });

  it("is told to Claude in full, and to the transcript in a few words", () => {
    const answer = { kind: "questions" as const, answers: [{ picked: ["Open the project"], own: "after sign-in" }] };
    expect(answerForClaude(asked, answer, "mona-lisa")).toBe(
      `mona-lisa answered:\n\nQ: ${question.question}\nA: Open the project\nIn their words: after sign-in`,
    );
    expect(answerSummary(asked, answer)).toBe("Open the project · after sign-in");
    expect(answerForClaude(planned, { kind: "plan", approved: true }, "mona-lisa")).toBe("mona-lisa approved the plan. Implement it now.");
    expect(answerForClaude(planned, { kind: "plan", approved: false, feedback: "Smaller" }, "a")).toContain("send it again with the plan tool");
  });
});

describe("a message to Claude", () => {
  it("is trimmed text of at most the limit", () => {
    expect(checkMessage("  Use the new card  ")).toEqual({ ok: true, value: "Use the new card" });
    expect(checkMessage(" ").ok).toBe(false);
    expect(checkMessage("x".repeat(ASK_LIMITS.message + 1)).ok).toBe(false);
    expect(readSessionMessage({ seq: 1, text: "Hi", by: "mona-lisa", at: "2026-12-09T04:10:00.000Z" })).toEqual({
      seq: 1,
      text: "Hi",
      by: "mona-lisa",
      at: "2026-12-09T04:10:00.000Z",
    });
    expect(readSessionMessage({ seq: 0, text: "Hi", by: "mona-lisa", at: "2026-12-09T04:10:00.000Z" })).toBeNull();
    expect(readSessionMessage({ seq: 2 ** 53, text: "Hi", by: "mona-lisa", at: "2026-12-09T04:10:00.000Z" })).toBeNull();
  });
});

describe("the session's events", () => {
  const base = { v: 1, seq: 4, ts: "2026-12-09T04:10:00.000Z", runId: "0123456789ab", phase: 1, title: "Claude asks", doing: "Waiting for you" };

  it("carries the ask on an ask event, and refuses one without", () => {
    expect(readRunEvent({ ...base, kind: "ask", ask: asked })).toMatchObject({ kind: "ask", ask: asked });
    expect(readRunEvent({ ...base, kind: "ask" })).toBeNull();
    expect(readRunEvent({ ...base, kind: "ask", ask: { ...asked, askId: "nope" } })).toBeNull();
  });

  it("links an answer to its ask, and names who gave it", () => {
    const line = JSON.stringify({ ...base, kind: "answer", askId: asked.askId, by: "mona-lisa", note: "Open the project" });
    expect(parseRunEventLine(line)).toMatchObject({ kind: "answer", askId: asked.askId, by: "mona-lisa" });
    expect(readRunEvent({ ...base, kind: "answer" })).toBeNull();
    // A person's words need the person and the words.
    expect(readRunEvent({ ...base, kind: "answer", askId: asked.askId, note: "Open the project" })).toBeNull();
    expect(readRunEvent({ ...base, kind: "answer", askId: asked.askId, by: "mona-lisa" })).toBeNull();
    expect(readRunEvent({ ...base, kind: "message", by: "mona-lisa", note: " " })).toBeNull();
    expect(readRunEvent({ ...base, kind: "message", by: "user-", note: "Hi" })).toBeNull();
  });

  it("keeps a message's writer and the skill in use, when they read right", () => {
    expect(readRunEvent({ ...base, kind: "message", by: "mona-lisa", note: "Hi" })).toMatchObject({ by: "mona-lisa" });
    expect(readRunEvent({ ...base, kind: "run", skill: "team-task" })).toMatchObject({ skill: "team-task" });
    expect(readRunEvent({ ...base, kind: "run", skill: "../x" })).not.toHaveProperty("skill");
  });
});

describe("long answers", () => {
  const four: Ask = {
    askId: "a0123456789ad",
    kind: "questions",
    questions: [1, 2, 3, 4].map((n) => ({ question: `Which field is part ${n}?`, options: [{ label: "This" }, { label: "That" }] })),
  };
  /** The most a person may write, in a script of three bytes a character. */
  const LONG = "語".repeat(ASK_LIMITS.own);

  it("take 50,000 characters of the person's own words for each question, and as much for a plan's changes and a message", () => {
    expect([ASK_LIMITS.own, ASK_LIMITS.feedback, ASK_LIMITS.message]).toEqual([50_000, 50_000, 50_000]);
    const all = checkAnswer({ kind: "questions", answers: four.kind === "questions" ? four.questions.map(() => ({ picked: [], own: LONG })) : [] }, four);
    expect(all.ok).toBe(true);
    // Four of them, as kept, stay well under the 1 MB the bucket's reader takes, with the ask.
    expect(new TextEncoder().encode(JSON.stringify(all.ok ? all.value : null)).length).toBeLessThan(ASK_LIMITS.answerBytes);
    expect(ASK_LIMITS.answerBytes + ASK_LIMITS.bytes * 2).toBeLessThan(1_000_000);
    expect(checkAnswer({ kind: "questions", answers: [{ picked: [], own: `${LONG}x` }] }, asked)).toEqual({
      ok: false,
      why: "The question's answer is too long: at most 50,000 characters.",
    });
    expect(checkAnswer({ kind: "plan", approved: false, feedback: LONG }, planned).ok).toBe(true);
    expect(checkAnswer({ kind: "plan", approved: false, feedback: `${LONG}x` }, planned).ok).toBe(false);
    expect(checkMessage(LONG).ok).toBe(true);
    // What Claude may ask is not raised.
    expect([ASK_LIMITS.question, ASK_LIMITS.inputBytes]).toEqual([300, 9_000]);
  });

  it("refuse a whole answer past its bytes, however each part fits", () => {
    // Control characters, which JSON escapes to six bytes each, are dropped: none is left to count.
    const escaped = `a${"\u0001".repeat(ASK_LIMITS.own)}`;
    const plain = checkAnswer({ kind: "questions", answers: [0, 1, 2, 3].map(() => ({ picked: [], own: escaped })) }, four);
    expect(plain).toEqual({ ok: true, value: { kind: "questions", answers: [0, 1, 2, 3].map(() => ({ picked: [], own: "a" })) } });
    // Half a pair is made whole (three bytes), and a tab and line breaks stay.
    const odd = checkAnswer({ kind: "questions", answers: [0, 1, 2, 3].map(() => ({ picked: [], own: "\ud800x\ty\nz" })) }, four);
    expect(odd.ok && odd.value.kind === "questions" && odd.value.answers[0]!.own).toBe("\ufffdx\ty\nz");
    // The bytes are counted all the same: here against what a run reads.
    const bytes = { ...OWN_READS, answerBytes: 1_000 };
    const checked = checkAnswer({ kind: "questions", answers: [0, 1, 2, 3].map(() => ({ picked: [], own: '"'.repeat(200) })) }, four, bytes);
    expect(checked).toEqual({ ok: false, why: "The answer is more than this run can read. Make it shorter, or send it once the run has paused with its question." });
  });

  it("are shown by their start, each question's line its share, with how long the whole is", () => {
    const answer = { kind: "questions" as const, answers: [0, 1, 2, 3].map((i) => ({ picked: i === 0 ? ["This"] : [], own: LONG })) };
    const said = answerExcerpt(four, answer, EVENT_LIMITS.note);
    expect(said.whole).toBe(4 * ASK_LIMITS.own);
    expect(said.note.length).toBeLessThanOrEqual(EVENT_LIMITS.note);
    const lines = said.note.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.every((line) => line.endsWith("…"))).toBe(true);
    expect(lines[0]!.startsWith("This · 語")).toBe(true);
    // Its event fits a line in the worst script, with room to spare.
    expect(new TextEncoder().encode(said.note).length * 3).toBeLessThan(EVENT_LINE_BYTES);
    expect(answerExcerpt(asked, { kind: "questions", answers: [{ picked: ["Open the project"] }] }, 1_500)).toEqual({ note: "Open the project" });
    const plan = answerExcerpt(planned, { kind: "plan", approved: false, feedback: LONG }, 1_500);
    expect(plan.note.startsWith("Asked for changes: 語")).toBe(true);
    expect(plan.note.length).toBeLessThanOrEqual(1_500);
    expect(answerLength({ kind: "plan", approved: true })).toBe(0);
    // A pasted text of many lines still gives one line for each question, its start run together.
    const pasted = Array.from({ length: 2_000 }, (_, i) => `- field ${i}: kept`).join("\n");
    const two = answerExcerpt(four, { kind: "questions", answers: [{ picked: [], own: pasted }, { picked: ["That"] }] }, 1_500);
    expect(two.note.split("\n")).toEqual([expect.stringMatching(/^- field 0: kept - field 1: kept .*…$/), "That"]);
    // A cut never leaves half of a pair of UTF-16 units.
    expect(excerpt("a😀b", 2)).toBe("a…");
  });

  it("go to Claude in parts the worker can hand over as a file, and whole in place as before", () => {
    const answer = { kind: "questions" as const, answers: [{ picked: ["Open the project"], own: "after sign-in" }] };
    expect(answerParts(asked, answer, "octo-cat")).toEqual({
      lead: "octo-cat answered",
      whole: `Q: ${question.question}\nA: Open the project\nIn their words: after sign-in`,
    });
    expect(answerForClaude(asked, answer, "octo-cat")).toBe(`octo-cat answered:\n\nQ: ${question.question}\nA: Open the project\nIn their words: after sign-in`);
    expect(answerParts(planned, { kind: "plan", approved: true }, "octo-cat")).toBeNull();
    expect(answerForClaude(planned, { kind: "plan", approved: true }, "octo-cat")).toBe("octo-cat approved the plan. Implement it now.");
  });

  it("are kept in the ticket's history by their start, marked cut, and handed whole besides when given", () => {
    const answer = { kind: "questions" as const, answers: [{ picked: [], own: LONG }] };
    const short = shortenAnswer(answer);
    expect(short.cut).toBe(true);
    expect(short.answer.kind === "questions" && short.answer.answers[0]!.own!.length).toBeLessThanOrEqual(HISTORY_LIMITS.answer);
    expect(shortenAnswer({ kind: "questions", answers: [{ picked: ["This"] }] }).cut).toBe(false);
    const at = "2026-12-12T10:00:00.000Z";
    const entry = { kind: "answer" as const, runId: "0123456789ab", at, ask: asked, answer, by: "octo-cat" };
    const ledger = withEntry(readLedger(null, "ENG-7"), entry)!;
    expect(ledger.entries[0]).toMatchObject({ kind: "answer", cut: true });
    expect(JSON.stringify(ledger).length).toBeLessThan(5_000);
    const history = handover(ledger, [], { title: "t", description: "d" }, "bbbbbbbbbbbb")!;
    expect(history.answered[0]).toMatchObject({ cut: true });
    // The control function adds the whole; the worker reads it back only for an answer held cut.
    const read = readHistory({ ...history, whole: [{ askId: asked.askId, answer }, { askId: "a0000000000ff", answer }] })!;
    expect(read.whole).toEqual([{ askId: asked.askId, answer }]);
    expect(wholeAnswerKey("ENG-7", asked.askId)).toBe(`config/tickets/ENG-7/answers/${asked.askId}.json`);
    expect(() => wholeAnswerKey("ENG-7", "../x")).toThrow("Not an ask id");
  });
});

describe("Claude's recommended answers and Autopilot's own answers", () => {
  const recommending: AskQuestion = {
    ...question,
    options: [{ ...question.options[0]!, recommended: true }, question.options[1]!],
  };
  const apps: AskQuestion = {
    question: "Which apps?",
    multiSelect: true,
    options: [{ label: "Web", recommended: true }, { label: "iOS", recommended: true }, { label: "Android" }],
  };
  const on = { approvePlans: true, takeRecommended: true };
  const reviewed = (verdict: "approved" | "changes" | "blocked" | "none" | null, note = "F1: say how the fallback is tested."): Ask => ({
    ...planned,
    plan: { ...planned.plan, ...(verdict === null ? {} : { review: { verdict, note } }) },
  } as Ask);

  it("takes the mark on an option, at most one where one option is picked, and never from the label", () => {
    const kept = checkQuestions([recommending, apps]);
    expect(kept.ok && kept.value[0]!.options.map((option) => option.recommended)).toEqual([true, undefined]);
    expect(kept.ok && kept.value[1]!.options.filter((option) => option.recommended).map((option) => option.label)).toEqual(["Web", "iOS"]);
    // false is no mark, and is not kept.
    const unmarked = checkQuestions([{ ...question, options: question.options.map((option) => ({ ...option, recommended: false })) }]);
    expect(unmarked.ok && unmarked.value[0]!.options.some((option) => "recommended" in option)).toBe(false);
    expect(checkQuestions([{ ...question, options: question.options.map((option) => ({ ...option, recommended: true })) }])).toEqual({
      ok: false,
      why: "Question 1 takes one option, so mark at most one as recommended.",
    });
    expect(checkQuestions([{ ...question, options: [{ ...question.options[0]!, recommended: "yes" }, question.options[1]!] }])).toEqual({
      ok: false,
      why: "Question 1, option 1's recommended must be true or false.",
    });
    // A label that says it is recommended is only a label.
    const worded = checkQuestions([{ ...question, options: [{ label: "Open the project (Recommended)" }, { label: "Wait" }] }]);
    expect(worded.ok && autoAnswerOf({ askId: asked.askId, kind: "questions", questions: worded.value }, on)).toBeNull();
  });

  it("leaves an ask's identity as it was: a mark changes neither the labels nor what an answer may pick", () => {
    const marked: Ask = { ...asked, questions: [recommending] };
    const answer = { kind: "questions", answers: [{ picked: ["Open the project"] }] };
    expect(checkAnswer(answer, marked)).toEqual(checkAnswer(answer, asked));
    expect(readAsk(marked)).toEqual(marked);
    // An ask from before the mark reads as it always did.
    expect(readAsk(asked)).toEqual(asked);
  });

  it("answers questions with exactly the recommended options, only when every question has one and the switch is on", () => {
    const both: Ask = { askId: asked.askId, kind: "questions", questions: [recommending, apps] };
    expect(autoAnswerOf(both, on)).toEqual({ kind: "questions", answers: [{ picked: ["Join your project card"] }, { picked: ["Web", "iOS"] }] });
    expect(autoAnswerOf(both, { ...on, takeRecommended: false })).toBeNull();
    expect(autoAnswerOf(both, RUN_AUTO_OFF)).toBeNull();
    // One question without a mark: the whole ask waits for a person.
    expect(autoAnswerOf({ ...both, questions: [recommending, { ...apps, options: apps.options.map(({ label }) => ({ label })) }] }, on)).toBeNull();
    expect(autoAnswerOf(asked, on)).toBeNull();
    // The answer is one a person could have given.
    expect(checkAnswer(autoAnswerOf(both, on), both).ok).toBe(true);
  });

  it("approves a plan Codex reviewed, approved or with changes, and leaves one with no review or a blocked one", () => {
    expect(autoAnswerOf(reviewed("approved"), on)).toEqual({ kind: "plan", approved: true });
    expect(autoAnswerOf(reviewed("changes"), on)).toEqual({ kind: "plan", approved: true });
    expect(autoAnswerOf(reviewed(null), on)).toBeNull();
    expect(autoAnswerOf(reviewed("none"), on)).toBeNull();
    expect(autoAnswerOf(reviewed("blocked"), on)).toBeNull();
    expect(autoAnswerOf(reviewed("approved"), { ...on, approvePlans: false })).toBeNull();
    // Questions are the other switch's: the plan's switch takes none.
    expect(autoAnswerOf({ askId: asked.askId, kind: "questions", questions: [recommending] }, { approvePlans: true, takeRecommended: false })).toBeNull();
  });

  it("is kept marked as Autopilot's, and read back with its mark", () => {
    const record = { v: 1, askId: planned.askId, answer: { kind: "plan", approved: true }, by: AUTO_BY, at: "2026-12-30T04:10:00.000Z", auto: true };
    expect(readAnswerRecord(record, planned)).toEqual(record);
    // Only true marks it: anything else is a record without the mark.
    const { auto: _mark, ...unmarked } = record;
    expect(readAnswerRecord({ ...record, auto: "yes" }, planned)).toEqual(unmarked);
  });

  it("is read by a worker from before the switches as a person's answer, and goes on", () => {
    // That worker's reader, word for word as it was (24ce2ca8): it never looks at the mark.
    const before = (value: unknown, ask: Ask) => {
      if (typeof value !== "object" || value === null) return null;
      const v = value as Record<string, unknown>;
      if (v.v !== 1 || v.askId !== ask.askId) return null;
      if (typeof v.by !== "string" || !LOGIN.test(v.by) || typeof v.at !== "string" || Number.isNaN(Date.parse(v.at))) return null;
      const checked = checkAnswer(v.answer, ask);
      return checked.ok ? { v: 1, askId: ask.askId, answer: checked.value, by: v.by, at: v.at } : null;
    };
    const kept = { v: 1, askId: planned.askId, answer: autoAnswerOf(reviewed("changes"), { approvePlans: true, takeRecommended: false }), by: AUTO_BY, at: "2026-12-30T04:10:00.000Z", auto: true };
    const read = before(JSON.parse(JSON.stringify(kept)), planned);
    expect(read).toEqual({ v: 1, askId: planned.askId, answer: { kind: "plan", approved: true }, by: "Autopilot", at: kept.at });
    // And tells Claude what it always told it, by the name kept.
    expect(answerForClaude(planned, read!.answer, read!.by)).toBe("Autopilot approved the plan. Implement it now.");
  });

  it("tells Claude nobody was asked, with Codex's last notes to build by when the review still asked for changes", () => {
    const approved = answerForClaude(reviewed("changes"), { kind: "plan", approved: true }, AUTO_BY, true);
    expect(approved).toContain("Autopilot approved the plan by itself");
    expect(approved).toContain("without waiting for a person. Implement it now.");
    expect(approved).toContain("They are not a refusal: the plan stands approved.");
    expect(approved.endsWith("F1: say how the fallback is tested.")).toBe(true);
    // Codex approved it: nothing more to build by.
    expect(answerForClaude(reviewed("approved"), { kind: "plan", approved: true }, AUTO_BY, true)).not.toContain("Codex's last look");
    const both: Ask = { askId: asked.askId, kind: "questions", questions: [recommending] };
    const said = answerForClaude(both, autoAnswerOf(both, on)!, AUTO_BY, true);
    expect(said.startsWith("Nobody was asked: this Autopilot is set to take your recommended answers")).toBe(true);
    expect(said).toContain("A: Join your project card");
    expect(said.endsWith("Go on with these answers.")).toBe(true);
    // A person's answer reads as it always did.
    expect(answerForClaude(planned, { kind: "plan", approved: true }, "mona-lisa")).toBe("mona-lisa approved the plan. Implement it now.");
  });

  it("is marked on the session's answer event, and only there", () => {
    const base = { v: 1, seq: 4, ts: "2026-12-09T04:10:00.000Z", runId: "0123456789ab", phase: 2, title: "Autopilot approved the plan", doing: "Working" };
    expect(readRunEvent({ ...base, kind: "answer", askId: planned.askId, by: AUTO_BY, note: "Approved the plan", auto: true })).toMatchObject({ auto: true, by: AUTO_BY });
    expect(readRunEvent({ ...base, kind: "answer", askId: planned.askId, by: AUTO_BY, note: "Approved the plan", auto: "yes" })?.auto).toBeUndefined();
    expect(readRunEvent({ ...base, kind: "message", by: "mona-lisa", note: "Hi", auto: true })?.auto).toBeUndefined();
  });

  it("is kept in the ticket's history as Autopilot's, for the next run to say so", () => {
    const at = "2026-12-30T10:00:00.000Z";
    const answer: AskAnswer = { kind: "plan", approved: true };
    const ledger = withEntry(readLedger(null, "ENG-7"), { kind: "answer", runId: "0123456789ab", at, ask: reviewed("changes"), answer, by: AUTO_BY, auto: true })!;
    expect(readLedger(JSON.parse(JSON.stringify(ledger)), "ENG-7")?.entries[0]).toMatchObject({ auto: true });
    const history = handover(ledger, [], { title: "t", description: "d" }, "bbbbbbbbbbbb")!;
    expect(history.plan).toMatchObject({ by: AUTO_BY, auto: true });
    expect(readHistory(JSON.parse(JSON.stringify(history)))?.plan).toMatchObject({ auto: true });
  });
});
