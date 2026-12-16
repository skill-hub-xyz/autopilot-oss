import {
  RUN_ID,
  TASK_KINDS,
  mapTitleToRepo,
  withoutLeadingTags,
  type RunSummary,
  type TaskKind,
} from "@autopilot/core";
import type { TaskSummary } from "@autopilot/connectors/aws";
import { TASK_ID } from "@autopilot/connectors/cloudwatch-logs";
import type { Deps } from "../../ports";
import { STARTING, STOPPED, withEvents } from "./tickets";

/**
 * What the live run area gives the rest of the app. Home's in-flight card,
 * Development's in-progress row and Runners' agent rows read runs from here.
 */

/**
 * The runs going on now, newest first: every worker task ECS has that is not over, with its
 * ticket as Linear has it and its progress as its events tell it. Throws when ECS cannot be
 * asked. A ticket or a stream that cannot be read leaves its part unknown.
 */
export async function activeRuns(deps: Deps): Promise<RunSummary[]> {
  const tasks = await deps.launcher.recentTasks();
  const live = tasks
    .filter(
      (task) =>
        task.runId !== undefined && RUN_ID.test(task.runId) && TASK_ID.test(task.taskId) && !STOPPED.has(task.lastStatus),
    )
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  return await Promise.all(live.map((task) => activeRun(task, deps)));
}

/** Who a task belongs to, from what ECS recorded as having started it. */
export function startedFor(startedBy: string | undefined): { kind: TaskKind; ticketKey: string | null } {
  const name = startedBy?.startsWith("autopilot/") ? startedBy.slice("autopilot/".length) : "";
  const kind = name.startsWith("task-") ? name.slice("task-".length) : null;
  if (kind !== null) {
    return { kind: (TASK_KINDS as readonly string[]).includes(kind) ? (kind as TaskKind) : "run", ticketKey: null };
  }
  return { kind: "run", ticketKey: /^[a-z0-9]+-[0-9]+$/.test(name) ? name.toUpperCase() : null };
}

async function activeRun(task: TaskSummary, deps: Deps): Promise<RunSummary> {
  const { kind, ticketKey } = startedFor(task.startedBy);
  const run: RunSummary = {
    runId: task.runId!,
    kind,
    ticketKey,
    ticketTitle: null,
    ticketUrl: null,
    repo: null,
    state: STARTING.has(task.lastStatus) ? "starting" : "running",
    phase: 0,
    doing: "",
    command: null,
    filesChanged: 0,
    startedAt: task.createdAt ?? new Date(deps.now()).toISOString(),
    endedAt: null,
    pullUrl: null,
  };
  if (ticketKey) {
    try {
      const issue = await (await deps.linear()).getIssue(ticketKey);
      if (issue) {
        run.ticketTitle = withoutLeadingTags(issue.title);
        run.ticketUrl = issue.url;
        run.repo = mapTitleToRepo(issue.title)?.target.key ?? null;
      }
    } catch {
      // The ticket's title stays unknown.
    }
  }
  await withEvents(run, task.taskId, deps);
  return run;
}
