import { RUN_ID, isRecord, parseRunEventLine, type PendingAsk, type RunEvent, type RunEventsPage } from "@autopilot/core";
import { TASK_ID } from "@autopilot/connectors/cloudwatch-logs";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import type { WebCall } from "../route";
import { readShownPending } from "./sessions";

/**
 * GET /api/runs/:id/events?after=<cursor>: a run's events, from the start or from where the
 * last page stopped. A run here is any worker task: a ticket's run, or a task that belongs to
 * no ticket, such as a ticket draft, which New task follows by its id.
 *
 * The worker prints them to its task's stream in the log group (see events.ts in core).
 * The task is found once, on the first page (see findRunTask). The cursor carries it from then on, with
 * CloudWatch's own place in the stream. A cursor is the client's to keep, never trusted: it
 * names a task id and nothing else, and only lines that are this run's events are given.
 *
 * Nothing more will come once the `end` event has been given, or once the task has stopped
 * and its stream has had a minute to bring its last lines without bringing an end.
 *
 * A page of a run that is not done also says what the run's session waits on, if anything
 * (`pending`, see sessions.ts): the card the page shows with its controls. A page that is done
 * says null, unless the run left its ask for later (`parkedAt`): that ask is still answered on
 * the page. Without a bucket for sessions, a page says nothing of it.
 */

/** The log group keeps 30 days. */
const LOG_KEPT_MS = 30 * 24 * 60 * 60_000;
/** ECS may still be passing on a stopped task's last lines for a short while. */
const SETTLE_MS = 60_000;
/** How often a page that brought nothing asks ECS whether the task is over. */
const CHECK_EVERY_MS = 15_000;
/**
 * RunTask is eventually consistent: for a short while after it, ECS may not describe the
 * task it started. Not finding a task this young does not make it over.
 */
const STARTUP_MS = 2 * 60_000;

interface Cursor {
  task: string;
  /** CloudWatch's place in the stream. */
  token?: string;
  /** When ECS was last asked whether the task is over, in ms. */
  checked?: number;
  /** When the task was started, in ms, when that is known: from ECS's list, or a draft's record. */
  since?: number;
}

export function writeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function readCursor(text: string): Cursor | null {
  if (text.length > 2_000 || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.task !== "string" || !TASK_ID.test(value.task)) return null;
  const { token, checked, since } = value;
  if (token !== undefined && (typeof token !== "string" || token.length > 1_000)) return null;
  if (checked !== undefined && (typeof checked !== "number" || !Number.isFinite(checked))) return null;
  if (since !== undefined && (typeof since !== "number" || !Number.isFinite(since))) return null;
  return {
    task: value.task,
    ...(token ? { token } : {}),
    ...(checked === undefined ? {} : { checked }),
    ...(since === undefined ? {} : { since }),
  };
}

/** A run's task, and when it was started if that is known. */
interface FoundTask {
  taskId: string;
  since?: number;
}

/** A time in ms from an ISO 8601 string or a number of ms. Undefined when there is none. */
function msOf(value: unknown): number | undefined {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * The task a run went to. A ticket's run and a task that belongs to no ticket (a draft, a
 * review, a tool test) are found the same way: each passes its run id to its worker, and
 * prints it in every event. ECS's list first (running, and stopped within the hour), then
 * the log group, then the record a draft keeps in the bucket: a draft's page asks for its
 * events at once, before ECS may list its task and before the task has printed anything.
 */
export async function findRunTask(runId: string, deps: Deps): Promise<FoundTask | null> {
  const listed = await deps.launcher.recentTasks().then(
    (tasks) => tasks.find((task) => task.runId === runId && TASK_ID.test(task.taskId)) ?? null,
    () => null,
  );
  if (listed) return { taskId: listed.taskId, since: msOf(listed.createdAt) };
  const logs = deps.ui.runs.logs;
  const found = logs ? await logs.findTask(runId, deps.now() - LOG_KEPT_MS) : null;
  // A stream the search found has printed: when its task started does not matter any more.
  return found ? { taskId: found } : await draftTask(runId, deps);
}

/** Where New task keeps a ticket draft, with the ARN of the task that writes it. */
const draftKey = (runId: string) => `drafts/${runId}.json`;

/** The task of a draft, as its record in the bucket names it, with when the draft began. Null when there is none. */
async function draftTask(runId: string, deps: Deps): Promise<FoundTask | null> {
  const objects = deps.ui.objects;
  if (!objects) return null;
  let record: unknown;
  try {
    record = await objects.getJson(draftKey(runId));
  } catch {
    return null;
  }
  if (!isRecord(record) || record.id !== runId || typeof record.taskArn !== "string") return null;
  const taskId = record.taskArn.split("/").pop() ?? "";
  return TASK_ID.test(taskId) ? { taskId, since: msOf(record.startedAt) } : null;
}

/**
 * Whether a task is over and has had time to bring its last lines. Unknown counts as not.
 * `since` is when the task was started, when that is known.
 */
async function taskIsOver(taskId: string, deps: Deps, since?: number): Promise<boolean> {
  let task;
  try {
    task = await deps.ui.runs.tasks.describe(taskId);
  } catch {
    return false;
  }
  // ECS forgets a task about an hour after it stopped. But for a short while after RunTask it
  // may not describe the task yet either: a task that young is not over for want of a word.
  if (!task) return !(since !== undefined && deps.now() - since < STARTUP_MS);
  if (task.lastStatus !== "STOPPED" && task.lastStatus !== "DELETED") return false;
  const stopped = task.stoppedAt ? Date.parse(task.stoppedAt) : Number.NaN;
  return Number.isNaN(stopped) || deps.now() - stopped >= SETTLE_MS;
}

export async function runEvents(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const runId = call.params.id ?? "";
  if (!RUN_ID.test(runId)) return json(404, { error: "no such run" });
  const after = call.query.get("after") ?? "";
  const cursor = after === "" ? null : readCursor(after);
  if (after !== "" && cursor === null) return json(400, { error: "not a cursor this server gave" });

  // Read beside the log: a session's ask that cannot be read is none, and fails nothing.
  const sessions = deps.ui.runs.sessions ?? null;
  const asking: Promise<PendingAsk | null> | null = sessions ? readShownPending(sessions, runId).catch(() => null) : null;
  const answer = async (page: RunEventsPage): Promise<HttpResponse> => {
    if (!asking) return json(200, page);
    const pending = await asking;
    return json(200, { ...page, pending: page.done && pending?.parkedAt === undefined ? null : pending });
  };

  const logs = deps.ui.runs.logs;
  if (!logs) return await answer({ runId, events: [], next: null, done: true, missing: "not_set_up" });
  try {
    const found = cursor ? { taskId: cursor.task, since: cursor.since } : await findRunTask(runId, deps);
    if (!found) return await answer({ runId, events: [], next: null, done: true, missing: "no_log" });
    const { taskId, since } = found;
    const known = since === undefined ? {} : { since };

    const read = await logs.read(taskId, cursor?.token);
    if (read === null) {
      // No stream: the task has not printed yet, or it is long gone.
      return (await taskIsOver(taskId, deps, since))
        ? await answer({ runId, events: [], next: null, done: true, missing: "no_log" })
        : await answer({ runId, events: [], next: writeCursor({ task: taskId, ...known }), done: false, missing: "starting" });
    }

    const events: RunEvent[] = [];
    for (const line of read.lines) {
      const event = parseRunEventLine(line.message);
      if (!event || event.runId !== runId) continue;
      events.push(event);
      if (event.kind === "end") return await answer({ runId, events, next: null, done: true });
    }

    let checked = cursor?.checked;
    if (read.lines.length === 0 && (checked === undefined || deps.now() - checked >= CHECK_EVERY_MS)) {
      checked = deps.now();
      // A task that stopped without printing its end (killed, out of memory) ends here.
      if (await taskIsOver(taskId, deps, since)) return await answer({ runId, events, next: null, done: true });
    }
    const token = read.next || cursor?.token;
    return await answer({
      runId,
      events,
      next: writeCursor({
        task: taskId,
        ...(token ? { token } : {}),
        ...(checked === undefined ? {} : { checked }),
        ...known,
      }),
      done: false,
    });
  } catch (error) {
    deps.recent.note(`GET /api/runs/${runId}/events`, `CloudWatch Logs could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
}
