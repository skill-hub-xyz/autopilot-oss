import { createHash, randomUUID } from "node:crypto";
import { TRIGGER_LABEL, isRecord, mapTitleToRepo } from "@autopilot/core";
import type { TaskState } from "@autopilot/connectors/aws";
import { INSTALL_STOP_CODE } from "@autopilot/connectors/docker";
import type { LinearIssue } from "@autopilot/connectors/linear";
import { safeReason } from "./errors";
import type { BoardNote } from "@autopilot/connectors/linear";
import { STARTS_AGAIN, afterStartOver, couldNotStartComment, mentionsRun, readNote, readNotes, type Again } from "./messages";
import type { Deps } from "./ports";
import { TASK_LINE } from "./web/runs/notes";

/**
 * A run whose task AWS stopped, or whose worker died, before it had a pull request starts again
 * by itself, once.
 *
 * Each run is a task of its own, and a deploy never touches one that is running: it changes
 * what the next run starts with. What can still end a run halfway is AWS (it retires the
 * machines under Fargate tasks for maintenance, or loses one) and the worker itself (it runs
 * out of memory, or breaks). A person's Stop, from the web app or in AWS, is never undone.
 *
 * ECS says who stopped a task. Its stop code is read where the run ends: in the worker's own
 * result (it was told to stop, and reports in the 30 seconds ECS gives it), or by whoever finds
 * the task stopped without a result (the watcher, for a task's first minutes, and Home, which
 * reads the tickets and ECS each time it is built).
 *
 * The run starts again as if its label had just been added: the start job decides what that
 * means, as it does for a person (a plan carries on from its part, a ticket with an open pull
 * request adds to it), and it says on the ticket why when it starts nothing (Autopilot is
 * paused, too many runs are going, the label is gone). The job's delivery is named after the
 * stopped run, so asking twice starts one run. A promise on the ticket is kept: until the start
 * job has taken it, whoever settles stopped runs hands it over again (openPromises), and after
 * PROMISE_KEPT_MS, or as soon as the ticket will not start again, the ticket is told so in a
 * note of its own (brokenPromiseComment). A run that was itself started again is not
 * started a third time: whatever stops it is left for a person. Nor is a run started again on a
 * ticket that is over in Linear (overInLinear): nobody waits for it.
 *
 * A self-hosted install stops its runs' workers itself when it is stopped or upgraded (Docker
 * Compose's `down`, `stop`, and the recreation of an upgrade: docker.ts, stopAll). Such a stop is
 * neither a person's nor the run's own doing: the run starts again by itself however often it
 * happens, from its saves, once Autopilot is back.
 */

export type StopCause =
  /** Someone asked ECS to stop it: Stop in the web app, or a person in AWS. */
  | "person"
  /** AWS stopped it: maintenance, a lost machine, a scheduler. */
  | "aws"
  /** A self-hosted install stopped it as it was itself stopped or upgraded (INSTALL_STOP_CODE). */
  | "install"
  /** The worker's container ended by itself without a result: out of memory, or a crash. */
  | "died"
  /** The task never ran: an image, a secret or capacity was missing. */
  | "never_ran"
  /** ECS does not say, or could not be asked. */
  | "unknown";

/** What a task's stop code says of who stopped it. */
export function causeOf(state: TaskState | null): StopCause {
  switch (state?.stopCode) {
    case undefined:
      return "unknown";
    case "TaskFailedToStart":
      return "never_ran";
    case "UserInitiated":
      return "person";
    case INSTALL_STOP_CODE:
      return "install";
    case "EssentialContainerExited":
      // 124 is the container's own time limit (see the worker's Dockerfile): the run took too long.
      return state.exitCode === 124 ? "unknown" : "died";
    default:
      // ServiceSchedulerInitiated, TerminationNotice, InfrastructureHealth, SpotInterruption.
      return "aws";
  }
}

/** The ECS task a run's start note names. Null when no note names one. */
export function taskIdOf(said: readonly string[], runId: string): string | null {
  for (const body of said) {
    const id = mentionsRun(body, runId) ? TASK_LINE.exec(body)?.[1] : undefined;
    if (id) return id;
  }
  return null;
}

/** A task's ARN in the cluster: arn:aws:ecs:<region>:<account>:task/<cluster>/<task id>. */
export const taskArnOf = (clusterArn: string, taskId: string): string =>
  clusterArn.includes(":cluster/") ? `${clusterArn.replace(":cluster/", ":task/")}/${taskId}` : taskId;

/** What ECS says of a run's task, by its start note. Null when ECS cannot be asked or does not know it. */
export async function taskStateOf(said: readonly string[], runId: string, deps: Deps): Promise<TaskState | null> {
  const taskId = taskIdOf(said, runId);
  if (!taskId) return null;
  try {
    return await deps.launcher.describe(taskArnOf(deps.env.clusterArn, taskId));
  } catch (error) {
    deps.recent.note("start again", `run ${runId}: ECS could not describe task ${taskId}: ${safeReason(error)}`);
    return null;
  }
}

/** The delivery a stopped run starts again under. The same stopped run always gives the same one. */
const deliveryOf = (runId: string) => `restart-${runId}`;

/** Whether a start job's delivery is a stopped run's promised restart (startAgain). */
export const isRestartDelivery = (deliveryId: string): boolean => deliveryId.startsWith("restart-");

/**
 * The id of the run a stopped run starts again as. It is the start job's own, worked out the
 * same way from the delivery (see runStartJob).
 */
export const restartRunId = (runId: string, issueId: string): string =>
  createHash("sha256").update(`${deliveryOf(runId)}\n${issueId}`).digest("hex").slice(0, 12);

/** Whether a run was started again by itself after another run of the ticket was stopped. */
export function wasStartedAgain(runId: string, said: readonly string[], issueId: string): boolean {
  const runs = new Set(readNotes(said).flatMap((note) => (note ? [note.runId] : [])));
  return [...runs].some((other) => restartRunId(other, issueId) === runId);
}

/** Linear's kinds of state for a ticket a person dropped. */
const DROPPED = ["canceled", "duplicate"];

/**
 * Whether a ticket is over in Linear, so that a run lost on it stays stopped. Cancelled, or a
 * duplicate, it is. Done, it is when its title names its repository: such a ticket has one pull
 * request, and it is done because that was merged (in Autopilot or on GitHub, as ENG-634's was
 * while a run was still on it) or because a person closed the ticket by hand. A ticket with a
 * plan is marked done when its first part's pull request merges, while its other parts may
 * still be to do: its run starts again, as before.
 */
export function overInLinear(issue: Pick<LinearIssue, "title" | "stateType">): boolean {
  if (issue.stateType === undefined) return false;
  if (DROPPED.includes(issue.stateType)) return true;
  return issue.stateType === "completed" && mapTitleToRepo(issue.title) !== null;
}

/**
 * overInLinear, as Linear has the ticket now: asked before a stopped run's note is written, so
 * that the note does not promise a start that will not come. False when Linear cannot be asked:
 * the run starts again as before, and startAgain looks once more.
 */
export async function ticketIsOver(deps: Deps, issueId: string): Promise<boolean> {
  try {
    const issue = await (await deps.linear()).getIssue(issueId);
    return issue !== null && overInLinear(issue);
  } catch (error) {
    deps.recent.note("start again", `Linear could not say whether the ticket is over: ${safeReason(error)}`);
    return false;
  }
}

/** What came of handing a stopped run's ticket to the start job again. */
export type StartAgain =
  | "started"
  /** The ticket no longer carries the label: a person took it off Autopilot. */
  | "no_label"
  /** The ticket is over in Linear (overInLinear). */
  | "over";

/**
 * Hands the start job the ticket again, as if its label had just been added. Not "started" when
 * the ticket no longer carries the label (a person took it off Autopilot) or is over in Linear.
 * Throws when Linear or the job could not be reached, so that whoever asked can ask again: the
 * job's delivery is named after the stopped run, so a second ask starts nothing more.
 */
export async function startAgain(
  deps: Deps,
  stopped: { issueId: string; runId: string; baseUrl: string },
): Promise<StartAgain> {
  const where = "start again";
  try {
    const issue = await (await deps.linear()).getIssue(stopped.issueId);
    const label = issue?.labels.find((l) => l.name.trim().toLowerCase() === TRIGGER_LABEL);
    if (!issue || !label) {
      deps.recent.note(where, `run ${stopped.runId}: not started again, the ticket does not carry the label`);
      return "no_label";
    }
    if (overInLinear(issue)) {
      deps.recent.note(where, `run ${stopped.runId}: not started again, the ticket is ${issue.stateType} in Linear`);
      return "over";
    }
    const ids = issue.labels.map((l) => l.id);
    await deps.enqueue({
      kind: "start",
      candidate: {
        issueId: issue.id,
        action: "update",
        previousLabelIds: ids.filter((id) => id !== label.id),
        currentLabelIds: ids,
      },
      deliveryId: deliveryOf(stopped.runId),
      baseUrl: stopped.baseUrl,
      receivedAt: deps.now(),
    });
    deps.recent.note(where, `run ${stopped.runId}: started again as run ${restartRunId(stopped.runId, issue.id)}`);
    return "started";
  } catch (error) {
    deps.recent.note(where, `run ${stopped.runId}: not started again: ${safeReason(error)}`);
    throw error;
  }
}

/** What comes of a run that stopped so: it starts again, it did once already, or neither. */
export function againOf(cause: StopCause, runId: string, said: readonly string[], issueId: string, canStart: boolean): Again {
  if (cause !== "aws" && cause !== "died" && cause !== "install") return "no";
  // Once, for a stop of the run's own or AWS's; the install's stop is neither, and is not counted.
  if (cause !== "install" && wasStartedAgain(runId, said, issueId)) return "once_already";
  return canStart ? "again" : "no";
}

/** How long a claim on a stopped run holds. Writing its note takes seconds. */
const CLAIM_MS = 2 * 60_000;

/**
 * Claims the writing of a stopped run's ending, so that two who find the run stopped at once
 * (the watcher and Home, or Home in two copies of the function) do not both write it. True: go
 * ahead. A claim older than two minutes was given up by whoever made it, and is taken over.
 * Without the bucket, or when it fails, the claim is granted: a run's ending written twice is
 * better than never.
 */
export const claimEnding = (deps: Deps, runId: string): Promise<boolean> => claimAt(deps, `config/restarts/${runId}.json`, runId, true);

/**
 * Claims a promised restart, run `restartId` (restartRunId), for whoever acts on it: the start job
 * of its delivery before it starts anything, or the tick before it tells the ticket the restart
 * will not come (watch.ts). One of the two acts; the other does nothing, and a promise still open
 * is the next minute's. Given up by the clock as claimEnding's is, so one that died holding it
 * silences nothing. A key of its own, not the restart run's ending's: a start holding this does
 * not hold back the writing of that run's ending when its task stops in its first minutes. When
 * the bucket fails, the claim is refused: granted, both could act. Without the bucket, granted.
 */
export const claimPromise = (deps: Deps, restartId: string): Promise<boolean> =>
  claimAt(deps, `config/restarts/${restartId}.promise.json`, restartId, false);

/** `onFailure`: the answer when the claim could not be read or written. */
async function claimAt(deps: Deps, key: string, runId: string, onFailure: boolean): Promise<boolean> {
  const writes = deps.ui?.ops?.writes ?? null;
  if (!writes) return true;
  // Each claim is its writer's own: see putJsonIf.
  const mine = { runId, at: new Date(deps.now()).toISOString(), by: randomUUID() };
  try {
    if ((await writes.putJsonIf(key, mine, { ifNoneMatch: "*" })) !== null) return true;
    const there = await writes.getJsonTagged(key);
    if (!there) return (await writes.putJsonIf(key, mine, { ifNoneMatch: "*" })) !== null;
    const at = isRecord(there.value) && typeof there.value.at === "string" ? Date.parse(there.value.at) : Number.NaN;
    if (Number.isFinite(at) && deps.now() - at < CLAIM_MS) return false;
    return (await writes.putJsonIf(key, mine, { ifMatch: there.etag })) !== null;
  } catch (error) {
    deps.recent.note("start again", `run ${runId}: the claim could not be written: ${safeReason(error)}`);
    return onFailure;
  }
}

/** Whether a note says its run starts again by itself: on a line of Autopilot's own, not in what the worker wrote (quoted). */
export const promisesRestart = (comment: string): boolean =>
  comment
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .some((line) => !line.startsWith(">") && line.trim().endsWith(STARTS_AGAIN));

/**
 * How long a promised restart is handed over again before the ticket is told it will not come:
 * fifteen tries, a minute apart, well inside the hour ECS remembers the stopped task.
 */
export const PROMISE_KEPT_MS = 15 * 60_000;

/**
 * How long after the note a promise waits before it is handed over again: the first hand-over's
 * start job has written its note by then, or is dead (the function has 60 seconds). Two start
 * jobs for the same delivery at once would start one task, but could both write on the ticket.
 */
export const PROMISE_GRACE_MS = 90_000;

/** A stopped run whose ending note promises a restart the start job has not taken yet. */
export interface OpenPromise {
  runId: string;
  /** ISO 8601: when the note that promised it was written. */
  at: string;
}

/**
 * The restarts a ticket's notes promise and the start job has not taken: no note of the run the
 * restart starts as (restartRunId) is there yet. Whatever the start job does with it (a start, a
 * refusal, a run already going), it writes such a note, as does brokenPromiseComment. Only a
 * run's ending counts, and only Autopilot's own line in it: notes from every version read so.
 *
 * Only since the ticket's newest start over: a run from before it is not started again by itself
 * (sinceStartOver in messages.ts), so its promise is neither kept nor said broken. A restart whose
 * launch was under way as the ticket was started over is stopped by its launch, writes nothing, and
 * is never handed over again.
 */
export function openPromises(notes: readonly BoardNote[], issueId: string): OpenPromise[] {
  if (!issueId) return [];
  const since = afterStartOver(notes, (note) => note.body) ?? notes;
  const read = readNotes(since.map((note) => note.body));
  const mentioned = new Set(notes.flatMap((note) => readNote(note.body)?.runId ?? []));
  const ended = new Set<string>();
  const open: OpenPromise[] = [];
  read.forEach((note, index) => {
    if (note?.state !== "ended" || ended.has(note.runId)) return;
    ended.add(note.runId);
    const { body, createdAt } = since[index]!;
    if (promisesRestart(body) && !mentioned.has(restartRunId(note.runId, issueId))) open.push({ runId: note.runId, at: createdAt });
  });
  return open;
}

/** Why a promised restart did not come, in a sentence. */
const BROKEN: Record<Exclude<StartAgain, "started"> | "not_handed_over", string> = {
  no_label: `the ticket no longer carries the ${TRIGGER_LABEL} label.`,
  over: "the ticket is closed in Linear.",
  not_handed_over: `It tried for ${PROMISE_KEPT_MS / 60_000} minutes and could not start it.`,
};

/**
 * The note that tells the ticket a promised restart will not come. It is the note of the run the
 * restart would have been (restartRunId), so the start job, asked late, starts nothing, and the
 * promise reads as taken. A start not made: it is alerted as one (moments.ts).
 */
export function brokenPromiseComment(runId: string, issueId: string, why: keyof typeof BROKEN): string {
  const said = why === "not_handed_over" ? BROKEN[why] : `It did not: ${BROKEN[why]}`;
  return couldNotStartComment(
    restartRunId(runId, issueId),
    `Run ${runId} stopped, and Autopilot was to start this ticket again by itself. ${said}`,
  );
}
