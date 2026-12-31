import type { ReviewVerdict } from "./events";

/**
 * A session's questions and plans: what Claude Code asks the person through Autopilot's own
 * tools, and what comes back. Browser-safe.
 *
 * Claude asks with the worker's `ask` tool (questions, each with options) and sends its plan
 * with `plan`. The worker records the ask as the run's pending ask, and the session waits on it.
 * The session page and Home show it, and the person's answer goes back into the same Claude
 * Code session, which carries on from there. docs/sessions.md has the whole round trip.
 */

/** An ask's id, made by the worker. */
export const ASK_ID = /^a[0-9a-f]{12}$/;
/**
 * A GitHub login: who answered, or who wrote a message. The same rule as session.ts's
 * GITHUB_LOGIN, which this file cannot import (it is not browser-safe); a test holds them equal.
 */
export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
/** A skill's name as Claude Code gives it: a repository's own, or a plugin's (`plugin:skill`). */
export const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}(?::[a-z0-9][a-z0-9_-]{0,63})?$/i;

export const ASK_LIMITS = {
  questions: 4,
  minOptions: 2,
  options: 4,
  question: 300,
  header: 12,
  label: 80,
  description: 240,
  summary: 1_500,
  steps: 12,
  step: 300,
  doneWhen: 600,
  reviewNote: 1_500,
  /**
   * What the person sends, in characters: an answer in their own words (each question's), the
   * changes they ask of a plan, and a message to a running session. Long on purpose: a person
   * pastes a specification as an answer. Each reaches Claude whole (the worker hands a long one
   * over as a file), and the pages show it shortened, with a way to see all of it
   * (docs/sessions.md, "Long answers").
   */
  own: 50_000,
  feedback: 50_000,
  message: 50_000,
  /**
   * The most a whole answer may take as UTF-8 JSON: four answers of `own` in a script of three
   * bytes a character, with room to spare. It keeps the answer as kept (pending.json holds it and
   * the ask) under the 1 MB the bucket's reader takes.
   */
  answerBytes: 700_000,
  /**
   * The most Claude's questions or plan may take, as UTF-8 JSON. Characters are counted above,
   * but an event line is counted in bytes (EVENT_LINE_BYTES), and a plan written in a script of
   * three bytes a character would pass every count and still not fit: its event would be dropped.
   */
  inputBytes: 9_000,
  /** The most an ask may take as it is kept and shown: Claude's part plus Codex's review. */
  bytes: 14_000,
} as const;

/** What a worker reads an answer by: the limits its own build checks one with (checkAnswer). */
export interface AnswerReads {
  own: number;
  feedback: number;
  answerBytes: number;
}

/** What this build reads an answer by: the worker says it on each ask it opens. */
export const OWN_READS: AnswerReads = { own: ASK_LIMITS.own, feedback: ASK_LIMITS.feedback, answerBytes: ASK_LIMITS.answerBytes };

/**
 * What a worker that says nothing on its ask reads by: the limits every worker built from
 * 2026-12-12 (when they were raised to these) to the day workers began to say it. Fixed numbers,
 * not ASK_LIMITS: a later change to those must not change what such a worker is taken to read.
 */
export const UNSAID_READS: AnswerReads = { own: 50_000, feedback: 50_000, answerBytes: 700_000 };

/**
 * The limits an answer to `pending` is held to: the smaller of this build's and those its worker
 * reads by, while that worker waits on it. An ask left for later is answered into a new run, on
 * the current build: then this build's hold.
 */
export function readsFor(pending: Pick<PendingAsk, "reads" | "parkedAt">): AnswerReads {
  if (pending.parkedAt !== undefined) return OWN_READS;
  const theirs = pending.reads ?? UNSAID_READS;
  return {
    own: Math.min(OWN_READS.own, theirs.own),
    feedback: Math.min(OWN_READS.feedback, theirs.feedback),
    answerBytes: Math.min(OWN_READS.answerBytes, theirs.answerBytes),
  };
}

/** A worker's limits as its ask says them. Null when they are not limits. */
export function readReads(value: unknown): AnswerReads | null {
  if (!isRecord(value)) return null;
  const { own, feedback, answerBytes } = value;
  const fine = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  return fine(own) && fine(feedback) && fine(answerBytes) ? { own, feedback, answerBytes } : null;
}

/**
 * How long one coding run may wait on the person, all its asks together. Waiting does not use
 * up the run's working time: the worker stops that clock while an ask is open. A coding run's
 * token outlives the working time, the wait and the report (see launch.ts in the API).
 */
export const SESSION_WAIT_MINUTES = 120;

/** The verdicts a plan's review can carry: events.ts's REVIEW_VERDICTS (a test holds them equal). */
export const PLAN_VERDICTS: readonly ReviewVerdict[] = ["approved", "changes", "blocked"];

/**
 * The one question the repository check asks when it cannot tell which repository a ticket needs
 * (plan.ts's repoAskOf): kept and shown as a session's question left for later.
 */
export const REPO_QUESTION = "Which repository does this ticket need?";

/** Whether an ask is the repository check's one question. */
export const isRepoAsk = (ask: { kind: string; questions?: readonly { question: string }[] }): boolean =>
  ask.kind === "questions" && ask.questions?.length === 1 && ask.questions[0]!.question === REPO_QUESTION;

export const ASK_KINDS = ["questions", "plan"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

export interface AskOption {
  label: string;
  description?: string;
  /**
   * Claude recommends this option: the ask tool's mark, never read from the label. At most one on
   * a question where one option is picked; any number on one where several may be. A page shows
   * it as "Recommended", and with Settings, Runs' "Take Claude's recommended answers" on, an ask
   * whose every question has one is answered with them (autoAnswerOf). Left out by a worker from
   * before the mark, whose questions then wait for a person.
   */
  recommended?: true;
}

export interface AskQuestion {
  question: string;
  /** A short tag for the question, at most 12 characters. */
  header?: string;
  options: AskOption[];
  /** More than one option may be picked. */
  multiSelect?: boolean;
}

export interface AskPlan {
  summary: string;
  steps: string[];
  /** What is true when the work is done. */
  doneWhen?: string;
  /** Codex's look at the plan before it reached the person. */
  review?: { verdict: ReviewVerdict; note?: string };
}

export type Ask =
  | { askId: string; kind: "questions"; questions: AskQuestion[] }
  | { askId: string; kind: "plan"; plan: AskPlan };

/** The ask a session waits on: the worker records it, the screens show it. */
export type PendingAsk = Ask & {
  v: 1;
  runId: string;
  askedAt: string;
  /**
   * When the worker stops waiting. Then it leaves the ask for later (`parkedAt`), saves Claude's
   * work to the branch, and ends as a run that stopped to ask.
   */
  waitUntil: string;
  /**
   * When the worker left the ask for later: it stays open, the person may answer it any time,
   * and the answer starts the ticket's next run, which picks the session back up with it.
   */
  parkedAt?: string;
  ticket?: string;
  repo?: string;
  /** What the worker reads an answer by, as it said when it asked. Left out by a worker from before: UNSAID_READS. */
  reads?: AnswerReads;
  /**
   * Only on a page, never kept: the answer taken for an ask left for later whose run has not
   * started (the start was refused or failed). The card shows it, and one control starts the run
   * with it. Read by readShownAsk; readPendingAsk leaves it out.
   */
  kept?: AnswerRecord;
};

/** The answer to one question: the options picked, the person's own words, or both. */
export interface QuestionAnswer {
  picked: string[];
  own?: string;
}

export type AskAnswer =
  | { kind: "questions"; answers: QuestionAnswer[] }
  | { kind: "plan"; approved: true }
  | { kind: "plan"; approved: false; feedback: string };

/** An answer as it is kept: the first one given wins. */
export interface AnswerRecord {
  v: 1;
  askId: string;
  answer: AskAnswer;
  by: string;
  at: string;
  /**
   * Autopilot gave it by itself, by a switch in Settings, Runs (autoAnswerOf), and no person did:
   * `by` is then AUTO_BY. Every reader tells it from a person's by this mark, never by `by`. A
   * worker from before the switches reads such a record as it reads a person's: it never looks
   * at this field, and AUTO_BY is a login by its rule (LOGIN).
   */
  auto?: true;
}

/**
 * Who an answer Autopilot gave is by: the words a page, Claude and a worker from before the
 * switches say ("Autopilot approved the plan"). A login by LOGIN's rule, so such a worker takes
 * the record. Not the mark: `auto` is.
 */
export const AUTO_BY = "Autopilot";

/** The two switches of Settings, Runs that let Autopilot answer by itself. Both off by default. */
export interface RunAuto {
  /** Approve a plan once Codex has reviewed it, without waiting for a person. */
  approvePlans: boolean;
  /** Take Claude's recommended answers when every question of an ask has one. */
  takeRecommended: boolean;
}

export const RUN_AUTO_OFF: RunAuto = { approvePlans: false, takeRecommended: false };

/**
 * The answer Autopilot gives by itself to an ask the moment it is opened, when a switch of
 * Settings, Runs lets it; null when the ask waits for a person, as every ask did before.
 * - A plan, with "Approve plans automatically": approved when Codex's review of it was made, so
 *   it says approved or still asks for changes. A plan with no review (Codex did not run or gave
 *   no verdict), or one a review calls blocked, waits for a person.
 * - Questions, with "Take Claude's recommended answers": each question answered with exactly the
 *   option(s) Claude marked, no words of its own, only when every question has a mark. One
 *   question without a mark leaves the whole ask for a person: no half answers. The repository
 *   check's question carries no mark (plan.ts's repoAskOf has none to give), and is never one.
 */
export function autoAnswerOf(ask: Ask, on: RunAuto): AskAnswer | null {
  if (ask.kind === "plan") {
    const verdict = ask.plan.review?.verdict;
    return on.approvePlans && (verdict === "approved" || verdict === "changes") ? { kind: "plan", approved: true } : null;
  }
  if (!on.takeRecommended || isRepoAsk(ask)) return null;
  const answers: QuestionAnswer[] = [];
  for (const question of ask.questions) {
    const picked = question.options.filter((option) => option.recommended === true).map((option) => option.label);
    if (picked.length === 0 || (question.multiSelect !== true && picked.length > 1)) return null;
    answers.push({ picked });
  }
  return { kind: "questions", answers };
}

/** Something the person wrote to Claude while the session runs. */
export interface SessionMessage {
  seq: number;
  text: string;
  by: string;
  at: string;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; why: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fail = (why: string): { ok: false; why: string } => ({ ok: false, why });

const encodedBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** A number as the person reads it: 50,000. */
const count = (n: number): string => n.toLocaleString("en-US");

const TOO_MANY_BYTES = "The answer is too long in all: make it shorter.";

/**
 * What a person wrote, as it is kept: without control characters other than a tab and line
 * breaks, and with half a character pair made whole (U+FFFD). Neither has a use in an answer or a
 * message, and JSON writes each as six bytes: a text of them would take twice the bytes a kept
 * record allows for it (three a character).
 */
function plainText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

/** A person's text: as `required` or `optional` take it, made plain first. */
const plainOf = (value: unknown): unknown => (typeof value === "string" ? plainText(value) : value);

/** A required text: trimmed, not empty, not longer than `max`. */
function required(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed !== "" && trimmed.length <= max ? trimmed : null;
}

/** An optional text: undefined when missing or blank, null when it is not a text or too long. */
function optional(value: unknown, max: number): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  return trimmed.length <= max ? trimmed : null;
}

/**
 * Claude's questions, checked. `why` is said back to Claude, so it says what to fix.
 */
export function checkQuestions(value: unknown): Checked<AskQuestion[]> {
  const L = ASK_LIMITS;
  if (!Array.isArray(value) || value.length === 0 || value.length > L.questions) {
    return fail(`Ask 1 to ${L.questions} questions at a time.`);
  }
  const questions: AskQuestion[] = [];
  const seen = new Set<string>();
  for (const [i, entry] of value.entries()) {
    const n = `Question ${i + 1}`;
    if (!isRecord(entry)) return fail(`${n} is not an object with a question and its options.`);
    const question = required(entry.question, L.question);
    if (question === null) return fail(`${n} needs its text, at most ${L.question} characters.`);
    if (seen.has(question.toLowerCase())) return fail(`${n} repeats an earlier question.`);
    seen.add(question.toLowerCase());
    const header = optional(entry.header, L.header);
    if (header === null) return fail(`${n}'s header must be at most ${L.header} characters.`);
    if (entry.multiSelect !== undefined && typeof entry.multiSelect !== "boolean") {
      return fail(`${n}'s multiSelect must be true or false.`);
    }
    const options = entry.options;
    if (!Array.isArray(options) || options.length < L.minOptions || options.length > L.options) {
      return fail(`${n} needs ${L.minOptions} to ${L.options} options. The person can always answer in their own words too.`);
    }
    const labels = new Set<string>();
    const shaped: AskOption[] = [];
    for (const [j, option] of options.entries()) {
      const o = `${n}, option ${j + 1}`;
      if (!isRecord(option)) return fail(`${o} is not an object with a label.`);
      const label = required(option.label, L.label);
      if (label === null) return fail(`${o} needs a label, at most ${L.label} characters.`);
      if (labels.has(label.toLowerCase())) return fail(`${o} repeats another option's label.`);
      labels.add(label.toLowerCase());
      const description = optional(option.description, L.description);
      if (description === null) return fail(`${o}'s description must be at most ${L.description} characters.`);
      if (option.recommended !== undefined && typeof option.recommended !== "boolean") {
        return fail(`${o}'s recommended must be true or false.`);
      }
      shaped.push({ label, ...(description === undefined ? {} : { description }), ...(option.recommended === true ? { recommended: true } : {}) });
    }
    // One option is picked: one recommendation at most. Several may be: as many as Claude recommends.
    if (entry.multiSelect !== true && shaped.filter((option) => option.recommended === true).length > 1) {
      return fail(`${n} takes one option, so mark at most one as recommended.`);
    }
    questions.push({
      question,
      ...(header === undefined ? {} : { header }),
      options: shaped,
      ...(entry.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  if (encodedBytes(questions) > L.inputBytes) {
    return fail("The questions are too long in all: make them and their options shorter.");
  }
  return { ok: true, value: questions };
}

/**
 * Claude's plan, checked. `why` is said back to Claude. A plan from Claude carries no review:
 * Codex's verdict is Autopilot's to add (withReview), so one Claude wrote in is refused.
 */
export function checkPlan(value: unknown): Checked<AskPlan> {
  return shapePlan(value, false);
}

/** A plan as it is kept or shown, with Codex's review if it had one. Null when it is not one. */
export function readAskPlan(value: unknown): AskPlan | null {
  const checked = shapePlan(value, true);
  return checked.ok ? checked.value : null;
}

/**
 * Claude's plan with Codex's review added. The note is cut to fit: to its own limit, and so the
 * whole stays within what an ask may take.
 */
export function withReview(plan: AskPlan, review: { verdict: ReviewVerdict; note?: string }): AskPlan {
  const { review: _old, ...own } = plan;
  let note = review.note?.trim().slice(0, ASK_LIMITS.reviewNote) ?? "";
  for (;;) {
    const next: AskPlan = { ...own, review: { verdict: review.verdict, ...(note === "" ? {} : { note }) } };
    if (note === "" || encodedBytes(next) <= ASK_LIMITS.bytes) return next;
    note = note.slice(0, Math.floor(note.length * 0.8)).trimEnd();
  }
}

function shapePlan(value: unknown, stored: boolean): Checked<AskPlan> {
  const L = ASK_LIMITS;
  if (!isRecord(value)) return fail("Send the plan as a summary and its steps.");
  const summary = required(value.summary, L.summary);
  if (summary === null) return fail(`The plan needs a summary, at most ${L.summary} characters.`);
  const steps = value.steps;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > L.steps) {
    return fail(`The plan needs 1 to ${L.steps} steps.`);
  }
  const shaped: string[] = [];
  for (const [i, step] of steps.entries()) {
    const text = required(step, L.step);
    if (text === null) return fail(`Step ${i + 1} needs its text, at most ${L.step} characters.`);
    shaped.push(text);
  }
  const doneWhen = optional(value.doneWhen, L.doneWhen);
  if (doneWhen === null) return fail(`doneWhen must be at most ${L.doneWhen} characters.`);
  let review: AskPlan["review"];
  if (value.review !== undefined && !stored) {
    return fail("Leave review out: Autopilot adds Codex's review of the plan itself.");
  }
  if (value.review !== undefined) {
    if (!isRecord(value.review) || !(PLAN_VERDICTS as readonly unknown[]).includes(value.review.verdict)) {
      return fail("The plan's review is not one Autopilot made.");
    }
    const note = optional(value.review.note, L.reviewNote);
    if (note === null) return fail("The plan's review note is too long.");
    review = { verdict: value.review.verdict as ReviewVerdict, ...(note === undefined ? {} : { note }) };
  }
  const plan: AskPlan = {
    summary,
    steps: shaped,
    ...(doneWhen === undefined ? {} : { doneWhen }),
    ...(review === undefined ? {} : { review }),
  };
  if (encodedBytes(plan) > (stored ? L.bytes : L.inputBytes)) {
    return fail("The plan is too long in all: shorten its summary and steps.");
  }
  return { ok: true, value: plan };
}

/** An ask as an event or a record carries it. Null when it is not one. */
export function readAsk(value: unknown): Ask | null {
  if (!isRecord(value) || typeof value.askId !== "string" || !ASK_ID.test(value.askId)) return null;
  if (value.kind === "questions") {
    const checked = checkQuestions(value.questions);
    return checked.ok ? { askId: value.askId, kind: "questions", questions: checked.value } : null;
  }
  if (value.kind === "plan") {
    const plan = readAskPlan(value.plan);
    return plan === null ? null : { askId: value.askId, kind: "plan", plan };
  }
  return null;
}

const RUN_ID = /^[0-9a-f]{12}$/;
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,6}$/;
const REPO_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const isTime = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));

/** A pending ask as it is kept. Null when it is not one. */
export function readPendingAsk(value: unknown): PendingAsk | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const ask = readAsk(value);
  if (ask === null) return null;
  if (typeof value.runId !== "string" || !RUN_ID.test(value.runId)) return null;
  if (!isTime(value.askedAt) || !isTime(value.waitUntil)) return null;
  const pending: PendingAsk = { ...ask, v: 1, runId: value.runId, askedAt: value.askedAt, waitUntil: value.waitUntil };
  if (isTime(value.parkedAt)) pending.parkedAt = value.parkedAt;
  if (typeof value.ticket === "string" && TICKET_KEY.test(value.ticket)) pending.ticket = value.ticket;
  if (typeof value.repo === "string" && REPO_NAME.test(value.repo)) pending.repo = value.repo;
  const reads = readReads(value.reads);
  if (reads !== null) pending.reads = reads;
  return pending;
}

/**
 * The ask a page shows, as the server gives it: a pending ask, with the answer kept for it when
 * the run left it for later (`kept`). A kept answer that is not one to this ask is left out.
 */
export function readShownAsk(value: unknown): PendingAsk | null {
  const pending = readPendingAsk(value);
  if (pending === null || pending.parkedAt === undefined || !isRecord(value)) return pending;
  const kept = readAnswerRecord(value.kept, pending);
  return kept === null ? pending : { ...pending, kept };
}

/** Whether a pending ask can still be answered: left for later, or waited on until a time not yet come. */
export const stillAsked = (pending: PendingAsk, nowMs: number): boolean =>
  pending.parkedAt !== undefined || Date.parse(pending.waitUntil) > nowMs;

/**
 * The person's answer to an ask, checked against it: an answer for each question, in order,
 * picking only the question's own options. `why` is said to the person. `reads` are the limits
 * it is held to (readsFor): by default this build's. Below them, the words say the most this run
 * reads, and that the answer can wait until the run has paused with its question.
 */
export function checkAnswer(value: unknown, ask: Ask, reads: AnswerReads = OWN_READS): Checked<AskAnswer> {
  const fewer = reads.own < ASK_LIMITS.own || reads.feedback < ASK_LIMITS.feedback || reads.answerBytes < ASK_LIMITS.answerBytes;
  const orLater = " Make it shorter, or send it once the run has paused with its question.";
  const tooMany = fewer ? `The answer is more than this run can read.${orLater}` : TOO_MANY_BYTES;
  if (!isRecord(value) || value.kind !== ask.kind) return fail("The answer is not for this question.");
  if (ask.kind === "plan") {
    if (value.approved === true) return { ok: true, value: { kind: "plan", approved: true } };
    if (value.approved !== false) return fail("Approve the plan, or say what should change.");
    const feedback = required(plainOf(value.feedback), reads.feedback);
    if (feedback === null) {
      return fail(
        reads.feedback < ASK_LIMITS.feedback && typeof value.feedback === "string" && value.feedback.trim() !== ""
          ? `This run can read at most ${count(reads.feedback)} characters of changes.${orLater}`
          : `Say what should change, in at most ${count(reads.feedback)} characters.`,
      );
    }
    if (encodedBytes(feedback) > reads.answerBytes) return fail(tooMany);
    return { ok: true, value: { kind: "plan", approved: false, feedback } };
  }
  const answers = value.answers;
  if (!Array.isArray(answers) || answers.length !== ask.questions.length) {
    return fail("Answer each question.");
  }
  const shaped: QuestionAnswer[] = [];
  for (const [i, question] of ask.questions.entries()) {
    const entry: unknown = answers[i];
    const n = ask.questions.length === 1 ? "The question" : `Question ${i + 1}`;
    if (!isRecord(entry) || !Array.isArray(entry.picked)) return fail(`${n} has no answer.`);
    const labels = new Set(question.options.map((option) => option.label));
    const picked: string[] = [];
    for (const label of entry.picked) {
      if (typeof label !== "string" || !labels.has(label)) return fail(`${n}'s answer is not one of its options.`);
      if (!picked.includes(label)) picked.push(label);
    }
    if (!question.multiSelect && picked.length > 1) return fail(`${n} takes one option.`);
    const own = optional(plainOf(entry.own), reads.own);
    if (own === null) {
      return fail(
        reads.own < ASK_LIMITS.own
          ? `${n}'s answer is too long: this run can read at most ${count(reads.own)} characters.${orLater}`
          : `${n}'s answer is too long: at most ${count(reads.own)} characters.`,
      );
    }
    if (picked.length === 0 && own === undefined) return fail(`${n} has no answer.`);
    shaped.push({ picked, ...(own === undefined ? {} : { own }) });
  }
  if (encodedBytes(shaped) > reads.answerBytes) return fail(tooMany);
  return { ok: true, value: { kind: "questions", answers: shaped } };
}

/** An answer as it is kept. Null when it is not one, or not an answer to `ask`. */
export function readAnswerRecord(value: unknown, ask: Ask): AnswerRecord | null {
  if (!isRecord(value) || value.v !== 1 || value.askId !== ask.askId) return null;
  if (typeof value.by !== "string" || !LOGIN.test(value.by) || !isTime(value.at)) return null;
  const checked = checkAnswer(value.answer, ask);
  if (!checked.ok) return null;
  return { v: 1, askId: ask.askId, answer: checked.value, by: value.by, at: value.at, ...(value.auto === true ? { auto: true as const } : {}) };
}

/** A message's text, checked. `why` is said to the person. */
export function checkMessage(value: unknown): Checked<string> {
  const text = required(plainOf(value), ASK_LIMITS.message);
  return text === null ? fail(`Write a message of at most ${count(ASK_LIMITS.message)} characters.`) : { ok: true, value: text };
}

/** A message as it is kept. Null when it is not one. */
export function readSessionMessage(value: unknown): SessionMessage | null {
  if (!isRecord(value)) return null;
  const { seq, by, at } = value;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return null;
  if (typeof by !== "string" || !LOGIN.test(by) || !isTime(at)) return null;
  const text = checkMessage(value.text);
  return text.ok ? { seq, text: text.value, by, at } : null;
}

/** The answer in a few words, for the transcript: the options picked and the person's own words. */
export function answerSummary(ask: Ask, answer: AskAnswer): string {
  if (answer.kind === "plan") return answer.approved ? "Approved the plan" : `Asked for changes: ${answer.feedback}`;
  if (ask.kind !== "questions") return "";
  return answer.answers
    .map((one) => [one.picked.join(", "), one.own ?? ""].filter((part) => part !== "").join(" · "))
    .join("\n");
}

/** A text cut to `most` characters, with "…" where it stops. */
export function excerpt(text: string, most: number): string {
  if (text.length <= most) return text;
  let end = Math.max(0, most - 1);
  // Never half a character of a pair.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

/** How many characters of the person's own words an answer holds: what grows long. */
export function answerLength(answer: AskAnswer): number {
  if (answer.kind === "plan") return answer.approved ? 0 : answer.feedback.length;
  return answer.answers.reduce((sum, one) => sum + (one.own?.length ?? 0), 0);
}

/**
 * The answer in a few words, as answerSummary says it, within `most` characters: each question's
 * line keeps its share, so every answer shows its start. `whole` is the number of characters of
 * the person's own words when the summary had to shorten them, so a page can offer all of it.
 */
export function answerExcerpt(ask: Ask, answer: AskAnswer, most: number): { note: string; whole?: number } {
  const full = answerSummary(ask, answer);
  if (full.length <= most) return { note: full };
  const whole = answerLength(answer);
  if (answer.kind === "plan") return { note: excerpt(full, most), whole };
  // One line for each question, as a page reads the note: a long answer's own lines run together
  // in its start, and Show all gives them as written.
  const lines = answer.answers.map((one) =>
    [one.picked.join(", "), (one.own ?? "").replace(/\s+/g, " ").trim()].filter((part) => part !== "").join(" · "),
  );
  const share = Math.max(40, Math.floor((most - (lines.length - 1)) / lines.length));
  return { note: excerpt(lines.map((line) => excerpt(line, share)).join("\n"), most), whole };
}

/**
 * The answer as Claude Code is told it, in parts: what is said first (no end mark), the person's
 * words, and what Claude should do next. The worker gives a long one as a file (its long-text.ts).
 * Null for a plan that was approved: that is one line, answerForClaude's.
 */
export function answerParts(ask: Ask, answer: AskAnswer, by: string, auto = false): { lead: string; whole: string; after?: string } | null {
  if (answer.kind === "plan") {
    return answer.approved
      ? null
      : {
          lead: `${by} did not approve the plan yet and asks for these changes`,
          whole: answer.feedback,
          after: "Change the plan as asked, then send it again with the plan tool.",
        };
  }
  if (ask.kind !== "questions") return null;
  const blocks: string[] = [];
  for (const [i, question] of ask.questions.entries()) {
    const one = answer.answers[i];
    if (!one) continue;
    const lines = [`Q: ${question.question}`];
    if (one.picked.length > 0) lines.push(`A: ${one.picked.join(", ")}`);
    if (one.own !== undefined) lines.push(`${one.picked.length > 0 ? "In their words" : "A"}: ${one.own}`);
    blocks.push(lines.join("\n"));
  }
  if (auto) {
    return {
      lead: "Nobody was asked: this Autopilot is set to take your recommended answers, so it picked the option you recommended for each question",
      whole: blocks.join("\n\n"),
      after: "Go on with these answers.",
    };
  }
  return { lead: `${by} answered`, whole: blocks.join("\n\n") };
}

/**
 * A plan Autopilot approved by itself, as Claude is told it. When Codex's last look still asked
 * for changes, its notes (cleaned and kept on the plan as its review) go with it, as notes to
 * build by, not as a refusal: nobody else will raise them.
 */
function autoApproval(ask: Ask): string {
  const lead =
    "Autopilot approved the plan by itself: this Autopilot is set to approve a plan once Codex has reviewed it, without waiting for a person. Implement it now.";
  const review = ask.kind === "plan" ? ask.plan.review : undefined;
  if (review?.verdict !== "changes" || review.note === undefined || review.note.trim() === "") return lead;
  return [
    lead,
    "",
    "Codex's last look at the plan still had the notes below. They are not a refusal: the plan stands approved. Take them into account while you build, where they are right about the code or the ticket.",
    "",
    review.note,
  ].join("\n");
}

/** The answer as Claude Code is told it: the tool's result, all of it in place. */
export function answerForClaude(ask: Ask, answer: AskAnswer, by: string, auto = false): string {
  if (answer.kind === "plan" && answer.approved) return auto ? autoApproval(ask) : `${by} approved the plan. Implement it now.`;
  const parts = answerParts(ask, answer, by, auto);
  if (parts === null) return "";
  return [`${parts.lead}:`, "", parts.whole, ...(parts.after ? ["", parts.after] : [])].join("\n");
}
