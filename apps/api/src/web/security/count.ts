import { urgentCount } from "@autopilot/core";
import type { SummaryDoc } from "@autopilot/core/security";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { recount } from "./apply";
import { readSummary } from "./store";

/** What Security gives the frame. */

/** How old a count the frame may be given, in ms: it asks every 30 seconds, on every page. */
export const COUNT_MAX_AGE_MS = 30_000;
/** How many repositories whose count went stale are counted again in one call. */
const RECOUNT_AT_ONCE = 2;

/** The critical and high findings that wait on a person, as the summary counts them. A count that is no number counts as none. */
const urgentIn = (summary: SummaryDoc): number =>
  Object.values(summary.repositories).reduce((sum, entry) => {
    const urgent = entry.counts ? urgentCount(entry.counts) : 0;
    return sum + (Number.isSafeInteger(urgent) && urgent > 0 ? urgent : 0);
  }, 0);

/**
 * The count beside Security in the sidebar: the critical and high findings that wait on a person
 * (the list's Needs you), in every repository. One handed to Autopilot is not counted: it is in
 * hand. Null when there are none, and without a bucket: no badge. It is read from the summary,
 * which every change of the findings writes.
 *
 * A count goes stale by itself when an accepted risk runs out: the finding is open again from
 * that day. Such a repository is counted again here, a few at a time; so is one whose counts were
 * written before they said which findings are with Autopilot (until then it counts every open one).
 */
export async function securityCount(deps: Deps): Promise<number | null> {
  const port = deps.ui.security;
  if (!port.objects) return null;
  const now = deps.now();
  const kept = port.memory.count;
  if (kept && now - kept.at >= 0 && now - kept.at < COUNT_MAX_AGE_MS) return kept.value;

  let summary = await readSummary(deps);
  const stale = Object.entries(summary.repositories)
    .filter(([, entry]) => entry.counts && ((entry.counts.staleFrom && Date.parse(entry.counts.staleFrom) <= now) || entry.counts.sent === undefined))
    .slice(0, RECOUNT_AT_ONCE);
  if (stale.length > 0) {
    for (const [id, entry] of stale) {
      await recount(deps, Number(id)).catch((error) =>
        deps.recent.note("security", `${entry.repo} could not be counted again: ${safeReason(error)}`),
      );
    }
    summary = await readSummary(deps);
  }
  const count = urgentIn(summary);
  const value = count === 0 ? null : count;
  port.memory.count = { at: now, value };
  return value;
}
