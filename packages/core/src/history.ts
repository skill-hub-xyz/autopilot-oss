import { excerpt, readAnswerRecord, readAsk, type Ask, type AskAnswer, type AskPlan } from "./ask";
import { ANSWERS_HEADING } from "./readiness";
import { redact } from "./redact";

/**
 * A ticket's history, handed to each of its coding runs (docs/sessions.md, "What a run is told of
 * the runs before it"). A new container for the same ticket used to start from the ticket's title
 * and description alone: it read everything again, and asked the person what an earlier run had
 * asked and had been answered. Now every run is told, newest first and bounded in size:
 *
 * - the questions earlier runs asked, with the person's answers, and the plan the person approved;
 * - the notes an earlier run left for the next one;
 * - how each earlier run ended, and why.
 *
 * One source for each piece. The answers, the notes and the ticket's text as each run read it are
 * kept in the ticket's ledger in the bucket (`config/tickets/<ticket>/history.json`): it outlives a
 * container, a session (28 days) and the transcripts (30 days). How a run ended is in Autopilot's
 * notes on the ticket, kept in its own record of them (own-notes.ts in the API), of which Linear
 * has a copy as a timeline: it is read from the record, never copied into the ledger.
 *
 * Browser-safe: the control function writes and reads the ledger, the worker reads the handover.
 */

export const HISTORY_LIMITS = {
  /** Entries a ledger keeps: the newest. */
  entries: 60,
  /** A run's notes for the next run, in characters. */
  notes: 4_000,
  /** The ticket's text as a run read it. */
  title: 300,
  description: 8_000,
  /** Earlier runs' ends handed over. */
  ends: 10,
  /** Why one ended, in characters. */
  why: 600,
  /** The whole handover, as JSON, in characters: the oldest pieces go first. */
  handover: 16_000,
  /**
   * The most of each answer in the person's own words (each question's, or a plan's changes) the
   * ledger and the handover hold, in characters. A longer answer is kept whole beside the ledger
   * (`config/tickets/<ticket>/answers/<ask>.json`) and marked `cut`.
   */
  answer: 1_000,
  /** The whole answers a run is handed besides (TicketHistory.whole), in characters: the newest first. */
  whole: 200_000,
} as const;

/** Where the whole of a long answer is kept beside the ticket's ledger. Throws for a key that is not a ticket's or an ask's. */
export function wholeAnswerKey(ticket: string, askId: string): string {
  if (!/^a[0-9a-f]{12}$/.test(askId)) throw new Error("Not an ask id");
  return ledgerKey(ticket).replace(/history\.json$/, `answers/${askId}.json`);
}

/**
 * An answer with the person's own words cut to `most` characters each, and whether any was:
 * what the ledger and the handover hold of a long answer.
 */
export function shortenAnswer(answer: AskAnswer, most: number = HISTORY_LIMITS.answer): { answer: AskAnswer; cut: boolean } {
  if (answer.kind === "plan") {
    return answer.approved || answer.feedback.length <= most
      ? { answer, cut: false }
      : { answer: { ...answer, feedback: excerpt(answer.feedback, most) }, cut: true };
  }
  let cut = false;
  const answers = answer.answers.map((one) => {
    if (one.own === undefined || one.own.length <= most) return one;
    cut = true;
    return { ...one, own: excerpt(one.own, most) };
  });
  return cut ? { answer: { kind: "questions", answers }, cut } : { answer, cut };
}

const RUN_ID = /^[0-9a-f]{12}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,6}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/** Where a ticket's ledger is kept. Throws for a key that is not a ticket's. */
export function ledgerKey(ticket: string): string {
  if (!TICKET_KEY.test(ticket)) throw new Error("Not a ticket's key");
  return `config/tickets/${ticket}/history.json`;
}

/** What the ledger keeps, oldest first. */
export type LedgerEntry =
  /**
   * The person's answer to what a run's session asked, with the ask: questions, or a plan. `auto`:
   * Autopilot gave it by itself (Settings, Runs), and no person did.
   */
  | { kind: "answer"; runId: string; at: string; ask: Ask; answer: AskAnswer; by: string; cut?: true; auto?: true }
  /** What a run left for the ticket's next run (its report's notes). */
  | { kind: "notes"; runId: string; at: string; text: string }
  /** The ticket's title and description as a run read them, kept when they differ from the last kept. */
  | { kind: "ticket"; runId: string; at: string; title: string; description: string };

export interface Ledger {
  v: 1;
  ticket: string;
  entries: LedgerEntry[];
}

const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1).trimEnd()}…` : text);

/** One entry as kept. Null when it is not one. */
export function readLedgerEntry(value: unknown): LedgerEntry | null {
  if (!isRecord(value) || typeof value.runId !== "string" || !RUN_ID.test(value.runId) || !isTime(value.at)) return null;
  const { runId, at } = value;
  if (value.kind === "answer") {
    const ask = readAsk(value.ask);
    if (ask === null) return null;
    const record = readAnswerRecord({ v: 1, askId: ask.askId, answer: value.answer, by: value.by, at }, ask);
    if (!record) return null;
    const short = shortenAnswer(record.answer);
    const shortened = short.cut || value.cut === true;
    return {
      kind: "answer",
      runId,
      at,
      ask,
      answer: short.answer,
      by: record.by,
      ...(shortened ? { cut: true as const } : {}),
      ...(value.auto === true ? { auto: true as const } : {}),
    };
  }
  if (value.kind === "notes") {
    if (typeof value.text !== "string" || value.text.trim() === "") return null;
    return { kind: "notes", runId, at, text: cut(value.text.trim(), HISTORY_LIMITS.notes) };
  }
  if (value.kind === "ticket") {
    if (typeof value.title !== "string" || typeof value.description !== "string") return null;
    return {
      kind: "ticket",
      runId,
      at,
      title: cut(value.title, HISTORY_LIMITS.title),
      description: cut(value.description, HISTORY_LIMITS.description),
    };
  }
  return null;
}

/** A ticket's ledger as kept: entries that cannot be read are left out. An empty one when there is none. */
export function readLedger(value: unknown, ticket: string): Ledger {
  const entries =
    isRecord(value) && value.v === 1 && value.ticket === ticket && Array.isArray(value.entries)
      ? value.entries.map(readLedgerEntry).filter((entry): entry is LedgerEntry => entry !== null)
      : [];
  return { v: 1, ticket, entries };
}

/**
 * The ledger with one entry more, cleaned of credentials, and the newest HISTORY_LIMITS.entries
 * kept. The same entry again (an answer to the same ask, a run's notes or ticket a second time)
 * takes the first one's place: a call made twice keeps one. A ticket's text the same as the last
 * one kept is not kept again. Null when nothing changes.
 */
export function withEntry(ledger: Ledger, entry: LedgerEntry, secrets: readonly string[] = []): Ledger | null {
  const clean = cleanEntry(entry, secrets);
  const same = (other: LedgerEntry) =>
    other.kind === clean.kind &&
    other.runId === clean.runId &&
    (other.kind !== "answer" || clean.kind !== "answer" || other.ask.askId === clean.ask.askId);
  if (clean.kind === "ticket") {
    const last = [...ledger.entries].reverse().find((other) => other.kind === "ticket");
    if (last && last.kind === "ticket" && last.title === clean.title && last.description === clean.description) return null;
  }
  const kept = ledger.entries.filter((other) => !same(other));
  if (kept.length === ledger.entries.length - 1) {
    const before = ledger.entries.find(same);
    if (before && JSON.stringify(before) === JSON.stringify(clean)) return null;
  }
  return { ...ledger, entries: [...kept, clean].slice(-HISTORY_LIMITS.entries) };
}

function cleanEntry(entry: LedgerEntry, secrets: readonly string[]): LedgerEntry {
  const c = (text: string) => redact(text, secrets);
  if (entry.kind === "notes") return { ...entry, text: cut(c(entry.text.trim()), HISTORY_LIMITS.notes) };
  if (entry.kind === "ticket") {
    return {
      ...entry,
      title: cut(c(entry.title), HISTORY_LIMITS.title),
      description: cut(c(entry.description), HISTORY_LIMITS.description),
    };
  }
  const short = shortenAnswer(JSON.parse(c(JSON.stringify(entry.answer))) as AskAnswer);
  const shortened = short.cut || entry.cut === true;
  return {
    ...entry,
    ask: JSON.parse(c(JSON.stringify(entry.ask))) as Ask,
    answer: short.answer,
    ...(shortened ? { cut: true as const } : {}),
  };
}

/** An earlier run's answer, as a run is handed it. */
export interface HandedAnswer {
  runId: string;
  at: string;
  by: string;
  ask: Ask;
  answer: AskAnswer;
  /**
   * The person's own words were longer than the history holds (HISTORY_LIMITS.answer): `answer`
   * has their start. The whole is in TicketHistory.whole when it was handed.
   */
  cut?: true;
  /** Autopilot took Claude's recommended answers by itself (Settings, Runs): no person answered. */
  auto?: true;
}

/** The whole of a long answer, as the run is handed it besides the history (TicketHistory.whole). */
export interface WholeAnswer {
  askId: string;
  answer: AskAnswer;
}

/** The plan the person approved last, and whether the ticket's text changed since. */
export interface HandedPlan {
  runId: string;
  at: string;
  by: string;
  plan: AskPlan;
  /** Autopilot approved it by itself, once Codex had reviewed it (Settings, Runs): no person did. */
  auto?: true;
  /** The ticket as the run that made the plan read it, when it reads differently now. */
  changedFrom?: { title: string; description: string };
}

export interface HandedNote {
  runId: string;
  at: string;
  text: string;
}

/** How an earlier run ended: Autopilot's own words on the ticket, and the run's account under them. */
export interface HandedEnd {
  runId: string;
  how: string;
  why: string;
}

/** RunInput.history: what a run is told of the ticket's earlier runs, newest first. */
export interface TicketHistory {
  /** Questions earlier runs asked, and plans sent back with changes, with the person's answers. */
  answered: HandedAnswer[];
  /** The plan the person approved, the newest. */
  plan?: HandedPlan;
  notes: HandedNote[];
  ends: HandedEnd[];
  /** How many pieces were left out to keep the handover within its size: the oldest. */
  left: number;
  /**
   * The whole of answers `answered` holds cut, newest first, within HISTORY_LIMITS.whole
   * characters. Outside the handover's own size: the control function adds them after bounding
   * it, from where each is kept whole, and the worker hands each to Claude as a file.
   */
  whole?: WholeAnswer[];
}

/** The ticket's text without the answers the web app adds to its description: those are not a change of the ticket. */
export function ticketText(title: string, description: string): { title: string; description: string } {
  const at = description.split("\n").findIndex((line) => line.trim() === ANSWERS_HEADING);
  const own = at < 0 ? description : description.split("\n").slice(0, at).join("\n");
  return { title: title.trim(), description: own.trim() };
}

/**
 * What a run is handed: the ledger's answers, plan and notes, and the ends read from the ticket,
 * newest first, cleaned of credentials, and cut to HISTORY_LIMITS.handover with the oldest pieces
 * left out first. `ticket` is the ticket as it is now. `runId` is the run it is for: what it wrote
 * itself (a second read of its input) is not handed back to it. Null when there is nothing to hand.
 */
export function handover(
  ledger: Ledger,
  ends: readonly HandedEnd[],
  ticket: { title: string; description: string },
  runId: string,
  secrets: readonly string[] = [],
): TicketHistory | null {
  const entries = ledger.entries.filter((entry) => entry.runId !== runId).reverse();
  const answers = entries.filter((entry): entry is Extract<LedgerEntry, { kind: "answer" }> => entry.kind === "answer");
  const approved = answers.find((entry) => entry.answer.kind === "plan" && entry.answer.approved);
  let plan: HandedPlan | undefined;
  if (approved && approved.ask.kind === "plan") {
    const { review: _review, ...steps } = approved.ask.plan;
    plan = { runId: approved.runId, at: approved.at, by: approved.by, plan: steps, ...(approved.auto ? { auto: true as const } : {}) };
    // The ticket as the plan's run read it: its own entry, or the last one kept before the plan.
    const tickets = entries.filter((entry): entry is Extract<LedgerEntry, { kind: "ticket" }> => entry.kind === "ticket");
    const then =
      tickets.find((entry) => entry.runId === approved.runId) ??
      tickets.find((entry) => Date.parse(entry.at) <= Date.parse(approved.at));
    if (then) {
      const was = ticketText(then.title, then.description);
      const now = ticketText(cut(redact(ticket.title, secrets), HISTORY_LIMITS.title), cut(redact(ticket.description, secrets), HISTORY_LIMITS.description));
      if (was.title !== now.title || was.description !== now.description) plan.changedFrom = was;
    }
  }
  const history: TicketHistory = {
    answered: answers
      .filter((entry) => entry !== approved && !(entry.answer.kind === "plan" && entry.answer.approved))
      .map(({ runId: from, at, by, ask, answer, cut: short, auto }) => ({ runId: from, at, by, ask, answer, ...(short ? { cut: short } : {}), ...(auto ? { auto } : {}) })),
    ...(plan ? { plan } : {}),
    notes: entries
      .filter((entry): entry is Extract<LedgerEntry, { kind: "notes" }> => entry.kind === "notes")
      .map(({ runId: from, at, text }) => ({ runId: from, at, text })),
    ends: ends
      .filter((end) => end.runId !== runId)
      .slice(0, HISTORY_LIMITS.ends)
      .map((end) => ({ runId: end.runId, how: cut(redact(end.how, secrets), 200), why: cut(redact(end.why, secrets), HISTORY_LIMITS.why) })),
    left: 0,
  };
  if (history.answered.length === 0 && !history.plan && history.notes.length === 0 && history.ends.length === 0) return null;
  return bounded(history, HISTORY_LIMITS.handover);
}

/** The history within `most` characters of JSON: the oldest ends, then notes, then answers go first. */
export function bounded(history: TicketHistory, most: number): TicketHistory {
  const out: TicketHistory = { ...history, answered: [...history.answered], notes: [...history.notes], ends: [...history.ends] };
  const size = () => JSON.stringify(out).length;
  while (size() > most) {
    if (out.ends.length > 0) out.ends.pop();
    else if (out.notes.length > 1) out.notes.pop();
    else if (out.answered.length > 1) out.answered.pop();
    else if (out.plan?.changedFrom) delete out.plan.changedFrom;
    else if (out.notes.length > 0) out.notes.pop();
    else if (out.answered.length > 0) out.answered.pop();
    else if (out.plan) delete out.plan;
    else break;
    out.left += 1;
  }
  return out;
}

/** A handover as the worker is given it, checked. Undefined when it is not one. */
export function readHistory(value: unknown): TicketHistory | undefined {
  if (!isRecord(value)) return undefined;
  const list = (field: unknown) => (Array.isArray(field) ? field : []);
  const answered: HandedAnswer[] = [];
  for (const one of list(value.answered)) {
    if (!isRecord(one) || typeof one.runId !== "string" || !RUN_ID.test(one.runId) || !isTime(one.at)) continue;
    if (typeof one.by !== "string" || !LOGIN.test(one.by)) continue;
    const entry = readLedgerEntry({ kind: "answer", runId: one.runId, at: one.at, ask: one.ask, answer: one.answer, by: one.by, cut: one.cut, auto: one.auto });
    if (entry?.kind === "answer") {
      answered.push({
        runId: entry.runId,
        at: entry.at,
        by: entry.by,
        ask: entry.ask,
        answer: entry.answer,
        ...(entry.cut ? { cut: entry.cut } : {}),
        ...(entry.auto ? { auto: entry.auto } : {}),
      });
    }
  }
  let plan: HandedPlan | undefined;
  const given = value.plan;
  if (isRecord(given) && typeof given.runId === "string" && RUN_ID.test(given.runId) && isTime(given.at) && typeof given.by === "string" && LOGIN.test(given.by)) {
    const read = readAsk({ askId: "a000000000000", kind: "plan", plan: given.plan });
    if (read?.kind === "plan") {
      plan = { runId: given.runId, at: given.at, by: given.by, plan: read.plan, ...(given.auto === true ? { auto: true as const } : {}) };
      const from = given.changedFrom;
      if (isRecord(from) && typeof from.title === "string" && typeof from.description === "string") {
        plan.changedFrom = { title: cut(from.title, HISTORY_LIMITS.title), description: cut(from.description, HISTORY_LIMITS.description) };
      }
    }
  }
  const notes: HandedNote[] = [];
  for (const one of list(value.notes)) {
    const entry = readLedgerEntry(isRecord(one) ? { ...one, kind: "notes" } : null);
    if (entry?.kind === "notes") notes.push({ runId: entry.runId, at: entry.at, text: entry.text });
  }
  const ends: HandedEnd[] = [];
  for (const one of list(value.ends)) {
    if (!isRecord(one) || typeof one.runId !== "string" || !RUN_ID.test(one.runId)) continue;
    if (typeof one.how !== "string" || typeof one.why !== "string") continue;
    ends.push({ runId: one.runId, how: cut(one.how, 200), why: cut(one.why, HISTORY_LIMITS.why) });
  }
  const left = typeof value.left === "number" && Number.isSafeInteger(value.left) && value.left >= 0 ? value.left : 0;
  if (answered.length === 0 && !plan && notes.length === 0 && ends.length === 0) return undefined;
  const history = bounded({ answered: answered.slice(0, 40), ...(plan ? { plan } : {}), notes: notes.slice(0, 20), ends: ends.slice(0, HISTORY_LIMITS.ends), left }, HISTORY_LIMITS.handover);
  const whole = readWhole(value.whole, history.answered);
  return whole.length > 0 ? { ...history, whole } : history;
}

/**
 * The whole answers handed besides the history: only for an answer the history holds cut, each
 * checked against its ask, within HISTORY_LIMITS.whole characters in all.
 */
function readWhole(value: unknown, answered: readonly HandedAnswer[]): WholeAnswer[] {
  if (!Array.isArray(value)) return [];
  const whole: WholeAnswer[] = [];
  let chars = 0;
  for (const one of value) {
    if (!isRecord(one) || typeof one.askId !== "string") continue;
    const of = answered.find((entry) => entry.cut && entry.ask.askId === one.askId);
    if (!of || whole.some((kept) => kept.askId === one.askId)) continue;
    const record = readAnswerRecord({ v: 1, askId: of.ask.askId, answer: one.answer, by: of.by, at: of.at }, of.ask);
    if (!record) continue;
    chars += JSON.stringify(record.answer).length;
    if (chars > HISTORY_LIMITS.whole) break;
    whole.push({ askId: of.ask.askId, answer: record.answer });
  }
  return whole;
}

/** Two questions are the same when their words are, whatever the case, spacing and punctuation at the end. */
export const sameQuestion = (a: string, b: string): boolean => {
  const norm = (text: string) => text.toLowerCase().replace(/\s+/g, " ").replace(/[\s?.!:]+$/, "").trim();
  return norm(a) === norm(b);
};
