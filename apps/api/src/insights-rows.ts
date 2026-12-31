import {
  INSIGHTS_TICKETS_KEY,
  readInsightsRows,
  rowRunOf,
  unreadableRowsKey,
  withAssignees,
  type TicketLinear,
  withBoard,
  withDropped,
  withRowMerge,
  withRowRun,
  type InsightsRows,
  type RowMerge,
  type RunRecord,
} from "@autopilot/core";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { safeReason } from "./errors";
import type { Deps } from "./ports";
import { triedAgain } from "./try-again";
import { AGAIN, untilWritten } from "./web/tickets/record";

/**
 * Insights' fact table (core's insights-rows.ts), kept as things happen: each change of a run's
 * record puts the run's summary in its ticket's row, and each merge Autopilot learns of goes on
 * the row. One document, changed by a conditional write over the version read, tried again when
 * another copy of the function wrote first; one that cannot be read is kept aside before it is
 * started again. Only Put and Get. Never fails what it is part of: a failure is noted.
 */

const WHERE = "insights";

/** Changes the rows. True when they changed. */
export async function changeRows(deps: Deps, change: (doc: InsightsRows | null) => InsightsRows | null): Promise<boolean> {
  const objects = deps.ui.development.writes;
  if (!objects) return false;
  return triedAgain(deps, () =>
    untilWritten(deps, async () => {
      const there = await objects.getJsonTagged(INSIGHTS_TICKETS_KEY);
      const doc = there === null ? null : readInsightsRows(there.value);
      if (there !== null && doc === null) {
        const copy = unreadableRowsKey(deps.now());
        try {
          await objects.putJsonIf(copy, there.value, { ifNoneMatch: "*" });
          deps.recent.note(WHERE, `the ticket rows could not be read: kept as ${copy}, and started again`);
        } catch (error) {
          deps.recent.note(WHERE, `the ticket rows could not be read, nor kept aside, so they were left as they are: ${safeReason(error)}`);
          return false;
        }
      }
      const next = change(doc);
      if (next === null) return false;
      const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
      return (await objects.putJsonIf(INSIGHTS_TICKETS_KEY, next, condition)) !== null ? true : AGAIN;
    }),
  );
}

/** A run's record as it now stands, in its ticket's row. A run of no ticket has no row. Never throws. */
export async function keepRowRun(deps: Deps, record: RunRecord): Promise<void> {
  if (record.ticket === null) return;
  const ticket = record.ticket;
  try {
    await changeRows(deps, (doc) => rowsWithRecord(doc, record, deps.now()));
  } catch (error) {
    deps.recent.note(WHERE, `run ${record.runId} was not put in ${ticket}'s row: ${safeReason(error)}`);
  }
}

/**
 * The rows with a run's record in its ticket's row, as each change of the record puts it there
 * (keepRowRun), with whose the ticket was as the run started. Null when nothing changes, or the
 * run is no ticket's.
 */
export function rowsWithRecord(doc: InsightsRows | null, record: RunRecord, nowMs: number): InsightsRows | null {
  if (record.ticket === null) return null;
  const creator = record.creator;
  return withRowRun(doc, record.ticket, record.title, rowRunOf(record), nowMs, { assignee: assigneeAtStart(record), ...(creator !== undefined ? { creator } : {}) });
}

/**
 * Whose the ticket was in Linear as the run started (whose.ts): its record's owner. Only a start
 * recorded as the run started can say the ticket had nobody: one since owners were recorded (it
 * names whose Claude plan it uses) with no owner. Any other says nothing (undefined), and the row
 * keeps what it knew: a record from before; one begun at the run's end, its start's write having
 * failed (its plan is the worker's); one whose start the fill of the past took from the notes.
 */
export function assigneeAtStart(record: Pick<RunRecord, "owner" | "plan" | "startedAt" | "filledAt">): string | null | undefined {
  if (record.owner) return record.owner.linear;
  return record.plan !== null && record.startedAt !== null && record.filledAt === null ? null : undefined;
}

/** A merge of one of a ticket's pull requests, on its row. Never throws. */
export async function keepRowMerge(deps: Deps, ticket: string, merge: RowMerge): Promise<void> {
  try {
    await changeRows(deps, (doc) => withRowMerge(doc, ticket, merge, deps.now()));
  } catch (error) {
    deps.recent.note(WHERE, `the merge of ${merge.url} was not put in ${ticket}'s row: ${safeReason(error)}`);
  }
}

/** A ticket taken off Autopilot, as the person presses it: its row ends there. Never throws. */
export async function keepDropped(deps: Deps, ticket: string): Promise<void> {
  try {
    await changeRows(deps, (doc) => withDropped(doc, ticket, deps.now(), deps.now()));
  } catch (error) {
    deps.recent.note(WHERE, `${ticket} was not marked dropped in its row: ${safeReason(error)}`);
  }
}

/** Home's board is put into the rows at most this often by a copy. */
export const ROWS_BOARD_MS = 5 * 60_000;

/**
 * The rows as Home's board says (core's withBoard), from the board the build has read already,
 * whole or not, at most once in ROWS_BOARD_MS by this copy: what was dropped, and whose each
 * ticket is now (its assignee and its creator, for the one rule of whose a ticket is). One read of the rows, a
 * write only when something changes. Never throws.
 */
export async function keepBoardDrops(deps: Deps, issues: readonly Pick<BoardIssue, "identifier" | "stateType" | "overAt" | "updatedAt" | "assignee" | "creator">[], whole: boolean): Promise<void> {
  const last = deps.webMemory.rowsBoardAt;
  if (last !== undefined && deps.now() - last < ROWS_BOARD_MS) return;
  deps.webMemory.rowsBoardAt = deps.now();
  try {
    const ms = (at: string | null | undefined) => (at ? Date.parse(at) : NaN);
    const board = new Map(issues.map((issue) => [issue.identifier, { stateType: issue.stateType, overAt: Number.isFinite(ms(issue.overAt)) ? ms(issue.overAt) : null }]));
    const times = issues.map((issue) => ms(issue.updatedAt)).filter((at) => Number.isFinite(at));
    const oldest = whole ? null : times.length > 0 ? Math.min(...times) : Number.POSITIVE_INFINITY;
    // Whose each is now: a board read without assignees or creators says nothing of them.
    const assignees = new Map<string, TicketLinear>();
    for (const issue of issues) {
      const said: TicketLinear = {
        ...(issue.assignee !== undefined ? { assignee: issue.assignee?.id ?? null } : {}),
        ...(issue.creator !== undefined ? { creator: issue.creator } : {}),
      };
      if (Object.keys(said).length > 0) assignees.set(issue.identifier, said);
    }
    await changeRows(deps, (doc) => {
      const dropped = withBoard(doc, board, oldest, deps.now());
      return withAssignees(dropped ?? doc, assignees) ?? dropped;
    });
  } catch (error) {
    deps.recent.note(WHERE, `the board was not put into the ticket rows: ${safeReason(error)}`);
  }
}
