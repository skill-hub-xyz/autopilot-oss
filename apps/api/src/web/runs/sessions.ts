import {
  ASK_ID,
  AUTO_BY,
  LOGIN,
  RUN_ID,
  SESSION_WAIT_MINUTES,
  THREAD_POST_MAX,
  answerSummary,
  autoAnswerOf,
  checkAnswer,
  excerpt,
  redact,
  shortenAnswer,
  wholeAnswerKey,
  checkMessage,
  isRecord,
  readAsk,
  readPendingAsk,
  readReads,
  readSessionMessage,
  readsFor,
  stillAsked,
  type AnswerAskResult,
  type AnswerRecord,
  type AskAnswer,
  type Ask,
  type Gate,
  type SessionGate,
  type PendingAsk,
  type SessionMessage,
  type SessionMessageResult,
  type SessionSaid,
  type TicketRow,
} from "@autopilot/core";
import { randomBytes } from "node:crypto";
import type { TaskSummary } from "@autopilot/connectors/aws";
import { TASK_ID } from "@autopilot/connectors/cloudwatch-logs";
import { MAX_JSON_BYTES } from "@autopilot/connectors/s3";
import { safeReason } from "../../errors";
import { readNotes, startedOverBy } from "../../messages";
import { addToLedger } from "../../history";
import { keepRunAnswer } from "../../run-record";
import { json, type HttpResponse } from "../../http";
import { alertOnce } from "../alerts/moments";
import { sessionAlert } from "../alerts/push";
import type { Deps } from "../../ports";
import { readPause } from "../../store";
import { runAutoNow } from "../settings/run-auto";
import type { WebCall } from "../route";
import { startedFor } from "./provide";
import { STOPPED } from "./tickets";

/**
 * A coding run's session with the person who watches it (docs/sessions.md): the ask it waits
 * on, the answers, and what the person writes to Claude, for the live run
 * screen.
 *
 * The records live in the bucket, under `transcripts/sessions/<runId>/`. The transcripts folder
 * is already the control function's to read and write, and it is emptied after 30 days, as
 * these records should be: so sessions need no change to the role or the bucket. A transcript is
 * `transcripts/<runId>.jsonl`, with no folder of its own, and a run id is 12 hex digits, so no
 * transcript is ever kept where a session's record is.
 *
 * - `pending.json`: the ask the session waits on, and where it ends. The worker writes it
 *   (POST /runs/ask): it asks one thing at a time, so its newest ask is the one. The person's
 *   answer is taken by overwriting it with the answer, and the worker withdraws an ask by
 *   overwriting it with a note that says so: each is one write over the version of the open
 *   ask that was read, so exactly one of them wins. The answer is taken only if it wins, and the
 *   worker knows which did. (The control function's role may not delete, and a delete cannot be
 *   made to wait for a version.) A reader takes anything that is not a pending ask as none.
 * - When nobody answered in the time the session waits, the worker leaves its ask for later
 *   instead (`parkedAt`, the same kind of write): the ask stays open after the run ends. Its
 *   answer, taken the same way, starts the ticket's next run, which picks the session back up
 *   with it (resume.ts).
 * - `answers/<askId>.json`: the answer again, once taken, for when a later ask has taken
 *   pending.json's place. Written after the answer is taken, and never in its stead.
 * - `messages.json`: the messages so far, oldest first, each appended over the version read.
 *   A message longer than MESSAGE_INLINE (in characters, or in bytes as written) keeps its start
 *   there, and the whole in `messages/<id>.json`, written first, once the list has room: the list
 *   stays within what the bucket's reader takes, and one that would not is never written.
 *
 * The worker reads the answer and the messages every few seconds. Those reads do not ask
 * Linear whether the run has ended, as the run's other calls do: Linear would not take that
 * many requests. A run that has ended reads only its own records, and its token runs out.
 */

/** The bucket's reads and conditional writes, as a session's records need them. ObjectStore has them. */
export interface SessionObjects {
  getJson(key: string): Promise<unknown>;
  getJsonTagged(key: string): Promise<{ value: unknown; etag: string } | null>;
  putJsonIf(key: string, value: unknown, condition: { ifNoneMatch: "*" } | { ifMatch: string }): Promise<string | null>;
}

/** Where a run's session keeps its records: a key is only ever made for a run id and an ask id. */
function sessionFolder(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error("Not a run id");
  return `transcripts/sessions/${runId}`;
}

export const pendingKey = (runId: string): string => `${sessionFolder(runId)}/pending.json`;
export const answerKey = (runId: string, askId: string): string => {
  if (!ASK_ID.test(askId)) throw new Error("Not an ask id");
  return `${sessionFolder(runId)}/answers/${askId}.json`;
};
export const messagesKey = (runId: string): string => `${sessionFolder(runId)}/messages.json`;
/** Where the whole of a long message is kept: by an id of its own, as its number is not known until the list is written. */
export const messageTextKey = (runId: string, id: string): string => {
  if (!WHOLE_ID.test(id)) throw new Error("Not a message's id");
  return `${sessionFolder(runId)}/messages/${id}.json`;
};
const WHOLE_ID = /^m[0-9a-f]{16}$/;

/**
 * The most messages one session keeps. Each is at most ASK_LIMITS.message characters, and
 * messages.json keeps at most MESSAGE_INLINE of each, within MESSAGE_INLINE_BYTES as written: 200
 * of them stay under the bucket reader's 1 MB. A list that would not is refused all the same.
 */
export const MAX_MESSAGES = 200;
/** The most of a message messages.json holds, in characters. A longer one's whole is kept apart. */
export const MESSAGE_INLINE = 1_500;
/** The most of a message messages.json holds, in bytes as JSON writes its text: three a character. A text that takes more is kept apart too. */
export const MESSAGE_INLINE_BYTES = MESSAGE_INLINE * 3;
/**
 * The most the worker's read of new messages carries, in bytes, besides the first: a Lambda's
 * answer may not pass 6 MB. What is left comes with the next read, a few seconds later.
 */
export const MESSAGES_READ_BYTES = 2_000_000;
/** How often a message is tried again when another was appended at the same moment. */
const APPEND_TRIES = 5;
/** How far ahead the worker may say it waits until: the whole wait, and a margin for clocks. */
const WAIT_AHEAD_MS = (SESSION_WAIT_MINUTES + 10) * 60_000;

/** How often a write over pending.json is tried again when another landed between its read and its write. */
const PENDING_TRIES = 5;

/**
 * What `pending.json` holds once the person's answer was taken: the answer itself. Not an ask,
 * so a reader takes it as none. The nonce makes each request's body its own (see
 * ObjectStore.putJsonIf): two answers at the same moment cannot both count as written.
 */
interface AnsweredNote {
  v: 1;
  answered: string;
  record: AnswerRecord;
  nonce: string;
  /**
   * The ask, when the worker had left it for later: the ticket's next run gives Claude the ask
   * and its answer, and a send whose restart did not finish can be made again from it.
   */
  parked?: PendingAsk;
  /**
   * When the start of the ticket's next run with this answer was accepted (answerParked): the
   * pages then offer no start of their own. Every reader of the answer reads it all the same.
   */
  started?: string;
}

/** What `pending.json` holds once the worker withdrew its ask: nobody can answer it now. */
interface WithdrawnNote {
  v: 1;
  withdrawn: string;
  at: string;
  /** When the ask had been left for later, when it was: closed then because the ticket ran again (closeParked). */
  parkedAt?: string;
}

/** A kept answer, in outline. The worker checks it against its own copy of the ask. */
function answerRecordIn(value: unknown, askId: string): AnswerRecord | null {
  if (!isRecord(value) || value.v !== 1 || value.askId !== askId) return null;
  return value as unknown as AnswerRecord;
}

/** The answer a pending.json holds for an ask, once the answer was taken. */
function answeredIn(value: unknown, askId: string): AnswerRecord | null {
  if (!isRecord(value) || value.v !== 1 || value.answered !== askId) return null;
  return answerRecordIn(value.record, askId);
}

/** Whether a pending.json says this ask was left for later, then closed as the ticket ran again. */
function closedParked(value: unknown, askId: string): boolean {
  return withdrawnIn(value, askId) && isRecord(value) && typeof value.parkedAt === "string";
}

/** The answer a pending.json holds, for whichever ask. */
function answeredNoteIn(value: unknown): AnswerRecord | null {
  if (!isRecord(value) || typeof value.answered !== "string" || !ASK_ID.test(value.answered)) return null;
  return answeredIn(value, value.answered);
}

/** Whether a pending.json says the worker withdrew this ask. */
function withdrawnIn(value: unknown, askId: string): boolean {
  return isRecord(value) && value.v === 1 && value.withdrawn === askId;
}

/** The ask a run's session waits on. Null when there is none. */
export async function readPending(objects: SessionObjects, runId: string): Promise<PendingAsk | null> {
  const pending = readPendingAsk(await objects.getJson(pendingKey(runId)));
  return pending !== null && pending.runId === runId ? pending : null;
}

/**
 * The ask a run's page and its ticket's page show: the one the session waits on, or, once the
 * run left it for later and the person's answer was kept but the run it starts did not start
 * (the start was refused or failed), that ask with the kept answer (`kept`): the page offers to
 * start the run with it, and a send does (answerParked). Once the ticket's next run has started,
 * the pages show that run instead. Null when there is none.
 */
export async function readShownPending(objects: SessionObjects, runId: string): Promise<PendingAsk | null> {
  const value = await objects.getJson(pendingKey(runId));
  const pending = readPendingAsk(value);
  if (pending !== null) return pending.runId === runId ? pending : null;
  // Its start was accepted: the ticket's next run is on its way, and nothing is offered.
  if (isRecord(value) && typeof value.started === "string") return null;
  const taken = parkedAnswerIn(value, runId);
  return taken === null ? null : { ...taken.ask, kept: taken.record };
}

/**
 * Marks the answer to an ask left for later as one whose run's start was accepted, written over
 * the record as read, so nothing that landed meanwhile is lost. Best effort: a mark that is not
 * written leaves the pages offering a start, which, sent, is the same send again.
 */
async function markStarted(objects: SessionObjects, runId: string, askId: string, nowMs: number): Promise<void> {
  const read = await objects.getJsonTagged(pendingKey(runId));
  const value = read?.value;
  if (!read || !isRecord(value) || answeredIn(value, askId) === null || typeof value.started === "string") return;
  await objects.putJsonIf(pendingKey(runId), { ...value, started: new Date(nowMs).toISOString() }, { ifMatch: read.etag });
}

/**
 * What became of an ask the worker sent: `waiting` for a person, `answered` (by Autopilot in this
 * very call, `now`, or by anyone before), `withdrawn`, or refused because `another` ask of the
 * run is still open. `now` is false for a call made again: nothing is decided anew for it.
 */
export type Opened =
  | { kept: "waiting"; now: boolean }
  | { kept: "answered"; record: AnswerRecord; now: boolean }
  | { kept: "withdrawn" }
  | { kept: "another" };

/**
 * Keeps the worker's new ask, written over the version read, so nothing that landed meanwhile is
 * lost: as the one pending, or, given Autopilot's own answer (`auto`, Settings, Runs), as
 * answered by it, in the same one write, so no reader ever finds it waiting. The same ask again
 * (a call whose answer did not come back, sent again) is taken as it was kept, whatever became of
 * it since: an ask is never opened, or answered by Autopilot, twice. That holds for a call held
 * up so long that the ask was answered and a later ask took its place meanwhile: it is told the
 * answer on record and writes nothing. Another ask still open is refused: the worker withdraws
 * one before it asks the next, and learns from that whether the person answered first. An answer
 * kept here is written over: the worker asks again only once it has read that answer and given
 * it to Claude.
 */
export async function openPending(
  objects: SessionObjects,
  runId: string,
  pending: PendingAsk,
  auto: { answer: AskAnswer; nowMs: number } | null = null,
): Promise<Opened> {
  const nonce = randomBytes(8).toString("hex");
  // Autopilot's answer, held to what the worker reads, as a person's is: one that would not do is none.
  const checked = auto ? checkAnswer(auto.answer, pending, readsFor(pending)) : null;
  const record: AnswerRecord | null =
    auto && checked?.ok
      ? { v: 1, askId: pending.askId, answer: checked.value, by: AUTO_BY, at: new Date(auto.nowMs).toISOString(), auto: true }
      : null;
  for (let attempt = 0; attempt < PENDING_TRIES; attempt++) {
    const read = await objects.getJsonTagged(pendingKey(runId));
    const kept = readPendingAsk(read?.value);
    const same = pending.askId;
    if (kept?.askId === same) return { kept: "waiting", now: false };
    const answered = answeredIn(read?.value, same);
    if (answered !== null) return { kept: "answered", record: answered, now: false };
    if (withdrawnIn(read?.value, same)) return { kept: "withdrawn" };
    if (kept !== null) return { kept: "another" };
    // What is kept is of another ask, and this one has an answer on record: it was answered, and
    // a later ask took its place. So this is a call that was held up while the worker sent the
    // ask again, read its answer and went on. It writes nothing over what came after.
    const before = read ? answerRecordIn(await objects.getJson(answerKey(runId, same)), same) : null;
    if (before !== null) return { kept: "answered", record: before, now: false };
    // An answer about to be written over is kept in its own record first, if it is not there
    // yet (its write after the answer was taken may have failed): Show all reads it there. One
    // that cannot be kept stops this call, which the worker makes again.
    const earlier = answeredNoteIn(read?.value);
    if (earlier !== null) await objects.putJsonIf(answerKey(runId, earlier.askId), earlier, { ifNoneMatch: "*" });
    const condition = read ? { ifMatch: read.etag } : ({ ifNoneMatch: "*" } as const);
    const note: AnsweredNote | null = record ? { v: 1, answered: same, record, nonce } : null;
    if ((await objects.putJsonIf(pendingKey(runId), note ?? pending, condition)) !== null) {
      return record ? { kept: "answered", record, now: true } : { kept: "waiting", now: true };
    }
  }
  // Whether the ask is kept is not known: this is no answer.
  throw new Error("pending.json kept changing while the ask was being kept");
}

/**
 * The worker withdraws an ask: its time ran out, Claude asked something else, or the session
 * ended. One write over the open ask, so this and the person's answer cannot both win. True: the
 * ask is withdrawn, now or by an earlier call of the worker's (a repeat is safe), and no answer
 * can be taken for it. False: the person's answer was taken first, or the ask is not the one
 * pending. The worker then reads the answer.
 */
export async function closePending(objects: SessionObjects, runId: string, askId: string, nowMs: number): Promise<boolean> {
  for (let attempt = 0; attempt < PENDING_TRIES; attempt++) {
    const read = await objects.getJsonTagged(pendingKey(runId));
    if (withdrawnIn(read?.value, askId)) return true;
    const pending = readPendingAsk(read?.value);
    if (!read || pending === null || pending.runId !== runId || pending.askId !== askId) return false;
    const note: WithdrawnNote = { v: 1, withdrawn: askId, at: new Date(nowMs).toISOString() };
    if ((await objects.putJsonIf(pendingKey(runId), note, { ifMatch: read.etag })) !== null) return true;
  }
  // Whether the ask is still open is not known: this is no answer.
  throw new Error("pending.json kept changing while the ask was being withdrawn");
}

export type Answered = { ok: true; taken?: { record: AnswerRecord; turn: "plan" | "questions" } } | { ok: false; status: 400 | 409 | 503; error: string };

const ANSWERED_ALREADY = "Someone answered this already.";
const NOT_WAITING = "The session stopped waiting for this answer.";
/** A question left for later while its run still goes, saving Claude's work: its answer is taken once the run is over. */
export const PAUSING = "the run is pausing: send your answer again in a minute";
const NOT_PENDING = "This question is no longer waiting for an answer.";

/**
 * The person's answer to the ask a run's session waits on, checked against the ask as it was
 * kept, so it picks only the ask's own options. It is taken by one write over the open ask: the
 * first answer wins, and an answer and the worker's withdrawal cannot both win. Once taken, it is
 * kept in its own record as well.
 */
export async function answerPending(
  objects: SessionObjects,
  runId: string,
  askId: string,
  answer: unknown,
  by: string,
  nowMs: number,
  runOver = false,
  /** Given, the answer is kept in the ticket's history too (history.ts), for the ticket's later runs. */
  history?: Pick<Deps, "recent">,
): Promise<Answered> {
  const nonce = randomBytes(8).toString("hex");
  for (let attempt = 0; attempt < PENDING_TRIES; attempt++) {
    const read = await objects.getJsonTagged(pendingKey(runId));
    const pending = readPendingAsk(read?.value);
    if (!read || pending === null || pending.runId !== runId || pending.askId !== askId) {
      const why = answeredIn(read?.value, askId) ? ANSWERED_ALREADY : withdrawnIn(read?.value, askId) ? NOT_WAITING : NOT_PENDING;
      return { ok: false, status: 409, error: why };
    }
    if (!stillAsked(pending, nowMs)) return { ok: false, status: 409, error: NOT_WAITING };
    // Left for later, and its run still goes: nothing would start the next run with the answer.
    if (pending.parkedAt !== undefined && !runOver) return { ok: false, status: 409, error: PAUSING };
    // Held to what the worker that waits on it reads, too.
    const checked = checkAnswer(answer, pending, readsFor(pending));
    if (!checked.ok) return { ok: false, status: 400, error: checked.why };
    const record: AnswerRecord = { v: 1, askId, answer: checked.value, by, at: new Date(nowMs).toISOString() };
    const note: AnsweredNote = { v: 1, answered: askId, record, nonce, ...(pending.parkedAt ? { parked: pending } : {}) };
    if ((await objects.putJsonIf(pendingKey(runId), note, { ifMatch: read.etag })) !== null) {
      await keepTaken(objects, runId, pending, record, history);
      return { ok: true, taken: { record, turn: pending.kind } };
    }
    // Something was written since the read: the next read says what.
  }
  return { ok: false, status: 503, error: "The question was being changed at the same moment. Send the answer again." };
}

/**
 * What follows an answer taken over pending.json: its own record, and the ticket's history. Each
 * write is made once whatever is asked (a record written only where there is none, a ledger entry
 * the same as one kept changes nothing), so a call made again after one that died midway finishes
 * them. Never throws: pending.json, which the worker reads first, has the answer already.
 */
async function keepTaken(objects: SessionObjects, runId: string, pending: PendingAsk, record: AnswerRecord, history?: Pick<Deps, "recent">): Promise<void> {
  // The answer's own record is for later: a write that fails here loses nothing.
  await objects.putJsonIf(answerKey(runId, record.askId), record, { ifNoneMatch: "*" }).catch(() => null);
  // And in the ticket's history, with what was asked: a later run of the ticket is told it,
  // and does not ask it again.
  const ask = readAsk(pending);
  if (!history || !ask) return;
  // A long answer is kept whole beside the ledger first, which holds its start: a later run of
  // the ticket is handed the whole (history.ts, historyFor).
  if (pending.ticket !== undefined && shortenAnswer(record.answer).cut) {
    await keepWholeAnswer(objects, pending.ticket, record, history);
  }
  const entry = { kind: "answer" as const, runId, at: record.at, ask, answer: record.answer, by: record.by, ...(record.auto ? { auto: true as const } : {}) };
  await addToLedger(objects, pending.ticket, entry, history);
}

/**
 * The whole of a long answer, beside the ticket's ledger, cleaned as the ledger's entries are.
 * Kept for good, as the ledger is; written once. Never throws: without it a later run is told
 * the answer's start, and that the whole could not be handed.
 */
async function keepWholeAnswer(objects: SessionObjects, ticket: string, record: AnswerRecord, deps: Pick<Deps, "recent">): Promise<void> {
  try {
    const answer = JSON.parse(redact(JSON.stringify(record.answer))) as AnswerRecord["answer"];
    await objects.putJsonIf(wholeAnswerKey(ticket, record.askId), { ...record, answer }, { ifNoneMatch: "*" });
  } catch (error) {
    deps.recent.note("ticket history", `the whole answer to ${record.askId} could not be kept: ${safeReason(error)}`);
  }
}

/**
 * The worker leaves an ask nobody answered in time for later, as its run stops: one write over
 * the open ask, so this and the person's answer cannot both win. The ask stays as it was, with
 * the time it was left: the run's page goes on showing it, and its answer starts the ticket's
 * next run. True: it is left, now or by an earlier call (a repeat is safe), and this run takes no
 * answer for it any more. False: the person's answer was taken first, or the ask is not the one
 * pending: the worker then reads the answer.
 */
export async function parkPending(objects: SessionObjects, runId: string, askId: string, nowMs: number): Promise<boolean> {
  for (let attempt = 0; attempt < PENDING_TRIES; attempt++) {
    const read = await objects.getJsonTagged(pendingKey(runId));
    const pending = readPendingAsk(read?.value);
    if (!read || pending === null || pending.runId !== runId || pending.askId !== askId) return false;
    if (pending.parkedAt !== undefined) return true;
    const parked: PendingAsk = { ...pending, parkedAt: new Date(nowMs).toISOString() };
    if ((await objects.putJsonIf(pendingKey(runId), parked, { ifMatch: read.etag })) !== null) return true;
  }
  throw new Error("pending.json kept changing while the ask was being left for later");
}

/** An ask a run left for later, and the answer it was given. */
export interface ParkedAnswer {
  ask: PendingAsk;
  record: AnswerRecord;
}

/** The ask a run left for later and its answer, once it was answered. Null otherwise. */
export async function readParkedAnswer(objects: SessionObjects, runId: string): Promise<ParkedAnswer | null> {
  return parkedAnswerIn(await objects.getJson(pendingKey(runId)), runId);
}

/** The ask left for later and its answer, as a pending.json holds them once it was answered. */
function parkedAnswerIn(value: unknown, runId: string): ParkedAnswer | null {
  if (!isRecord(value) || !isRecord(value.parked)) return null;
  const ask = readPendingAsk(value.parked);
  if (ask === null || ask.runId !== runId || ask.parkedAt === undefined) return null;
  const record = answeredIn(value, ask.askId);
  return record === null ? null : { ask, record };
}

/** A withdrawal closeParked wrote: the ask as it was, and the version of the note written over it. */
export interface ClosedParked {
  ask: PendingAsk;
  etag: string;
}

/**
 * A run picked up the session of one that left its ask for later, and the ask was not answered
 * on the run's page (but in the ticket, say): it is withdrawn, so no page asks for it any more.
 * One write over the ask as read; an answer that lands first stays. Never throws. What it wrote,
 * when it wrote: a start that then starts nothing puts the ask back with it (reopenParked).
 */
export async function closeParked(objects: SessionObjects, runId: string, nowMs: number): Promise<ClosedParked | null> {
  try {
    const read = await objects.getJsonTagged(pendingKey(runId));
    const pending = readPendingAsk(read?.value);
    if (!read || pending === null || pending.runId !== runId || pending.parkedAt === undefined) return null;
    const note: WithdrawnNote = { v: 1, withdrawn: pending.askId, at: new Date(nowMs).toISOString(), parkedAt: pending.parkedAt };
    const etag = await objects.putJsonIf(pendingKey(runId), note, { ifMatch: read.etag });
    return etag === null ? null : { ask: read.value as PendingAsk, etag };
  } catch {
    // The page goes on showing the ask: answering it then says the ticket is being worked on.
    return null;
  }
}

/**
 * Puts back an ask closeParked withdrew, as it was, when the start that withdrew it started
 * nothing: open, and answerable. Written only over that very withdrawal, so never over anything
 * written since. Never throws: an ask not put back stays closed, as before.
 */
export async function reopenParked(objects: SessionObjects, runId: string, closed: ClosedParked): Promise<void> {
  try {
    await objects.putJsonIf(pendingKey(runId), closed.ask, { ifMatch: closed.etag });
  } catch {
    // Closed it stays: answering it says the ticket ran again.
  }
}

/**
 * The answer taken for an ask, for the worker to check against its own copy of the ask. Null
 * while there is none. pending.json is where an answer is taken, so it is read first: while it
 * holds the ask itself, or says the worker withdrew it, there is no answer. Once a later ask took
 * its place, the answer is read from its own record.
 */
export async function readAnswer(objects: SessionObjects, runId: string, askId: string): Promise<AnswerRecord | null> {
  const value = await objects.getJson(pendingKey(runId));
  const taken = answeredIn(value, askId);
  if (taken !== null) return taken;
  if (readPendingAsk(value)?.askId === askId || withdrawnIn(value, askId)) return null;
  return answerRecordIn(await objects.getJson(answerKey(runId, askId)), askId);
}

/** A message as messages.json keeps it: a long one's start, and where its whole is. */
type KeptMessage = SessionMessage & { whole?: string; chars?: number };

/** The messages kept, oldest first, each once. */
function messagesIn(value: unknown): KeptMessage[] {
  if (!Array.isArray(value)) return [];
  const kept: KeptMessage[] = [];
  for (const item of value) {
    const message = readSessionMessage(item);
    if (message === null || message.seq <= (kept.at(-1)?.seq ?? 0)) continue;
    const whole = isRecord(item) && typeof item.whole === "string" && WHOLE_ID.test(item.whole) ? item.whole : undefined;
    const chars = isRecord(item) && typeof item.chars === "number" && Number.isSafeInteger(item.chars) ? item.chars : undefined;
    kept.push({ ...message, ...(whole ? { whole, ...(chars ? { chars } : {}) } : {}) });
  }
  return kept;
}

/** A message's whole text, read from where it is kept apart. Its start when that cannot be read. */
async function wholeOf(objects: SessionObjects, runId: string, message: KeptMessage): Promise<SessionMessage> {
  const { whole, chars: _chars, ...said } = message;
  if (whole === undefined) return said;
  const kept = await objects.getJson(messageTextKey(runId, whole));
  const text = isRecord(kept) ? checkMessage(kept.text) : null;
  return text?.ok ? { ...said, text: text.value } : said;
}

/**
 * The messages after `after`, each whole, oldest first: as many as fit MESSAGES_READ_BYTES, and
 * always the first. The worker asks again for the rest.
 */
export async function readMessages(objects: SessionObjects, runId: string, after: number): Promise<SessionMessage[]> {
  const fresh = messagesIn(await objects.getJson(messagesKey(runId))).filter((message) => message.seq > after);
  const out: SessionMessage[] = [];
  let bytes = 0;
  for (const message of fresh) {
    const whole = await wholeOf(objects, runId, message);
    bytes += Buffer.byteLength(JSON.stringify(whole));
    if (out.length > 0 && bytes > MESSAGES_READ_BYTES) break;
    out.push(whole);
  }
  return out;
}

/** One message, whole, by its number: for the page that offers all of a long one. Null when there is none. */
export async function readMessage(objects: SessionObjects, runId: string, seq: number): Promise<SessionMessage | null> {
  const message = messagesIn(await objects.getJson(messagesKey(runId))).find((one) => one.seq === seq);
  return message ? await wholeOf(objects, runId, message) : null;
}

const FULL = `This session has had the ${MAX_MESSAGES} messages it takes.`;

/** How many bytes a value takes as JSON writes it, in UTF-8. */
const writtenBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** A long message's start, as the list keeps it: within MESSAGE_INLINE characters and MESSAGE_INLINE_BYTES as written. */
function startOf(text: string): string {
  let most = MESSAGE_INLINE;
  let start = excerpt(text, most);
  while (writtenBytes(start) > MESSAGE_INLINE_BYTES && most > 1) {
    most = Math.floor(most * 0.8);
    start = excerpt(text, most);
  }
  return start;
}

export type Appended = { ok: true; seq: number } | { ok: false; status: 400 | 503; error: string };

/**
 * Appends a message over the version read. Another written at the same moment makes it try again.
 * A session that has all the messages it takes refuses more with 400, not 409: the page says
 * a 409 means the session has ended, and shows a 400's own words.
 */
export async function appendMessage(
  objects: SessionObjects,
  runId: string,
  text: string,
  by: string,
  now: () => number,
): Promise<Appended> {
  // A conditional write that loses, and finds the very body it meant to write already there,
  // counts as its own: so a write that landed though its answer was lost is not made twice.
  // Two people's same words at the same millisecond would make the same body, and the loser
  // would count the winner's message as its own. The note makes each request's body its own;
  // readers pass over it.
  const note = randomBytes(8).toString("hex");
  // A long message is kept whole apart first, and the list holds its start: written before the
  // list names it, so a reader never finds a name with nothing behind it. Long by its characters,
  // or by its bytes as written; and only once the list is known to have room for it.
  const long = text.length > MESSAGE_INLINE || writtenBytes(text) > MESSAGE_INLINE_BYTES;
  const whole = `m${note}`;
  let keptApart = false;
  for (let attempt = 0; attempt < APPEND_TRIES; attempt++) {
    const read = await objects.getJsonTagged(messagesKey(runId));
    const kept = messagesIn(read?.value);
    if (kept.length >= MAX_MESSAGES) return { ok: false, status: 400, error: FULL };
    const seq = (kept.at(-1)?.seq ?? 0) + 1;
    const message: SessionMessage = { seq, text, by, at: new Date(now()).toISOString() };
    const entry = long ? { ...message, text: startOf(text), whole, chars: text.length } : message;
    const list = [...kept, { ...entry, note }];
    // What the bucket's reader would not take is never written: no read of the list would work after it.
    if (writtenBytes(list) >= MAX_JSON_BYTES) return { ok: false, status: 400, error: FULL };
    if (long && !keptApart) {
      await objects.putJsonIf(messageTextKey(runId, whole), { text }, { ifNoneMatch: "*" });
      keptApart = true;
    }
    const condition = read ? { ifMatch: read.etag } : ({ ifNoneMatch: "*" } as const);
    if ((await objects.putJsonIf(messagesKey(runId), list, condition)) !== null) {
      return { ok: true, seq };
    }
  }
  return { ok: false, status: 503, error: "Other messages were being written at the same moment. Send it again." };
}

// --- the worker's calls -----------------------------------------------------------------

/** The session's routes for a worker, with the run's token. */
export const SESSION_ROUTES: ReadonlySet<string> = new Set(["/runs/ask", "/runs/ask/close", "/runs/answer", "/runs/messages"]);

/** What a coding run's worker calls with: its run, its ticket and its repository. */
export interface SessionRun {
  runId: string;
  issueKey: string;
  repo: string;
}

/**
 * One of the session's calls from a coding run's worker. Its token has been checked by then,
 * and for POST /runs/ask, that the ticket does not say the run has ended. A new ask is pushed
 * to every browser that takes alerts, once, however often the worker sends it, and tried again
 * when it does not go out (alertOnce); `contact` is Autopilot's own address, which the push
 * services are given.
 */
export async function sessionCall(
  path: string,
  query: string,
  body: unknown,
  run: SessionRun,
  deps: Deps,
  contact: string,
): Promise<HttpResponse> {
  const objects = deps.ui.runs.sessions ?? null;
  const params = new URLSearchParams(query);
  try {
    switch (path) {
      case "/runs/ask": {
        if (!objects) return json(409, { error: "Autopilot has no bucket for sessions yet" });
        const ask = readAsk(body);
        if (ask === null) return json(400, { error: "not an ask" });
        const waitUntil = isRecord(body) ? body.waitUntil : undefined;
        const until = typeof waitUntil === "string" ? Date.parse(waitUntil) : Number.NaN;
        if (!(until > deps.now() && until <= deps.now() + WAIT_AHEAD_MS)) {
          return json(400, { error: "waitUntil is not a time within the session's wait" });
        }
        // What the worker reads an answer by: an answer is held to it while the worker waits.
        const reads = isRecord(body) ? readReads(body.reads) : null;
        const pending: PendingAsk = {
          ...ask,
          v: 1,
          runId: run.runId,
          askedAt: new Date(deps.now()).toISOString(),
          waitUntil: new Date(until).toISOString(),
          ticket: run.issueKey,
          repo: run.repo,
          ...(reads ? { reads } : {}),
        };
        if (readPendingAsk(pending) === null) return json(400, { error: "not an ask" });
        // Settings, Runs may let Autopilot answer it: decided before anything is kept, and kept
        // so in one write. The worker reads the answer at its next look, as it reads a person's.
        const auto = autoAnswerOf(pending, await runAutoNow(deps, "POST /runs/ask"));
        const opened = await openPending(objects, run.runId, pending, auto ? { answer: auto, nowMs: deps.now() } : null);
        if (opened.kept === "another") return json(409, { error: "another ask of this run is still open" });
        deps.recent.note("POST /runs/ask", `run ${run.runId} asks ${ask.askId} (${ask.kind})`);
        if (auto && opened.kept === "waiting" && opened.now) {
          deps.recent.note("POST /runs/ask", `${ask.askId} of run ${run.runId} was not answered by Autopilot: its answer did not fit the ask`);
        }
        // Kept as waiting, now or before: the person is alerted, once.
        if (opened.kept === "waiting") await alertOnce(deps, sessionAlert(run.runId, run.issueKey, ask), contact);
        // Autopilot's: nobody is asked, nobody is alerted, and what follows is made, or finished
        // when the call that answered died before it was.
        if (opened.kept === "answered" && opened.record.auto === true) await keptByItself(objects, run, pending, opened.record, opened.now, deps);
        return json(200, { ok: true });
      }
      case "/runs/ask/close": {
        const askId = isRecord(body) ? body.askId : undefined;
        if (typeof askId !== "string" || !ASK_ID.test(askId)) return json(400, { error: "say which ask" });
        // closed: whether the ask is withdrawn, or with `park` left for later, so this run can take
        // no answer for it. False when the person's answer was taken first, and `answer` is that
        // answer, the same each time the call is made: the worker needs no other read to learn it.
        // An older worker reads `closed` only.
        const park = isRecord(body) && body.park === true;
        const done = objects
          ? await (park ? parkPending : closePending)(objects, run.runId, askId, deps.now())
          : false;
        if (park && done) deps.recent.note("POST /runs/ask/close", `run ${run.runId} left ${askId} for later`);
        const answer = objects && !done ? await readAnswer(objects, run.runId, askId) : null;
        return json(200, { ok: true, closed: done, ...(answer ? { answer } : {}) });
      }
      case "/runs/answer": {
        const askId = params.get("ask") ?? "";
        if (!ASK_ID.test(askId)) return json(400, { error: "say which ask" });
        return json(200, { answer: objects ? await readAnswer(objects, run.runId, askId) : null });
      }
      case "/runs/messages": {
        const after = params.get("after") ?? "0";
        if (!/^(?:0|[1-9][0-9]{0,8})$/.test(after)) return json(400, { error: "after must be a message's number" });
        return json(200, { messages: objects ? await readMessages(objects, run.runId, Number(after)) : [] });
      }
      default:
        return json(404, { error: "not found" });
    }
  } catch (error) {
    deps.recent.note(`worker call ${path}`, `S3 failed for run ${run.runId}: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
}

/**
 * What follows Autopilot's own answer to an ask (Settings, Runs; kept by openPending in the write
 * that kept the ask): the answer's record and the ticket's history (keepTaken), the run's record
 * (keepRunAnswer), and Home's kept copy dropped. Each is safe to make twice: the call made again
 * for the ask finishes what one that died midway left. Never throws.
 */
async function keptByItself(objects: SessionObjects, run: SessionRun, pending: PendingAsk, record: AnswerRecord, now: boolean, deps: Deps): Promise<void> {
  const where = "POST /runs/ask";
  try {
    if (now) {
      deps.recent.note(where, `Autopilot ${pending.kind === "plan" ? "approved the plan" : "took Claude's recommended answers"} for ${pending.askId} of run ${run.runId}`);
    }
    await keepTaken(objects, run.runId, pending, record, deps);
    await keepAnswered(deps, run.runId, { ok: true, taken: { record, turn: pending.kind } });
    // Home's Needs you is kept for a few seconds: the ask never shows there.
    delete deps.webMemory.home;
  } catch (error) {
    deps.recent.note(where, `what follows Autopilot's answer to ${pending.askId} of run ${run.runId} was not all kept: ${safeReason(error)}`);
  }
}

// --- the web app's calls ----------------------------------------------------------------

/**
 * The run's worker task, while it is a ticket's coding run that is not over: as Stop and the
 * runs going on now see it, from ECS's list. Null when the run is over. Throws when ECS
 * cannot be asked.
 */
export async function liveCodingTask(runId: string, deps: Deps): Promise<TaskSummary | null> {
  const tasks = await deps.launcher.recentTasks();
  const task = tasks.find((one) => one.runId === runId && TASK_ID.test(one.taskId));
  if (!task || STOPPED.has(task.lastStatus)) return null;
  const { kind, ticketKey } = startedFor(task.startedBy);
  return kind === "run" && ticketKey !== null ? task : null;
}

type Checked = { runId: string; objects: SessionObjects; over: boolean } | HttpResponse;

/** What both routes check first: the run, who calls, the bucket, and whether the run is live. */
async function sessionOf(call: WebCall, route: string): Promise<Checked> {
  const { deps, who } = call;
  const runId = call.params.id ?? "";
  if (!RUN_ID.test(runId)) return json(404, { error: "no such run" });
  // Kept as who answered: the same rule as a login GitHub gives.
  if (!LOGIN.test(who.login)) return json(403, { error: "not allowed" });
  const objects = deps.ui.runs.sessions ?? null;
  if (!objects) return json(409, { error: "Autopilot has no bucket for sessions yet" });
  let task: TaskSummary | null;
  try {
    task = await liveCodingTask(runId, deps);
  } catch (error) {
    deps.recent.note(route, `ECS could not list the tasks: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "ECS" });
  }
  return { runId, objects, over: task === null };
}

const RUN_OVER = "the run is over";
/** Said when the ticket ran again after the run that left its question for later. */
export const ASK_SUPERSEDED = "The ticket has run again since this question was asked, so it is closed. Answer on the ticket's newest run.";

/**
 * Whether the ticket has a run that started after `runId`, or was started over since, by its
 * notes: then a question `runId` left for later is over, and an answer to it could only meet
 * another run's questions. Null when Linear cannot say.
 */
async function ranAgainSince(deps: Deps, ticket: string, runId: string): Promise<boolean | null> {
  try {
    const linear = await deps.linear();
    const issue = await linear.getIssue(ticket);
    if (issue === null || issue.identifier.toUpperCase() !== ticket.toUpperCase()) return false;
    const bodies = await linear.commentBodies(issue.id);
    const notes = readNotes(bodies);
    const at = notes.findLastIndex((note) => note?.state === "started" && note.runId === runId);
    return at >= 0 && notes.some((note, index) => index > at && ((note?.state === "started" && note.runId !== runId) || startedOverBy(bodies[index]!) !== null));
  } catch {
    return null;
  }
}

const isResponse = (value: Checked): value is HttpResponse => "statusCode" in value;

/**
 * Starts the ticket's next run with an answer given on the run's page, as Answer on the feature's
 * page does (postToTicket): the answer goes into the ticket, and the label moves. `postKey` makes
 * a send made again the same send.
 */
export type Restart = (ticketKey: string, text: string, postKey: string, login: string, deps: Deps) => Promise<HttpResponse>;

/**
 * POST /api/runs/:id/answer: the person's answer to what the session asks. Once the run is over,
 * an ask it left for later is still answered here (answerParked), and the answer starts the
 * ticket's next run.
 */
export async function answerRun(call: WebCall, restart?: Restart): Promise<HttpResponse> {
  const { deps, who, body } = call;
  const route = `POST /api/runs/${call.params.id ?? ""}/answer`;
  if (!isRecord(body) || typeof body.askId !== "string" || !ASK_ID.test(body.askId)) {
    return json(400, { error: "Say which question this answers." });
  }
  const live = await sessionOf(call, route);
  if (isResponse(live)) return live;
  if (live.over) return restart ? await answerParked(call, route, live, body.askId, restart) : json(409, { error: RUN_OVER });
  let answered: Answered;
  try {
    answered = await answerPending(live.objects, live.runId, body.askId, body.answer, who.login, deps.now(), false, deps);
  } catch (error) {
    deps.recent.note(route, `S3 failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (!answered.ok) return json(answered.status, { error: answered.error });
  deps.recent.note(route, `${who.login} answered ${body.askId}`);
  await keepAnswered(deps, live.runId, answered);
  // Home's Needs you is kept for a few seconds: the card goes at once.
  delete deps.webMemory.home;
  const result: AnswerAskResult = { ok: true };
  return json(200, result);
}

/**
 * An answer just taken, on the record of the run that asked (run-record.ts), for Insights: who
 * answered and when, and for a plan whether it was approved. Kept also when it comes after the
 * run ended, so a person's turn runs from the ask to the answer across runs. Never throws.
 */
async function keepAnswered(deps: Deps, runId: string, answered: Answered): Promise<void> {
  if (!answered.ok || !answered.taken) return;
  const { record, turn } = answered.taken;
  const verdict = record.answer.kind === "plan" ? (record.answer.approved ? "approved" : "changes") : undefined;
  await keepRunAnswer(deps, runId, {
    askId: record.askId,
    turn,
    at: Date.parse(record.at),
    by: record.by,
    ...(verdict ? { verdict } : {}),
    // Autopilot's own: no person's answer, and no person's turn (insights-rows.ts).
    ...(record.auto ? { auto: true as const } : {}),
  });
}

/**
 * The answer to an ask a run left for later, given once the run is over: taken as any answer is,
 * then the ticket's next run is started with it, and picks the session back up. Nothing is taken
 * while Autopilot is paused: the run would not start. When the start fails, the answer is kept
 * and the reply says why: a send made again makes only the start again, with the answer kept.
 * The ticket's next run, however it starts, gets that answer.
 */
async function answerParked(
  call: WebCall,
  route: string,
  at: { runId: string; objects: SessionObjects },
  askId: string,
  restart: Restart,
): Promise<HttpResponse> {
  const { deps, who, body } = call;
  let taken: ParkedAnswer | null;
  try {
    const pending = await readPending(at.objects, at.runId);
    if (pending?.askId === askId && pending.parkedAt !== undefined) {
      try {
        if ((await readPause(deps.ui.store)).paused) return json(409, { error: "Autopilot is paused" });
      } catch (error) {
        deps.recent.note(route, `the pause switch could not be read: ${safeReason(error)}`);
        return json(502, { error: "upstream", connector: "AWS" });
      }
      // A ticket that ran again since has questions of its own run, if any: this one is over.
      if (pending.ticket !== undefined) {
        const again = await ranAgainSince(deps, pending.ticket, at.runId);
        if (again === null) return json(502, { error: "upstream", connector: "Linear" });
        if (again) {
          await closeParked(at.objects, at.runId, deps.now());
          delete deps.webMemory.home;
          deps.recent.note(route, `${askId} of run ${at.runId} was closed, not answered: ${pending.ticket} ran again since`);
          return json(409, { error: ASK_SUPERSEDED });
        }
      }
      const answered = await answerPending(at.objects, at.runId, askId, isRecord(body) ? body.answer : undefined, who.login, deps.now(), true, deps);
      if (!answered.ok) {
        // Closed between the read and the write: the ticket's next run started meanwhile (launch.ts).
        const closed = answered.error === NOT_WAITING && closedParked(await at.objects.getJson(pendingKey(at.runId)), askId);
        return json(answered.status, { error: closed ? ASK_SUPERSEDED : answered.error });
      }
      deps.recent.note(route, `${who.login} answered ${askId}, which run ${at.runId} left for later`);
      await keepAnswered(deps, at.runId, answered);
    }
    // Taken now, or by a send before whose start did not finish.
    taken = await readParkedAnswer(at.objects, at.runId);
    // Left for later, then closed: the ticket ran again (closeParked).
    if (taken === null && closedParked(await at.objects.getJson(pendingKey(at.runId)), askId)) return json(409, { error: ASK_SUPERSEDED });
  } catch (error) {
    deps.recent.note(route, `S3 failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (taken === null || taken.ask.askId !== askId || taken.ask.ticket === undefined) return json(409, { error: RUN_OVER });
  delete deps.webMemory.home;
  const started = await restart(taken.ask.ticket, parkedAnswerText(taken), `answer-${askId}`, taken.record.by, deps);
  if (started.statusCode !== 200) return started;
  try {
    await markStarted(at.objects, at.runId, askId, deps.now());
  } catch (error) {
    deps.recent.note(route, `the start of ${askId}'s run could not be marked: ${safeReason(error)}`);
  }
  const result: AnswerAskResult = { ok: true, resumes: true };
  return json(200, result);
}

/**
 * An answer to an ask left for later, as the ticket keeps it: each question with what was picked.
 * Within what a post to the ticket takes (THREAD_POST_MAX): a longer one says where it stops, and
 * where its whole is. The run it starts is given the whole answer (resume.ts, `answered`).
 */
export function parkedAnswerText({ ask, record }: ParkedAnswer): string {
  const { answer } = record;
  const text =
    ask.kind === "plan" || answer.kind === "plan"
      ? answerSummary(ask, answer)
      : ask.questions
          .map((question, i) => {
            const one = answer.answers[i];
            const said = one ? [one.picked.join(", "), one.own ?? ""].filter((part) => part !== "").join(" · ") : "";
            return `${question.question}: ${said || "(no answer)"}`;
          })
          .join("\n");
  if (text.length <= THREAD_POST_MAX) return text;
  const tail = `\n\n(Shortened here: the whole answer, ${text.length.toLocaleString("en-US")} characters, is on the run's page in Autopilot, and the run it starts is given all of it.)`;
  return `${excerpt(text, THREAD_POST_MAX - tail.length)}${tail}`;
}

/** POST /api/runs/:id/messages: words for Claude while the session runs. */
export async function messageRun(call: WebCall): Promise<HttpResponse> {
  const { deps, who, body } = call;
  const route = `POST /api/runs/${call.params.id ?? ""}/messages`;
  const text = checkMessage(isRecord(body) ? body.text : undefined);
  if (!text.ok) return json(400, { error: text.why });
  const live = await sessionOf(call, route);
  if (isResponse(live)) return live;
  if (live.over) return json(409, { error: RUN_OVER });
  let appended: Appended;
  try {
    appended = await appendMessage(live.objects, live.runId, text.value, who.login, deps.now);
  } catch (error) {
    deps.recent.note(route, `S3 failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (!appended.ok) return json(appended.status, { error: appended.error });
  deps.recent.note(route, `${who.login} wrote to run ${live.runId} (message ${appended.seq})`);
  const result: SessionMessageResult = { ok: true, seq: appended.seq };
  return json(200, result);
}

/**
 * GET /api/runs/:id/said?ask=<askId> or ?message=<seq>: the whole of an answer or a message the
 * run's page shows shortened. A read of the run's own records only: no task is asked about.
 */
export async function saidRun(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const runId = call.params.id ?? "";
  const route = `GET /api/runs/${runId}/said`;
  if (!RUN_ID.test(runId)) return json(404, { error: "no such run" });
  const objects = deps.ui.runs.sessions ?? null;
  if (!objects) return json(404, { error: "Autopilot has no bucket for sessions yet" });
  const params = call.query;
  const askId = params.get("ask");
  const seq = params.get("message");
  try {
    if (askId !== null) {
      if (!ASK_ID.test(askId)) return json(400, { error: "say which question" });
      const record = await readAnswer(objects, runId, askId);
      if (record === null) return json(404, { error: "no such answer" });
      const body: SessionSaid = { kind: "answer", record };
      return json(200, body);
    }
    if (seq !== null && /^[1-9][0-9]{0,8}$/.test(seq)) {
      const message = await readMessage(objects, runId, Number(seq));
      if (message === null) return json(404, { error: "no such message" });
      const body: SessionSaid = { kind: "message", message };
      return json(200, body);
    }
    return json(400, { error: "say which answer or message" });
  } catch (error) {
    deps.recent.note(route, `S3 failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
}

// --- Home's Needs you -------------------------------------------------------------------

/** The run page of a ticket, in the web app. */
function runPage(deps: Deps, ticketKey: string): string {
  const web = deps.env.web;
  return `${web.state === "on" ? web.config.origin : ""}/run/${encodeURIComponent(ticketKey)}`;
}

/** The ask as a card shows it: the ask alone, without what the record keeps around it. */
function askOf(pending: PendingAsk): Ask {
  return pending.kind === "questions"
    ? { askId: pending.askId, kind: "questions", questions: pending.questions }
    : { askId: pending.askId, kind: "plan", plan: pending.plan };
}

/**
 * A `session` gate for each coding run going on now whose session waits on the person: what
 * Claude asks, or its plan, with a link to the run's page. `tickets` are Home's rows, for each
 * ticket's title, address and parts. A run whose ticket Home does not show is left out: Home
 * shows every ticket a run is going on. `listed` is ECS's tasks when they were read already.
 * Throws when ECS cannot be asked.
 */
export async function sessionGates(
  deps: Deps,
  tickets: readonly TicketRow[],
  listed?: readonly TaskSummary[],
): Promise<SessionGate[]> {
  const objects = deps.ui.runs.sessions ?? null;
  if (!objects) return [];
  const tasks = listed ?? (await deps.launcher.recentTasks());
  const live = tasks.filter(
    (task) => task.runId !== undefined && RUN_ID.test(task.runId) && TASK_ID.test(task.taskId) && !STOPPED.has(task.lastStatus),
  );
  const gates = await Promise.all(
    live.map(async (task): Promise<SessionGate | null> => {
      const { kind, ticketKey } = startedFor(task.startedBy);
      if (kind !== "run" || ticketKey === null) return null;
      const row = tickets.find((ticket) => ticket.key === ticketKey);
      if (!row) return null;
      const pending = await readPending(objects, task.runId!).catch(() => null);
      if (pending === null || !stillAsked(pending, deps.now())) return null;
      return gateOf(deps, pending, { ticketKey, ticketTitle: row.title, ticketUrl: row.url, repo: row.repo, parts: row.parts });
    }),
  );
  return gates.filter((gate): gate is SessionGate => gate !== null);
}

/**
 * Home's card for each ask a run left for later, once the run is over: it stands in for its
 * ticket's questions card (withSessions in home.ts), and the ask is answered on the run's page.
 * A questions card names its run in its id, `<ticket>:<runId>`.
 */
export async function parkedGates(deps: Deps, gates: readonly Gate[]): Promise<SessionGate[]> {
  const objects = deps.ui.runs.sessions ?? null;
  if (!objects) return [];
  const found = await Promise.all(
    gates.map(async (gate): Promise<SessionGate | null> => {
      if (gate.kind !== "questions") return null;
      const runId = gate.id.slice(gate.ticketKey.length + 1);
      if (gate.id !== `${gate.ticketKey}:${runId}` || !RUN_ID.test(runId)) return null;
      const pending = await readPending(objects, runId).catch(() => null);
      // Its answer starts the ticket's next run: the ask names the ticket.
      if (pending === null || pending.parkedAt === undefined || pending.ticket !== gate.ticketKey) return null;
      return gateOf(deps, pending, gate);
    }),
  );
  return found.filter((gate): gate is SessionGate => gate !== null);
}

/** A session's card on Home, for the ask it waits on. */
function gateOf(
  deps: Deps,
  pending: PendingAsk,
  about: Pick<SessionGate, "ticketKey" | "ticketTitle" | "ticketUrl" | "repo" | "parts">,
): SessionGate {
  const first = pending.kind === "questions" ? pending.questions[0]?.question : undefined;
  return {
    id: `session:${pending.runId}:${pending.askId}`,
    kind: "session",
    ticketKey: about.ticketKey,
    ticketTitle: about.ticketTitle,
    ticketUrl: about.ticketUrl,
    repo: about.repo,
    ...(about.parts !== undefined ? { parts: about.parts } : {}),
    detail: pending.kind === "plan" ? "Plan ready for your OK" : `Claude asks: ${first ?? "a question"}`,
    action: { label: pending.kind === "plan" ? "Review the plan" : "Answer", href: runPage(deps, about.ticketKey) },
    waitingSince: pending.askedAt,
    runId: pending.runId,
    ask: askOf(pending),
  };
}
