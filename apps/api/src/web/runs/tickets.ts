import {
  RUN_ID,
  startedByFor,
  withoutLeadingTags,
  type RunState,
  type RunSummary,
  type TicketRuns,
} from "@autopilot/core";
import { UNREADABLE, type TaskSummary } from "@autopilot/connectors/aws";
import { TASK_ID } from "@autopilot/connectors/cloudwatch-logs";
import type { BoardNote, LinearIssue } from "@autopilot/connectors/linear";
import { heldWords, readHeld } from "../../held";
import { readWaitsRecordOrUnknown } from "../../waits";
import { UpstreamError } from "../../home";
import { json, type HttpResponse } from "../../http";
import { NOTE_MARKER } from "../../messages";
import type { Deps } from "../../ports";
import type { WebCall } from "../route";
import { foldEvents, readRun } from "./fold";
import { endingOf, runRecords, type RunRecord } from "./notes";

/**
 * GET /api/tickets/:key/runs: the run a ticket has under way, and the ones before it.
 *
 * The ticket's notes are the record: one per start and one per end (see notes.ts). ECS says
 * whether a run that has not ended is starting, working or over, and adds a run whose task
 * has started before its note reached the ticket. When ECS cannot say, the run's state is
 * unknown: it is not called working. The run under way is read further, from its events:
 * where it stands, what it is doing, how many files it has changed. With no run under way, a
 * ticket Autopilot holds for the tickets that block it says so, from the record the ticket's
 * page and Home read (held.ts): no run comes until those are merged.
 */

const TICKET_KEY = /^[A-Za-z][A-Za-z0-9]{0,9}-[0-9]{1,7}$/;

/** The states ECS goes through before a task's container runs. */
export const STARTING = new Set(["PROVISIONING", "PENDING", "ACTIVATING"]);
/**
 * The states of a task whose container has exited: it has stopped, or is about to be gone.
 * A task that is DEACTIVATING or STOPPING still runs its worker, which gets to report.
 */
export const STOPPED = new Set(["DEPROVISIONING", "STOPPED", "DELETED"]);

/** RunTask is eventually consistent: for a short while ECS may not list a task it has just started. */
const JUST_STARTED_MS = 2 * 60_000;

/** A run that is not known to be over: it is shown as the one under way. */
const underWay = (state: RunState) => state === "starting" || state === "running" || state === "unknown";

interface Ticket {
  key: string;
  title: string;
  url: string;
}

export async function ticketRuns(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const key = (call.params.key ?? "").toUpperCase();
  if (!TICKET_KEY.test(key)) return json(404, { error: "no such ticket" });

  let issue: LinearIssue | null;
  let notes: BoardNote[];
  try {
    const linear = await deps.linear();
    issue = await linear.getIssue(key);
    if (!issue) return json(404, { error: "no such ticket" });
    notes = await linear.notes(issue.id, NOTE_MARKER);
  } catch (error) {
    throw new UpstreamError("Linear", error);
  }
  // Null when ECS could not be asked: a run that has not ended is then shown with its state unknown.
  // readHeld never fails: without the record, nothing reads as held.
  const [tasks, held, record] = await Promise.all([deps.launcher.recentTasks().catch(() => null), readHeld(deps), readWaitsRecordOrUnknown(deps)]);
  const now = deps.now();
  const ticket: Ticket = { key: issue.identifier || key, title: withoutLeadingTags(issue.title), url: issue.url };

  const records = runRecords(notes);
  const runs = records.map((record) => fromRecord(record, ticket, tasks, now)).reverse();
  // A task that has started before its note reached the ticket.
  const unnoted = (tasks ?? []).filter(
    (task) =>
      task.startedBy === startedByFor(key) &&
      task.runId !== undefined &&
      RUN_ID.test(task.runId) &&
      !STOPPED.has(task.lastStatus) &&
      !records.some((record) => record.runId === task.runId),
  );
  for (const task of unnoted) runs.unshift(fromTask(task, ticket, now));

  const newest = runs[0];
  let current = newest && underWay(newest.state) ? newest : null;
  if (current) {
    const record = records.find((r) => r.runId === current!.runId);
    const taskId = record?.taskId ?? tasks?.find((task) => task.runId === current!.runId)?.taskId ?? null;
    await withEvents(current, taskId, deps);
    // Its events may say it has ended before the ticket does.
    if (!underWay(current.state)) current = null;
  }
  // A run that goes is never shown as held, as on the ticket's page.
  const heldWord = current ? undefined : heldWords(held, record.tickets, record.batches).get(ticket.key);
  const body: TicketRuns = {
    ticket,
    current,
    earlier: current ? runs.slice(1) : runs,
    ...(heldWord ? { held: heldWord } : {}),
    // A reviewer reads the run as its person does, and steers nothing (docs/how-it-works.md, "Reviewers").
    ...(call.reviewer ? { viewer: "reviewer" as const } : {}),
    generatedAt: new Date(now).toISOString(),
  };
  return json(200, body);
}

function taskOf(record: RunRecord, tasks: TaskSummary[] | null): TaskSummary | null {
  if (!tasks) return null;
  return (
    tasks.find((task) => record.taskId !== null && task.taskId === record.taskId) ??
    tasks.find((task) => task.runId === record.runId) ??
    null
  );
}

/** A run as its notes have it, with what ECS says of its task. `tasks` is null when ECS could not be asked. */
function fromRecord(record: RunRecord, ticket: Ticket, tasks: TaskSummary[] | null, now: number): RunSummary {
  const task = taskOf(record, tasks);
  const age = now - Date.parse(record.firstAt);
  const unfinished: RunState = record.stoppedBy !== null ? "cancelled" : "failed";
  const ending = endingOf(record);
  let state: RunState;
  let endedAt = record.endedAt;
  if (ending) state = ending;
  else if (task !== null && STOPPED.has(task.lastStatus)) {
    // Its task is over and the ticket has no word of how it ended: the worker did not get to say.
    state = unfinished;
    endedAt = task.stoppedAt ?? null;
  } else if (task !== null && task.lastStatus !== UNREADABLE) {
    state = STARTING.has(task.lastStatus) ? "starting" : "running";
  } else if (tasks !== null && task === null && !tasks.some((one) => one.lastStatus === UNREADABLE)) {
    // ECS answered without it. It may not list a task it started a moment ago. After that the
    // task is not running: every running task is listed, and ECS forgets a stopped one about
    // an hour after it stopped. Runs have no time limit, so this, not the run's age, says the
    // worker went without a word.
    state = age < JUST_STARTED_MS ? "starting" : unfinished;
  }
  // ECS could not be asked, or could not describe the task.
  else state = "unknown";
  return {
    runId: record.runId,
    kind: "run",
    ticketKey: ticket.key,
    ticketTitle: ticket.title,
    ticketUrl: ticket.url,
    repo: record.repo,
    state,
    phase: 0,
    doing: "",
    command: null,
    filesChanged: 0,
    startedAt: record.startedAt ?? record.firstAt,
    endedAt,
    pullUrl: record.pullUrl,
    branch: record.branch,
    planning: record.planning,
    stoppedBy: record.stoppedBy,
    pullOver: record.pullOver,
    claude: record.claude,
    usage: record.usage,
    signInWithinReach: record.signInWithinReach,
  };
}

function fromTask(task: TaskSummary, ticket: Ticket, now: number): RunSummary {
  return {
    runId: task.runId!,
    kind: "run",
    ticketKey: ticket.key,
    ticketTitle: ticket.title,
    ticketUrl: ticket.url,
    repo: null,
    state: STARTING.has(task.lastStatus) ? "starting" : "running",
    phase: 0,
    doing: "",
    command: null,
    filesChanged: 0,
    startedAt: task.createdAt ?? new Date(now).toISOString(),
    endedAt: null,
    pullUrl: null,
    branch: null,
    planning: false,
    stoppedBy: null,
    claude: null,
  };
}

/**
 * Fills in a run's row from its events, in place: its phase, what it is doing, its last
 * command, the files it has changed, and its ending when it has printed one. A stream that
 * cannot be read leaves the row as it was.
 */
export async function withEvents(run: RunSummary, taskId: string | null, deps: Deps): Promise<void> {
  const logs = deps.ui.runs.logs;
  if (!logs || taskId === null || !TASK_ID.test(taskId)) return;
  let folded;
  try {
    folded = foldEvents(await readRun(logs, taskId, run.runId));
  } catch {
    return;
  }
  run.phase = folded.phase;
  run.doing = folded.doing;
  run.command = folded.command;
  run.filesChanged = folded.filesChanged;
  // While it goes, what its sessions used so far, as each said on ending.
  run.usage ??= folded.usage;
  run.repo ??= folded.repo;
  const end = folded.end;
  if (end?.status) {
    run.state = end.status;
    run.endedAt = end.ts;
    run.pullUrl ??= end.pr ?? null;
  }
}
