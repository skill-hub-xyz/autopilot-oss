import { RUN_ID } from "@autopilot/core";
import { TASK_ID } from "@autopilot/connectors/cloudwatch-logs";
import type { TaskSummary } from "@autopilot/connectors/aws";
import { safeReason } from "./errors";
import { askGitHub, readBoard, readPullLink, pullKey, type PullAsk } from "./home";
import { pullOverComment, saysEnded } from "./messages";
import type { Deps } from "./ports";
import { claimEnding } from "./restart";
import { appLoginOf } from "./web/development/facts";
import { pullMergeKey, readPullMerge } from "@autopilot/core";
import { runRecords } from "./web/runs/notes";
import { startedFor } from "./web/runs/provide";

/**
 * What a run that is going works on, as this copy of the function last read it from the run's
 * start note: the open pull request it adds to, and its ticket. `pull` is null for a run that
 * adds to none (a first run, a planning run, a part of a plan): it is never stopped here.
 */
export interface PullWatch {
  pull: PullAsk | null;
  issueId: string;
  key: string;
  /** For a run whose start note was not found: when to look again, in ms. */
  lookAgainAt?: number;
}

/**
 * Whether Autopilot kept a press of Merge for this pull request (insights-days.ts, keepMerge): it
 * was merged from Autopilot, in the name of the person who pressed. False when it cannot tell.
 */
async function mergedFromAutopilot(deps: Deps, pull: PullAsk): Promise<boolean> {
  const objects = deps.ui.development.writes;
  const key = pullMergeKey(pull.owner, pull.name, pull.number);
  if (!objects || key === null) return false;
  const kept = readPullMerge((await objects.getJsonTagged(key).catch(() => null))?.value);
  return kept !== null && kept.how !== "github";
}

/** How long a run whose start note was not on the board waits before the board is read again for it. */
const LOOK_AGAIN_MS = 5 * 60_000;

/**
 * Stops every run that is adding to a pull request which was merged or closed on GitHub meanwhile,
 * outside Autopilot. Called by the tick, once a minute. Gives what it did in words, "" for nothing.
 *
 * A run adds to an open pull request after "Request changes", to fix failed checks, or when it
 * picks its session back up; its start note says which pull request (messages.ts, ADDS_LINE).
 * Once that pull request is merged or closed, nothing the run pushes would ever be merged, and
 * its worker is a container burning for nothing. So, for that run only:
 *
 * 1. Its ending goes on the ticket first, a "pull_over" note: merged or closed, and who merged it.
 *    From then on its token opens nothing, so it can get no token to push with, and its own result,
 *    if it still comes, is taken as said already. Nothing starts it again, nobody is asked for
 *    anything, and it counts as no failure.
 * 2. Then its worker task is stopped, as Stop in the web app does (stop.ts).
 *
 * A run with no pull request yet is never touched, nor a part of a plan in another repository: its
 * start note names no pull request it adds to. A merge Autopilot made itself (Merge on the ticket's
 * page, or the merge after a fix of its conflicts) is not from outside: the App's own account merged
 * it, and the run is left to finish as it would.
 *
 * ECS is asked first; Linear only for a run this copy has not looked up yet; GitHub once a minute
 * for each run that adds to a pull request. It never throws.
 */
export async function stopRunsOnEndedPulls(deps: Deps, tasks: readonly TaskSummary[]): Promise<string> {
  const where = "tick";
  const memory = (deps.webMemory.pullWatch ??= new Map<string, PullWatch>());
  const live = tasks.filter(
    (task) =>
      task.lastStatus !== "STOPPED" &&
      task.runId !== undefined &&
      RUN_ID.test(task.runId) &&
      TASK_ID.test(task.taskId) &&
      startedFor(task.startedBy).ticketKey !== null,
  );
  for (const runId of memory.keys()) if (!live.some((task) => task.runId === runId)) memory.delete(runId);
  if (live.length === 0) return "";

  try {
    const now = deps.now();
    const unknown = live.filter((task) => {
      const known = memory.get(task.runId!);
      return known === undefined || (known.lookAgainAt !== undefined && known.lookAgainAt <= now);
    });
    if (unknown.length > 0) {
      const issues = await readBoard(deps);
      for (const task of unknown) {
        const runId = task.runId!;
        const key = startedFor(task.startedBy).ticketKey!;
        const issue = issues.find((one) => one.identifier.toUpperCase() === key);
        const record = issue ? runRecords(issue.notes).find((one) => one.runId === runId) : undefined;
        if (!issue || !record || record.startedAt === null) {
          memory.set(runId, { pull: null, issueId: issue?.id ?? "", key, lookAgainAt: now + LOOK_AGAIN_MS });
          continue;
        }
        memory.set(runId, { pull: readPullLink(record.addsTo?.url) ?? null, issueId: issue.id, key });
      }
    }

    const watched = live.flatMap((task) => {
      const known = memory.get(task.runId!);
      return known?.pull ? [{ task, known: known as PullWatch & { pull: PullAsk } }] : [];
    });
    if (watched.length === 0) return "";
    const pulls = await askGitHub(
      watched.map(({ known }) => known.pull),
      deps,
    );
    const app = await appLoginOf(deps);
    const own = app ? `${app}[bot]`.toLowerCase() : null;
    const stopped: string[] = [];
    for (const { task, known } of watched) {
      const pull = pulls.get(pullKey(known.pull));
      if (!pull || pull.state === "open") continue;
      // Autopilot merged it itself: not from outside. In the App's name, or in the name of the
      // person who pressed Merge, as it kept (insights-days.ts).
      if (pull.state === "merged" && own !== null && pull.mergedBy?.toLowerCase() === own) continue;
      if (pull.state === "merged" && (await mergedFromAutopilot(deps, known.pull))) continue;
      const runId = task.runId!;
      try {
        const linear = await deps.linear();
        const said = await linear.commentBodies(known.issueId);
        if (!said.some((body) => saysEnded(body, runId))) {
          if (!(await claimEnding(deps, runId))) continue;
          await linear.createComment(
            known.issueId,
            pullOverComment(runId, { url: known.pull.url, state: pull.state, by: pull.mergedBy }),
          );
        }
        const outcome = await deps.ui.runs.tasks.stopRun(
          task.taskId,
          runId,
          `Its pull request was ${pull.state} on GitHub: stopped by Autopilot`,
        );
        deps.recent.note(where, `run ${runId} on ${known.key}: its pull request was ${pull.state} on GitHub, so it was stopped (${outcome.kind})`);
        memory.delete(runId);
        stopped.push(known.key);
      } catch (error) {
        // Asked again the next minute: the ending is written once, and a task stopped twice is stopped.
        deps.recent.note(where, `run ${runId} on ${known.key}: its pull request was ${pull.state}, but it could not be stopped: ${safeReason(error)}`);
      }
    }
    return stopped.length === 0 ? "" : `${stopped.join(", ")} stopped: pull request over`;
  } catch (error) {
    deps.recent.note(where, `runs on merged or closed pull requests could not be looked at: ${safeReason(error)}`);
    return "";
  }
}
