import {
  HISTORY_LIMITS,
  handover,
  readAnswerRecord,
  wholeAnswerKey,
  ledgerKey,
  readLedger,
  withEntry,
  type HandedEnd,
  type LedgerEntry,
  type TicketHistory,
  type WholeAnswer,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { accountOf, readNotes } from "./messages";
import type { Deps } from "./ports";
import type { SessionObjects } from "./web/runs/sessions";

/**
 * The ticket's history, kept with the ticket and handed to each of its coding runs (core's
 * history.ts, docs/sessions.md). The control function keeps the ledger in the bucket: the person's
 * answers as they are taken, a run's notes for the next run as its result comes, and the ticket's
 * text as each run reads it. How each earlier run ended is read from the ticket's notes in Linear,
 * which are its one source.
 */

/** Conditional writes made over a ledger that changed meanwhile, before giving up. */
const TRIES = 4;

/**
 * Adds one entry to the ticket's ledger: one write over the version read, again when another
 * write came first. Never throws, and never holds up what it is part of: a ledger that cannot be
 * written loses that entry, and the call it is part of goes on.
 */
export async function addToLedger(
  objects: SessionObjects | null,
  ticket: string | undefined,
  entry: LedgerEntry,
  deps: Pick<Deps, "recent">,
): Promise<void> {
  if (!objects || ticket === undefined) return;
  try {
    const key = ledgerKey(ticket);
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const read = await objects.getJsonTagged(key);
      const next = withEntry(readLedger(read?.value, ticket), entry);
      if (next === null) return;
      const condition = read ? { ifMatch: read.etag } : ({ ifNoneMatch: "*" } as const);
      if ((await objects.putJsonIf(key, next, condition)) !== null) return;
    }
    deps.recent.note("ticket history", `${ticket}'s history was changed at the same moment: ${entry.kind} of run ${entry.runId} not kept`);
  } catch (error) {
    deps.recent.note("ticket history", `${ticket}'s history could not be written: ${safeReason(error)}`);
  }
}

/**
 * How each earlier run of the ticket ended, newest first, by the ticket's notes: Autopilot's
 * own first line, and the run's account under it. Runs that never started are not among them.
 * The notes from `runId`'s own start on are left out: that run is the one being told.
 */
export function earlierEnds(said: readonly string[], runId: string): HandedEnd[] {
  const notes = readNotes(said);
  const from = notes.findIndex((note) => note?.runId === runId);
  const before = from < 0 ? notes.length : from;
  const seen = new Set<string>();
  const ends: HandedEnd[] = [];
  for (let at = 0; at < before; at++) {
    const note = notes[at];
    if (!note || note.state !== "ended" || seen.has(note.runId)) continue;
    seen.add(note.runId);
    ends.push({ runId: note.runId, how: note.headline, why: accountOf(said[at]!, 600) });
  }
  return ends.reverse();
}

/**
 * The whole of the answers the history holds cut, newest first, within HISTORY_LIMITS.whole
 * characters: each from where it was kept whole as it was taken (sessions.ts). One that cannot be
 * read is left out, and the run is told only its start.
 */
async function wholeAnswers(
  objects: SessionObjects,
  ticket: string,
  history: TicketHistory,
  deps: Pick<Deps, "recent">,
): Promise<WholeAnswer[]> {
  const whole: WholeAnswer[] = [];
  let chars = 0;
  for (const one of history.answered) {
    if (!one.cut) continue;
    try {
      const record = readAnswerRecord(await objects.getJson(wholeAnswerKey(ticket, one.ask.askId)), one.ask);
      if (!record) continue;
      chars += JSON.stringify(record.answer).length;
      if (chars > HISTORY_LIMITS.whole) break;
      whole.push({ askId: one.ask.askId, answer: record.answer });
    } catch (error) {
      deps.recent.note("GET /runs/input", `the whole answer to ${one.ask.askId} could not be read: ${safeReason(error)}`);
    }
  }
  return whole;
}

/**
 * What a coding run is told of its ticket's earlier runs (RunInput.history), and the ticket as
 * this run reads it, kept for the runs after it. Undefined when there is nothing to tell or the
 * ledger cannot be read: the run goes on without it.
 */
export async function historyFor(
  objects: SessionObjects | null,
  at: {
    ticket: string;
    runId: string;
    title: string;
    description: string;
    said: readonly string[];
    now: number;
    /** A ticket started over: only these runs' entries are handed over (sinceStartOver in messages.ts). */
    since?: ReadonlySet<string>;
  },
  deps: Pick<Deps, "recent">,
): Promise<TicketHistory | undefined> {
  let ledger = readLedger(null, at.ticket);
  if (objects) {
    try {
      ledger = readLedger(await objects.getJson(ledgerKey(at.ticket)), at.ticket);
    } catch (error) {
      deps.recent.note("GET /runs/input", `${at.ticket}'s history could not be read: ${safeReason(error)}`);
    }
  }
  if (at.since) ledger = { ...ledger, entries: ledger.entries.filter((entry) => at.since!.has(entry.runId)) };
  const handed = handover(ledger, earlierEnds(at.said, at.runId), at, at.runId) ?? undefined;
  const whole = handed && objects ? await wholeAnswers(objects, at.ticket, handed, deps) : [];
  const history = handed && whole.length > 0 ? { ...handed, whole } : handed;
  // After the read: what this run reads is no news to itself.
  await addToLedger(
    objects,
    at.ticket,
    { kind: "ticket", runId: at.runId, at: new Date(at.now).toISOString(), title: at.title, description: at.description },
    deps,
  );
  return history;
}
