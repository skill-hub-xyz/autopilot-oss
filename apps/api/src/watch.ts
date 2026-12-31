import { isRecord } from "@autopilot/core";
import type { TaskState, TaskSummary } from "@autopilot/connectors/aws";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { safeReason } from "./errors";
import { closeStoppedRun } from "./usage-rollup";
import { keepRunLost } from "./run-record";
import { isFunctionUrl } from "./http";
import * as say from "./messages";
import type { Deps, WatchJob } from "./ports";
import {
  PROMISE_GRACE_MS,
  PROMISE_KEPT_MS,
  againOf,
  brokenPromiseComment,
  causeOf,
  claimEnding,
  claimPromise,
  openPromises,
  restartRunId,
  startAgain,
  ticketIsOver,
  type OpenPromise,
  type StartAgain,
} from "./restart";
import { moveStamp } from "./stamp";
import { alertStop, contactHere } from "./web/alerts/moments";
import { runRecords } from "./web/runs/notes";

/**
 * A worker reports its own result. It cannot when it never ran, or when it died at once:
 * the image is missing, a secret is empty, the container cannot reach this function. ECS
 * knows, and there are no logs to look in. So the function watches each new task for its
 * first six minutes, and writes on the ticket if the task stops without a result.
 *
 * Six minutes is as far as this goes. The function has 60 seconds, so the watching is
 * passed from one invocation to the next, and Lambda cuts off a function that keeps
 * invoking itself after about 16 rounds (and emails the account). Nine passes, with the two
 * invocations before them, stay well below that. A task that stops later shows in the
 * self-check, which lists the worker tasks ECS still remembers, and in Home, which looks at the
 * tasks of the runs going on each time it is built (settleStopped).
 */
const LOOK_EVERY_MS = 5_000;
/** Leaves the last 20 of the function's 60 seconds for reading and writing the ticket. */
const PASS_MS = 40_000;
export const WATCH_PASSES = 9;

export function parseWatchJob(event: unknown): WatchJob | null {
  if (!isRecord(event) || event.kind !== "watch") return null;
  const { runId, issueId, taskArn, pass, baseUrl } = event;
  if (typeof runId !== "string" || !/^[0-9a-f]{12}$/.test(runId)) return null;
  if (typeof issueId !== "string" || !issueId) return null;
  if (typeof taskArn !== "string" || !taskArn.startsWith("arn:aws:ecs:")) return null;
  if (typeof pass !== "number" || !Number.isInteger(pass) || pass < 1 || pass > WATCH_PASSES) {
    return null;
  }
  // Left out by a job from before 2026-12-09: such a run is not started again.
  const back = typeof baseUrl === "string" && isFunctionUrl(baseUrl) ? { baseUrl } : {};
  return { kind: "watch", runId, issueId, taskArn, pass, ...back };
}

/**
 * One pass. Returns what is worth remembering for the self-check, or null when the task is
 * simply still there and the next pass has been handed the job.
 */
export async function runWatchJob(event: unknown, deps: Deps): Promise<string | null> {
  const job = parseWatchJob(event);
  if (!job) return "ignored: malformed job";

  const until = deps.now() + PASS_MS;
  let state: TaskState | null = null;
  let trouble = "";
  for (;;) {
    try {
      state = await deps.launcher.describe(job.taskArn);
      trouble = "";
    } catch (error) {
      trouble = safeReason(error);
    }
    if (state?.lastStatus === "STOPPED") break;
    if (deps.now() + LOOK_EVERY_MS > until) break;
    await deps.sleep(LOOK_EVERY_MS);
  }

  const lastPass = job.pass >= WATCH_PASSES;
  // On the last pass a task that is on its way down counts as stopped: nobody looks again.
  if (state && (state.lastStatus === "STOPPED" || (lastPass && state.stopCode))) {
    try {
      return await sayItStopped(job, state, deps, { baseUrl: job.baseUrl ?? deps.publicBaseUrl, claim: true });
    } catch (error) {
      trouble = safeReason(error);
    }
  }

  const where = `task is ${state?.lastStatus ?? "unknown to ECS"}`;
  if (lastPass) {
    return `run ${job.runId}: stopped watching, ${where}${trouble ? ` (${trouble})` : ""}`;
  }
  await deps.enqueue({ ...job, pass: job.pass + 1 });
  return trouble ? `run ${job.runId}: ${where} (${trouble}), still watching` : null;
}

/**
 * Writes on the ticket that a run's task stopped and left no result, unless the ticket has
 * the run's last word already. The worker posts its result before it exits, so by now the
 * result is there or never will be.
 *
 * With `baseUrl`, a run that AWS stopped, or whose worker died, starts again by itself, once
 * (restart.ts): the address is where the new run calls back. With `claim`, the ending is
 * claimed first, so that two who find the task stopped at once do not both write it.
 */
export async function sayItStopped(
  job: { runId: string; issueId: string },
  state: TaskState,
  deps: Deps,
  options: { baseUrl?: string; claim?: boolean } = {},
): Promise<string> {
  const ended = await endStopped(job, state, deps, options);
  // The ticket says the run stopped, and it may have started again: the screens read again.
  if (ended.wrote) await moveStamp(deps);
  return ended.line;
}

/** sayItStopped, and whether it wrote on the ticket. */
async function endStopped(
  job: { runId: string; issueId: string; key?: string },
  state: TaskState,
  deps: Deps,
  options: { baseUrl?: string; claim?: boolean },
): Promise<{ wrote: boolean; line: string }> {
  // A run that never handed in is no longer maybe going (usage-rollup.ts). Never throws.
  await closeStoppedRun(deps, job.runId);
  const linear = await deps.linear();
  const said = await linear.commentBodies(job.issueId);
  if (said.some((body) => say.saysEnded(body, job.runId))) {
    return { wrote: false, line: `run ${job.runId}: the task stopped and the ticket has its result` };
  }
  if (options.claim && !(await claimEnding(deps, job.runId))) {
    return { wrote: false, line: `run ${job.runId}: the task stopped, and its ending is being written elsewhere` };
  }
  const cause = causeOf(state);
  // A run from before the ticket's newest start over is over for it: its ending is the timeline's,
  // it does not start again, and nobody waits on it.
  const startedOver = say.startedOverSince(said, [job.runId]);
  // The note is on the ticket: a stop that waits on a person is alerted, once (moments.ts).
  const alert = async (comment: string): Promise<void> => {
    if (startedOver) return;
    await alertStop(
      deps,
      {
        ticketKey: job.key ?? (async () => (await linear.getIssue(job.issueId))?.identifier ?? null),
        comment,
        byPerson: cause === "person",
      },
      contactHere(deps, options.baseUrl),
    );
  };
  if (cause === "never_ran") {
    const comment = say.workerDidNotStartComment(job.runId, state);
    await linear.createComment(job.issueId, comment);
    await keepRunLost(deps, job.runId, "worker_not_started");
    await alert(comment);
    return { wrote: true, line: `run ${job.runId}: the task did not start, said so on the ticket` };
  }
  let again: say.Again = startedOver ? "no" : againOf(cause, job.runId, said, job.issueId, options.baseUrl !== undefined);
  // Nothing starts by itself on a ticket that is over in Linear, and the note does not say so.
  if (again === "again" && (await ticketIsOver(deps, job.issueId))) again = "no";
  const comment = say.workerWentQuietComment(job.runId, state, again, cause === "install" ? "install" : cause === "aws");
  await linear.createComment(job.issueId, comment);
  await keepRunLost(deps, job.runId, "worker_quiet");
  await alert(comment);
  const told = `run ${job.runId}: the task stopped without a result (${cause}), said so on the ticket`;
  if (again !== "again" || options.baseUrl === undefined) return { wrote: true, line: told };
  try {
    const started = await startAgain(deps, { ...job, baseUrl: options.baseUrl });
    if (started === "started") return { wrote: true, line: `${told}, and started it again` };
    // The note promised it: the ticket is told it will not come, and the person alerted.
    await breakPromise(deps, job, started, contactHere(deps, options.baseUrl));
    return { wrote: true, line: `${told}; not started again: ${started === "over" ? "the ticket is over in Linear" : "the ticket does not carry the label"}` };
  } catch (error) {
    // The note promised it: whoever settles stopped runs hands it over again (keepPromise).
    return { wrote: true, line: `${told}; not handed over yet, tried again each minute: ${safeReason(error)}` };
  }
}

/**
 * Tells the ticket a restart its note promised will not come, once however many find it, and
 * alerts it as a start not made (moments.ts). False when another is writing it, or the claim
 * could not be made: the promise stays open, and the next minute tries again.
 */
async function breakPromise(
  deps: Deps,
  stopped: { runId: string; issueId: string; key?: string },
  why: Exclude<StartAgain, "started"> | "not_handed_over",
  contact: string | null,
): Promise<boolean> {
  const restart = restartRunId(stopped.runId, stopped.issueId);
  // The restart's start job may hold it: then it is that job's to say, and this is left.
  if (!(await claimPromise(deps, restart))) return false;
  const linear = await deps.linear();
  // Read with the claim held: a start job that held it before has said what it did by now.
  if ((await linear.commentBodies(stopped.issueId)).some((body) => say.mentionsRun(body, restart))) return false;
  const comment = brokenPromiseComment(stopped.runId, stopped.issueId, why);
  await linear.createComment(stopped.issueId, comment);
  const ticketKey = stopped.key ?? (async () => (await linear.getIssue(stopped.issueId))?.identifier ?? null);
  await alertStop(deps, { ticketKey, comment }, contact);
  return true;
}

/**
 * A restart a stopped run's note promised and the start job has not taken (openPromises): left
 * alone for PROMISE_GRACE_MS after the note, while the first start job may be at work; then handed
 * over again, or, after PROMISE_KEPT_MS or once the ticket will not start again, the ticket is
 * told it will not come. Handing over twice starts one run: the start job's delivery is named
 * after the stopped run, and it stops when it finds its run's note on the ticket.
 */
async function keepPromise(
  deps: Deps,
  stopped: { runId: string; issueId: string; key: string },
  promise: OpenPromise,
  baseUrl: string | undefined,
): Promise<{ wrote: boolean; line: string } | null> {
  const contact = contactHere(deps, baseUrl);
  const line = `run ${stopped.runId}: its restart was promised on the ticket`;
  const since = Date.parse(promise.at);
  // The first hand-over's start job may still be at work: nothing is done yet.
  if (Number.isFinite(since) && deps.now() - since < PROMISE_GRACE_MS) return null;
  if (!Number.isFinite(since) || deps.now() - since >= PROMISE_KEPT_MS) {
    const wrote = await breakPromise(deps, stopped, "not_handed_over", contact);
    return { wrote, line: `${line} and not handed over in ${PROMISE_KEPT_MS / 60_000} minutes: said so on the ticket` };
  }
  if (baseUrl === undefined) return { wrote: false, line: `${line}; not handed over: this function does not know its address` };
  try {
    const started = await startAgain(deps, { ...stopped, baseUrl });
    if (started === "started") return { wrote: false, line: `${line}, and handed over again` };
    const wrote = await breakPromise(deps, stopped, started, contact);
    return { wrote, line: `${line}; it will not start: said so on the ticket` };
  } catch (error) {
    return { wrote: false, line: `${line}; still not handed over: ${safeReason(error)}` };
  }
}

/**
 * The runs Home shows whose task stopped without a result: each is said on its ticket, and
 * started again when it may be (sayItStopped). The watcher sees only a task's first minutes;
 * Home is built every minute or so while anyone has Autopilot open, and it has every ticket's
 * notes and ECS's tasks at hand. A task ECS no longer remembers (about an hour after it
 * stopped) is left to the ticket's silence: why it stopped can no longer be read.
 *
 * The tick does the same each minute (tick.ts), so that a run lost while nobody has Autopilot
 * open starts again all the same. A run starts again calling back where this function was last
 * called, or else where its own task was told to call back.
 *
 * Gives the tickets whose notes changed, so that Home reads them again. `where` names who
 * asked, in what the self-check lists.
 */
export async function settleStopped(
  issues: readonly BoardIssue[],
  tasks: readonly TaskSummary[],
  deps: Deps,
  where = "home",
): Promise<BoardIssue[]> {
  const told: BoardIssue[] = [];
  for (const issue of issues) {
    const records = runRecords(issue.notes);
    const taskOf = (record: { runId: string; taskId: string | null }) =>
      tasks.find((candidate) => (record.taskId !== null && candidate.taskId === record.taskId) || candidate.runId === record.runId);
    const baseUrlFor = (task: TaskSummary) =>
      deps.webMemory.callbackBase ??
      deps.publicBaseUrl ??
      (task.controlUrl !== undefined && isFunctionUrl(task.controlUrl) ? task.controlUrl : undefined);
    const stopped = { issueId: issue.id, key: issue.identifier };
    for (const record of records.filter((each) => each.startedAt !== null && each.ending === null)) {
      const task = taskOf(record);
      if (task?.lastStatus !== "STOPPED") continue;
      try {
        const outcome = await endStopped({ runId: record.runId, ...stopped }, task, deps, { baseUrl: baseUrlFor(task), claim: true });
        if (!outcome.wrote) continue;
        deps.recent.note(where, outcome.line);
        if (!told.includes(issue)) told.push(issue);
      } catch (error) {
        deps.recent.note(where, `run ${record.runId}: its stopped task could not be said on the ticket: ${safeReason(error)}`);
      }
    }
    // A restart its note promised and the start job has not taken: while ECS still has the task.
    for (const promise of openPromises(issue.notes, issue.id)) {
      const record = records.find((each) => each.runId === promise.runId);
      const task = record ? taskOf(record) : undefined;
      if (task?.lastStatus !== "STOPPED") continue;
      try {
        const outcome = await keepPromise(deps, { runId: promise.runId, ...stopped }, promise, baseUrlFor(task));
        if (outcome === null) continue;
        deps.recent.note(where, outcome.line);
        if (outcome.wrote && !told.includes(issue)) told.push(issue);
      } catch (error) {
        deps.recent.note(where, `run ${promise.runId}: its promised restart could not be kept: ${safeReason(error)}`);
      }
    }
  }
  if (told.length > 0) await moveStamp(deps);
  return told;
}
