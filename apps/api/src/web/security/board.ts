import type { HomeScreen } from "@autopilot/core";
import { loadHome } from "../../home";
import type { Deps } from "../../ports";
import type { TicketBoard } from "./fix-loop";

/**
 * How far each finding's ticket is, from Home's board: the one read of Autopilot's latest tickets
 * that Home and the frame share (loadHome), never a read of its own per ticket, for the
 * Findings list. A finding's pull request, as the fix loop keeps it, comes first (ticketStatusOf).
 */

/** How old a board the list may use: the frame reads Home every 30 seconds on every page. */
export const BOARD_MAX_AGE_MS = 5 * 60_000;
/** How long the list waits for the board when this copy has none: past it, the words fall back to "Ticket". */
export const BOARD_WAIT_MS = 3_000;

/**
 * Each ticket on Home's board by key, with its status. A ticket Autopilot has not started on, as
 * far as Home can tell (no note, no pull request), waits to start: it is queued.
 */
export function boardOf(home: Pick<HomeScreen, "tickets">): TicketBoard {
  return new Map(
    home.tickets.map((row) => [
      row.key.toUpperCase(),
      row.status === "blocked" && row.actor === "person" && row.pull === null && !(row.parts ?? []).some((part) => part.pull) ? "queued" : row.status,
    ]),
  );
}

/** Home's board, as this copy has it or reads it now. Null when it cannot be had in time: nothing fails for it. */
export async function ticketBoard(deps: Deps): Promise<TicketBoard | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((done) => {
    timer = setTimeout(() => done(null), BOARD_WAIT_MS);
  });
  try {
    const home = await Promise.race([loadHome(deps, BOARD_MAX_AGE_MS).catch(() => null), late]);
    return home === null ? null : boardOf(home);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
