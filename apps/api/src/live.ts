import { UNREADABLE, type TaskSummary } from "@autopilot/connectors/aws";

/**
 * Which runs are under way, as ECS sees them. Runs have no time limit (docs/sessions.md), so how
 * long ago a run started says nothing about whether it still goes. What does is its worker task:
 * a run with no ending on its ticket is under way while ECS has its task starting or running.
 */

/** The states of a task whose container has exited: it has stopped, or is about to be gone. */
const OVER = new Set(["DEPROVISIONING", "STOPPED", "DELETED"]);

/**
 * ECS may not list a task it started a moment ago, and a run's start note may reach the ticket
 * before or after its task is listed. For this long after its start, a run counts as under way
 * whatever ECS says.
 */
export const LIVE_GRACE_MS = 5 * 60_000;

/**
 * The ids of the runs whose worker task is starting or running. Null when nobody can tell: ECS
 * could not be asked, or it listed a task that could not be read, which may be any run's.
 */
export function liveRuns(tasks: readonly TaskSummary[] | null): ReadonlySet<string> | null {
  if (tasks === null) return null;
  const live = new Set<string>();
  for (const task of tasks) {
    if (task.lastStatus === UNREADABLE) return null;
    if (task.runId && !OVER.has(task.lastStatus)) live.add(task.runId);
  }
  return live;
}

/**
 * Whether a run with no ending on its ticket is over all the same: its worker went without a
 * word. Only when ECS was asked, has no task of the run's that is starting or running, and the
 * run started longer ago than the grace. When nobody can tell, it is not over.
 */
export function goneWithoutWord(
  runId: string | undefined,
  startedAtMs: number,
  nowMs: number,
  live: ReadonlySet<string> | null,
): boolean {
  if (live === null) return false;
  if (runId !== undefined && live.has(runId)) return false;
  return !(nowMs - startedAtMs < LIVE_GRACE_MS);
}
