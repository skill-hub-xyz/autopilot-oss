import { FLOW_NOW_DAYS, INSIGHTS_TICKETS_KEY, TRIGGER_LABEL, readInsightsRows, readRowRun, readRunRecord, rowRunOf, runRecordKey, withBoard, type BoardState, type InsightsRows, type RowRun, type RunRecord } from "@autopilot/core";
import type { LabelledTicket } from "@autopilot/connectors/linear";
import { safeReason } from "./errors";
import { FILL_RESERVE_MS, LIVE_ENDED_MS } from "./insights-fill";
import { changeRows, rowsWithRecord } from "./insights-rows";
import type { Deps } from "./ports";
import { moveStamp } from "./stamp";

/**
 * Insights' rows mended from the runs' records (docs/how-it-works.md, "What it keeps"). Each write
 * of a run's record is put in its ticket's row after it (run-record.ts). When that second write
 * fails after its tries, the next write of the record makes it good; the record's last write has
 * no next, so a run whose end never reached its row would stay going on Insights for good.
 *
 * A record is written after its run's end too, and that write may be its last: a person's answer
 * to a question or plan the run left for later (sessions.ts), and the result of a run found lost
 * that was on its way as it was found so (watch.ts). Their row shows an end, with the mark of what
 * may still come (lateMayCome): a person's turn still open, or found lost with no end. Those are
 * looked at as well, within MEND_LATE_MS of their end.
 *
 * By the tick, at most once in MEND_EVERY_MS by a copy: the rows are read once, and the runs
 * they show with no end, started over MEND_AFTER_MS ago (the newer are the live path's), are
 * looked at, MEND_PER_PASS a pass, those this copy looked at longest ago, or never, first; then,
 * in the places they leave and in one at least, the runs started as long ago that ended with a
 * late write still to come, in the same order. Each one's record is read; where it has writes the
 * row has not taken (rowBehind), it goes in the row as keepRowRun puts it. One write of the rows
 * for all of them, and only when one is behind: a run still going, or one whose late write has not
 * come, costs one read of its record. Never fails the tick; nothing while the team is not known,
 * or with under the fill's reserve of the function's time left.
 *
 * It cannot mend a row that lacks a run altogether (every write of the run to the rows failed): the
 * rows are where it finds the runs.
 */

const WHERE = "insights";

/** A copy looks at the rows no more often than this. */
export const MEND_EVERY_MS = 15 * 60_000;
/** The most records read in a pass. */
export const MEND_PER_PASS = 6;
/** A run started within this is left to the live path, as the fill leaves a run that ended within it. */
export const MEND_AFTER_MS = LIVE_ENDED_MS;
/**
 * How long after its end a run is looked at for a write that came later. The latest is a person's
 * answer to an ask the run left for later: the ask is kept with the run's session under
 * transcripts/, which the bucket keeps 30 days, and a ticket whose runs said nothing for as long
 * has left Insights' flow (FLOW_NOW_DAYS), where an open turn is someone's wait. A lost run's
 * result comes only while its run's token lasts, 14 days from its start.
 */
export const MEND_LATE_MS = FLOW_NOW_DAYS * 86_400_000;

/**
 * Whether a run its row shows ended may still get a write of its record that changes the row:
 * the answer to a question or plan it left for later, while the row shows that person's turn
 * open; or the result of a run found lost, while the row shows no end. Only within MEND_LATE_MS of
 * its end. Who pressed Stop, when the result was taken first, comes later too, but nothing on
 * Insights shows it.
 */
export function lateMayCome(run: RowRun, nowMs: number): boolean {
  const end = run.endedAt ?? run.lostAt;
  if (end === null || nowMs - end > MEND_LATE_MS) return false;
  return run.endedAt === null || run.stretches.some((one) => one.k === "person" && one.to === null);
}

/**
 * Whether a run's record says more than its row: a write the row has not taken (a higher count of
 * writes). A record and a row from before records counted their writes both count none: then
 * what the record makes, as the row keeps it, is set against what the row holds.
 */
export function rowBehind(row: RowRun, record: RunRecord): boolean {
  if (record.rev !== row.rev) return record.rev > row.rev;
  return record.rev === 0 && JSON.stringify(readRowRun(rowRunOf(record))) !== JSON.stringify(row);
}

/** The tick's part. A few words when it mended something, else "". Never throws. */
export async function mendRowsTick(deps: Deps, options: { teamKnown?: boolean; timeLeft?: () => number } = {}): Promise<string> {
  if (options.teamKnown === false) return "";
  const objects = deps.ui.development.writes;
  if (!objects) return "";
  const inTime = () => options.timeLeft === undefined || options.timeLeft() >= FILL_RESERVE_MS;
  if (!inTime()) return "";
  const last = deps.webMemory.rowsMendAt;
  if (last !== undefined && deps.now() - last < MEND_EVERY_MS) return "";
  deps.webMemory.rowsMendAt = deps.now();
  try {
    const now = deps.now();
    const rows = readInsightsRows((await objects.getJsonTagged(INSIGHTS_TICKETS_KEY))?.value)?.rows ?? [];
    // The runs with no end, and those ended with a write still to come.
    const open = new Map<string, RowRun>();
    const late = new Map<string, RowRun>();
    for (const row of rows) {
      for (const run of row.runs) {
        if (now - (run.startedAt ?? row.at) <= MEND_AFTER_MS) continue;
        if (run.endedAt === null && run.lostAt === null) open.set(run.runId, run);
        else if (lateMayCome(run, now)) late.set(run.runId, run);
      }
    }
    const looked = (deps.webMemory.rowsMendLooked ??= new Map());
    for (const runId of looked.keys()) if (!open.has(runId) && !late.has(runId)) looked.delete(runId);
    if (open.size === 0 && late.size === 0) return "";
    // Which to read must not rest on this copy's memory alone: the clock picks where to begin, so
    // a copy that has just started goes on from where others were; what this copy read comes last.
    const inTurn = (runIds: Iterable<string>, step: number): string[] => {
      const turn = [...runIds].sort();
      if (turn.length === 0) return [];
      const from = (Math.floor(now / MEND_EVERY_MS) * step) % turn.length;
      return [...turn.slice(from), ...turn.slice(0, from)].sort((a, b) => (looked.get(a) ?? -1) - (looked.get(b) ?? -1));
    };
    // The runs with no end keep their turn: the ended ones get the places they leave, and one at
    // least, so neither waits on the other for long.
    const first = inTurn(open.keys(), MEND_PER_PASS).slice(0, late.size > 0 ? MEND_PER_PASS - 1 : MEND_PER_PASS);
    const rest = MEND_PER_PASS - first.length;
    const queue = [...first, ...inTurn(late.keys(), rest).slice(0, rest)];
    const behind: RunRecord[] = [];
    for (const runId of queue) {
      if (!inTime()) break;
      looked.set(runId, now);
      const record = readRunRecord((await objects.getJsonTagged(runRecordKey(runId)))?.value, runId);
      if (record !== null && rowBehind((open.get(runId) ?? late.get(runId))!, record)) behind.push(record);
    }
    if (behind.length === 0) return "";
    const changed = await changeRows(deps, (doc) => {
      let next: InsightsRows | null = doc;
      let any = false;
      for (const record of behind) {
        const one = rowsWithRecord(next, record, deps.now());
        if (one !== null) [next, any] = [one, true];
      }
      return any ? next : null;
    });
    if (!changed) return "";
    // Insights reads the rows again.
    await moveStamp(deps).catch(() => undefined);
    const runs = `${behind.length} run${behind.length === 1 ? "" : "s"}`;
    deps.recent.note(WHERE, `mended ${runs} in the ticket rows from ${behind.length === 1 ? "its record" : "their records"}: ${behind.map((one) => one.runId).join(", ")}`);
    return `insights: ${runs} mended`;
  } catch (error) {
    deps.recent.note(WHERE, `the ticket rows were not mended from the runs' records: ${safeReason(error)}`);
    return "";
  }
}

/** The whole list of labelled tickets is read at most this often by a copy. */
export const LABELLED_EVERY_MS = 60 * 60_000;
/** Tickets asked for a page: the most Linear gives. */
export const LABELLED_PAGE = 250;
/** Pages read at most: past them the list is not read whole, and nothing is judged. */
export const LABELLED_PAGES = 8;

/**
 * Insights' rows judged by the whole list of the board's tickets (core's withBoard, as a whole
 * board). Home's board reads its 40 newest tickets, and judges a row off it only when the board is
 * whole or the row is newer than its oldest ticket: so with 40 or more labelled tickets, an older
 * row whose ticket lost the label in Linear was never judged, and its last turn went on for ever.
 *
 * At most once in LABELLED_EVERY_MS by a copy, the tick reads every labelled ticket, lightly
 * (labelledTickets), LABELLED_PAGE a page, following the pages to the end, LABELLED_PAGES at most.
 * Only a list read to its end is whole: a page that fails, the last page not reached, or too little
 * of the function's time left judges nothing that hour. One read of the rows; a write only when a
 * row changes. Never fails the tick; nothing while the team is not known, or with under the fill's
 * reserve of the function's time left.
 */
export async function labelledTick(deps: Deps, options: { teamKnown?: boolean; timeLeft?: () => number } = {}): Promise<string> {
  if (options.teamKnown === false) return "";
  if (!deps.ui.development.writes) return "";
  const inTime = () => options.timeLeft === undefined || options.timeLeft() >= FILL_RESERVE_MS;
  if (!inTime()) return "";
  const last = deps.webMemory.labelledAt;
  if (last !== undefined && deps.now() - last < LABELLED_EVERY_MS) return "";
  deps.webMemory.labelledAt = deps.now();
  try {
    const linear = await deps.linear();
    if (!linear.labelledTickets) return "";
    const board = new Map<string, BoardState>();
    let after: string | null = null;
    let whole = false;
    for (let page = 0; page < LABELLED_PAGES && inTime(); page++) {
      const read: { tickets: LabelledTicket[]; next: string | null } = await linear.labelledTickets({ teamKey: deps.env.teamKey, label: TRIGGER_LABEL, first: LABELLED_PAGE, after });
      for (const ticket of read.tickets) {
        const over = ticket.overAt === null ? NaN : Date.parse(ticket.overAt);
        board.set(ticket.identifier, { stateType: ticket.stateType, overAt: Number.isFinite(over) ? over : null });
      }
      if (read.next === null) {
        whole = true;
        break;
      }
      after = read.next;
    }
    if (!whole) {
      deps.recent.note(WHERE, `the labelled tickets were not read to their end (${board.size} read): no row is judged by them this hour`);
      return "";
    }
    let judged: string[] = [];
    const changed = await changeRows(deps, (doc) => {
      const next = withBoard(doc, board, null, deps.now());
      judged = next === null || doc === null ? [] : next.rows.filter((row, i) => row.dropped?.at !== doc.rows[i]?.dropped?.at).map((row) => row.key);
      return next;
    });
    if (!changed || judged.length === 0) return "";
    await moveStamp(deps).catch(() => undefined);
    deps.recent.note(WHERE, `the ${board.size} labelled tickets changed ${judged.length} ticket row${judged.length === 1 ? "" : "s"}: ${judged.join(", ")}`);
    return `insights: ${judged.length} ticket row${judged.length === 1 ? "" : "s"} judged by the labelled tickets`;
  } catch (error) {
    deps.recent.note(WHERE, `the labelled tickets were not read, so no row is judged by them this hour: ${safeReason(error)}`);
    return "";
  }
}
