import { loadHome } from "../../home";
import type { Deps } from "../../ports";
import type { View } from "../team/mine";
import { homeFor } from "../team/shown";

/** What the development area gives the rest of the app. */

/** How old a Home answer the count may come from. The frame asks every 30 seconds, on every page. */
export const COUNT_MAX_AGE_MS = 5 * 60_000;

/**
 * The count beside Development in the sidebar: Autopilot's pull requests that wait to be
 * merged. Read from Home's own answer, which Home's page asks for every minute; on other
 * pages it is read again at most every five minutes. Null when none waits: no badge.
 */
export async function developmentCount(deps: Deps, view: View): Promise<number | null> {
  const home = await homeFor(deps, await loadHome(deps, COUNT_MAX_AGE_MS), view);
  // A ticket that waits on a pull request a person opened for it has no card: it is not counted.
  const asked = new Set(home.gates.filter((gate) => gate.kind === "ready_to_merge").map((gate) => gate.ticketKey));
  const waiting = home.tickets
    .filter((ticket) => ticket.status === "needs_you" && asked.has(ticket.key))
    .flatMap((ticket) => ticket.parts ?? [])
    .filter((part) => part.pull?.state === "open").length;
  return waiting === 0 ? null : waiting;
}
