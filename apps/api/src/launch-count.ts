import { RUN_ID, isRecord } from "@autopilot/core";
import { safeReason } from "./errors";
import type { Deps } from "./ports";

/**
 * How many times a ticket had been started over (startOversIn in messages.ts) when a run's launch
 * read it, kept with the run before its task is asked for: what its token carries. A later pass of
 * the same launch (Lambda delivers a job at least once, and tries a failed one again) may read the
 * ticket after a start over; it goes by the first pass's count, so that the same run is never taken
 * for one of the ticket's new beginning. A launch that finds another run's task in its way reads that
 * run's count here too (launch.ts).
 *
 * One small object a run, written once (If-None-Match), on the bucket's or the volume's conditional
 * writes, as the lease on the ticket's posts is. Without them, or when they fail, a pass goes by its
 * own reading, as every pass did before.
 */
export const launchCountKey = (runId: string) => `config/launches/${runId}.json`;

const WHERE = "launch";

function readCount(value: unknown, run: { runId: string; issueId: string }): number | null {
  if (!isRecord(value) || value.v !== 1 || value.runId !== run.runId || value.issueId !== run.issueId) return null;
  const count = value.startOvers;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
}

/** The count run `runId`'s launch kept as it read its ticket. Null when none is kept, or it cannot be read. */
export async function launchCountOf(deps: Deps, run: { runId: string; issueId: string }): Promise<number | null> {
  const writes = deps.ui.development.writes;
  if (!writes || !RUN_ID.test(run.runId)) return null;
  try {
    const there = await writes.getJsonTagged(launchCountKey(run.runId));
    return there === null ? null : readCount(there.value, run);
  } catch (error) {
    deps.recent.note(WHERE, `what run ${run.runId}'s launch read of its ticket could not be read: ${safeReason(error)}`);
    return null;
  }
}

/**
 * Keeps `read`, this pass's count, unless a pass of the same run kept one first: then that one, which
 * this pass goes by. Never fails the launch: a count that cannot be kept is this pass's own.
 */
export async function keepLaunchCount(deps: Deps, run: { runId: string; issueId: string }, read: number): Promise<number> {
  const writes = deps.ui.development.writes;
  if (!writes || !RUN_ID.test(run.runId)) return read;
  try {
    const record = { v: 1, runId: run.runId, issueId: run.issueId, startOvers: read, at: new Date(deps.now()).toISOString() };
    if ((await writes.putJsonIf(launchCountKey(run.runId), record, { ifNoneMatch: "*" })) !== null) return read;
    const first = await launchCountOf(deps, run);
    if (first !== null) return first;
    deps.recent.note(WHERE, `run ${run.runId}'s launch found a count kept before and could not read it: it goes by its own`);
  } catch (error) {
    deps.recent.note(WHERE, `what run ${run.runId}'s launch read of its ticket could not be kept: ${safeReason(error)}`);
  }
  return read;
}
