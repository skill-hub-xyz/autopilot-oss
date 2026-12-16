import { RUN_ID, type StopRunResult } from "@autopilot/core";
import { TASK_ID } from "@autopilot/connectors/cloudwatch-logs";
import { isAccessDenied, type StopOutcome } from "@autopilot/connectors/worker-tasks";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import type { WebCall } from "../route";
import { keepRunStop } from "../../run-record";
import { stopNote } from "./notes";
import { startedFor } from "./provide";

/**
 * POST /api/runs/:id/stop: stops the run's worker task, then says so on its ticket.
 *
 * The task is found in ECS's list of recent tasks, by the run id the launch passed it. It is
 * stopped only when it carries Autopilot's tag and was started for this run (WorkerTasks
 * checks both). ECS sends the worker SIGTERM: the worker stops Claude Code, ends its live
 * screen as cancelled and reports what it had done, all before ECS kills it 30 seconds later.
 *
 * The ticket's note is written only after ECS took the stop. It does not end the run on the
 * ticket: the worker's own report does (see notes.ts).
 */
export async function stopRun(call: WebCall): Promise<HttpResponse> {
  const { deps, who } = call;
  const runId = call.params.id ?? "";
  if (!RUN_ID.test(runId)) return json(404, { error: "no such run" });
  const route = `POST /api/runs/${runId}/stop`;

  let tasks;
  try {
    tasks = await deps.launcher.recentTasks();
  } catch (error) {
    deps.recent.note(route, `ECS could not list the tasks: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "ECS" });
  }
  const listed = tasks.find((task) => task.runId === runId && TASK_ID.test(task.taskId));
  // ECS forgets a task about an hour after it stopped: a run it does not list is over.
  if (!listed) return answer({ ok: false, alreadyOver: true });

  let outcome: StopOutcome;
  try {
    outcome = await deps.ui.runs.tasks.stopRun(listed.taskId, runId, `Stopped from the Autopilot web app by ${who.login}`);
  } catch (error) {
    if (isAccessDenied(error)) {
      // The role's StopTask was proven in the IAM simulator only. This is the answer for whoever runs the infrastructure.
      deps.recent.note(route, `ECS refused to stop task ${listed.taskId}: ${safeReason(error)}`);
      return json(502, { error: "ECS refused to stop the task" });
    }
    deps.recent.note(route, `ECS could not stop task ${listed.taskId}: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "ECS" });
  }

  switch (outcome.kind) {
    case "refused":
      deps.recent.note(route, `refused: task ${listed.taskId} is ${outcome.why === "other_run" ? "another run's" : "not Autopilot's"}`);
      return json(409, { error: outcome.why === "other_run" ? "the task belongs to another run" : "not an Autopilot task" });
    case "over":
      return answer({ ok: false, alreadyOver: true });
    case "stopping":
      // Asked already, by someone: their note is on the ticket.
      return answer({ ok: true });
    case "stopped":
      break;
  }
  deps.recent.note(route, `${who.login} stopped run ${runId} (task ${listed.taskId})`);
  // Who stopped it, on the run's record, for Insights: the note on the ticket says it too.
  await keepRunStop(deps, runId, who.login);
  const { ticketKey } = startedFor(listed.startedBy);
  if (!ticketKey) return answer({ ok: true });
  return answer({ ok: true, ticketTold: await tellTicket(ticketKey, runId, who.login, deps, route) });
}

const answer = (result: StopRunResult): HttpResponse => json(200, result);

/**
 * Stops every worker task of a ticket that ECS still has going, as Stop does each, and says so
 * on the ticket. Taking a ticket off Autopilot calls this once the label is off: a start that
 * was already under way may have launched its task meanwhile. How many were stopped.
 */
export async function stopTicketRuns(key: string, login: string, deps: Deps, route: string): Promise<number> {
  let stopped = 0;
  for (const task of await deps.launcher.recentTasks()) {
    const runId = task.runId;
    if (startedFor(task.startedBy).ticketKey !== key || task.lastStatus === "STOPPED") continue;
    if (!runId || !RUN_ID.test(runId) || !TASK_ID.test(task.taskId)) continue;
    const outcome = await deps.ui.runs.tasks.stopRun(task.taskId, runId, `Taken off Autopilot from the web app by ${login}`);
    if (outcome.kind !== "stopped") continue;
    deps.recent.note(route, `${login} took ${key} off Autopilot while run ${runId} started: it was stopped (task ${task.taskId})`);
    await keepRunStop(deps, runId, login);
    await tellTicket(key, runId, login, deps, route);
    stopped++;
  }
  return stopped;
}

async function tellTicket(key: string, runId: string, login: string, deps: Deps, route: string): Promise<boolean> {
  try {
    const linear = await deps.linear();
    const issue = await linear.getIssue(key);
    if (!issue) return false;
    await linear.createComment(issue.id, stopNote(runId, login));
    return true;
  } catch (error) {
    deps.recent.note(route, `the run was stopped, but ${key} could not be told: ${safeReason(error)}`);
    return false;
  }
}
