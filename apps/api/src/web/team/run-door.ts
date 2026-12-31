import { NOT_YOUR_RUN, RUN_ID, isRecord, parseRunEventLine, readRunRecord, runRecordKey, type NotYourRunAnswer } from "@autopilot/core";
import { UpstreamError } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { readNotes } from "../development/conflict-fixes";
import { ADMINS_ONLY, type WebCall, type WebRoute } from "../route";
import { startedFor } from "../runs/provide";
import { draftKey } from "../tickets/record";
import { refuseOthers } from "./mine";
import { isReviewer, loginNow } from "./reviewers";

/**
 * Whose a run is, for the door (web.ts) and Runners' log of a worker (ops/routes.ts). A ticket's
 * run is its ticket's: the ticket's person reads and steers it, a reviewer of the ticket reads it,
 * anyone else is refused with whose ticket it is (mine.ts). A run of no ticket is placed on purpose
 * (docs/how-it-works.md, "Whose tickets each person sees"):
 *
 * - A draft (New task) is the person's who asked for it, as its record keeps them (their account's
 *   id, or for a draft kept before the id was, their login): they and the admins read and steer
 *   it, read the draft and save it (refuseDraft), and see its row on Runners (shown.ts).
 * - A fix of a pull request's merge conflicts is its ticket's, as the list of fixes says it, until
 *   a week after it ended.
 * - Every other task (a review, an explanation, a test, a scan, a reading of the plan) is listed on
 *   Runners, with its log, to every member: any member reads and steers it, as before.
 * - A run nothing knows (no record names its ticket, ECS lists no task for it, and no draft is
 *   kept under its id) is the admins' alone.
 *
 * A read that failed is never taken for "nothing there": the door answers that it could not ask
 * (502, as for Linear), keeps nothing, and the page's next call asks again.
 */

/** Whose a run is. */
export type RunPlace =
  /** A ticket's run, or a task its record names a ticket for. */
  | { of: "ticket"; key: string }
  /** One person's: a draft, by who asked for it. */
  | { of: "person"; asker: DraftAsker }
  /** A task every member sees on Runners: read and steered by any member. */
  | { of: "shared" }
  /** Nothing knows it: admins only. */
  | { of: "nobody" };

/**
 * Who asked for a draft, as its record keeps them: their login, and the id of their GitHub
 * account in drafts asked for since it is kept. The id is matched when there is one, else the login.
 */
export interface DraftAsker {
  by: string;
  byId?: number;
}

const SHARED: RunPlace = { of: "shared" };
const NOBODY: RunPlace = { of: "nobody" };

/**
 * How long this copy keeps a place that may still change: a run nothing knows yet (ECS lists a
 * task a moment after it started), or a fix no longer on the list. What a record or a task's name
 * says never changes, and is kept for good.
 */
export const UNSETTLED_KEEP_MS = 15_000;
/** The most runs, and workers, this copy keeps: the oldest go first. */
const KEPT_MOST = 5_000;

/** The refusal of another person's run of no ticket: it names nobody. */
export function notYourRun(): HttpResponse {
  const body: NotYourRunAnswer = { error: NOT_YOUR_RUN };
  return json(403, body);
}

function keep<T>(kept: Map<string, T>, id: string, value: T): void {
  kept.delete(id);
  kept.set(id, value);
  while (kept.size > KEPT_MOST) kept.delete(kept.keys().next().value!);
}

/** Whose a run is, by its id. Throws UpstreamError when a read failed and nothing else said. */
export async function placeOfRun(deps: Deps, runId: string): Promise<RunPlace> {
  // Every run route answers "no such run" to an id that is not a run's: it is nobody's.
  if (!RUN_ID.test(runId)) return NOBODY;
  const kept = (deps.webMemory.runPlaces ??= new Map());
  const held = kept.get(runId);
  if (held && (held.lasting || deps.now() - held.at < UNSETTLED_KEEP_MS)) return held.place;
  const read = await readPlace(deps, runId);
  keep(kept, runId, { at: deps.now(), ...read });
  return read.place;
}

async function readPlace(deps: Deps, runId: string): Promise<{ place: RunPlace; lasting: boolean }> {
  let failed = false;
  let cause: unknown;
  // Its record: a ticket's run names its ticket from its start.
  const objects = deps.ui.development.writes;
  if (objects) {
    try {
      const ticket = readRunRecord((await objects.getJsonTagged(runRecordKey(runId)))?.value ?? null, runId)?.ticket ?? null;
      if (ticket !== null) return { place: { of: "ticket", key: ticket }, lasting: true };
    } catch (error) {
      failed = true;
      cause = error;
    }
  }
  // Its worker, while ECS lists it (running, and for about an hour after): the name it was started
  // under says its ticket, or the kind of task it is.
  let named: ReturnType<typeof startedFor> | null = null;
  try {
    const task = (await deps.launcher.recentTasks()).find((one) => one.runId === runId);
    if (task) named = startedFor(task.startedBy);
  } catch (error) {
    failed = true;
    cause ??= error;
  }
  if (named?.ticketKey) return { place: { of: "ticket", key: named.ticketKey }, lasting: true };
  const kind = named !== null && named.kind !== "run" ? named.kind : null;
  // A task's kind settles that it is no ticket's run: a record that could not be read says nothing more.
  if (kind !== null) failed = false;
  if (kind !== null && kind !== "draft" && kind !== "conflicts") return { place: SHARED, lasting: true };
  // A draft keeps who asked for it under the run's id. Its page asks for its events at once,
  // before ECS may list its task, and for an hour after ECS forgot it.
  if (kind === null || kind === "draft") {
    const asker = await draftAsker(deps, runId);
    if (asker !== null) return { place: { of: "person", asker }, lasting: true };
  }
  if (kind === null || kind === "conflicts") {
    const ticket = await fixedFor(deps, runId);
    if (ticket !== null) return { place: { of: "ticket", key: ticket }, lasting: true };
  }
  if (kind === "conflicts") return { place: SHARED, lasting: false };
  if (failed) throw new UpstreamError("AWS", cause);
  return { place: NOBODY, lasting: false };
}

/**
 * Who asked for the draft kept under the run's id. Null: no draft is. Kept for good once found;
 * "none" only a moment, for a draft's id may be asked about before it is kept. Throws
 * UpstreamError when the bucket cannot be read.
 */
export async function draftAsker(deps: Deps, runId: string): Promise<DraftAsker | null> {
  const drafts = deps.ui.tickets.drafts;
  if (!drafts || !RUN_ID.test(runId)) return null;
  const kept = (deps.webMemory.draftAskers ??= new Map());
  const held = kept.get(runId);
  if (held && (held.asker !== null || deps.now() - held.at < UNSETTLED_KEEP_MS)) return held.asker;
  let there: { value: unknown } | null;
  try {
    there = await drafts.getJsonTagged(draftKey(runId));
  } catch (error) {
    throw new UpstreamError("AWS", error);
  }
  const value = there?.value;
  const asker: DraftAsker | null =
    isRecord(value) && value.id === runId && typeof value.by === "string" && value.by !== ""
      ? { by: value.by, ...(typeof value.byId === "number" && Number.isSafeInteger(value.byId) ? { byId: value.byId } : {}) }
      : null;
  keep(kept, runId, { at: deps.now(), asker });
  return asker;
}

/** The ticket of the fix of merge conflicts the run is, as the list of fixes says. Null: none on it. Throws UpstreamError when it cannot be read. */
async function fixedFor(deps: Deps, runId: string): Promise<string | null> {
  const objects = deps.ui.development.writes;
  if (!objects) return null;
  try {
    return (await readNotes(objects)).list.find((note) => note.runId === runId)?.ticket ?? null;
  } catch (error) {
    throw new UpstreamError("AWS", error);
  }
}

/** Whether a login is the caller's: the one they signed in with, or the one GitHub has for their account now. */
async function isCaller(call: Pick<WebCall, "who" | "deps">, login: string): Promise<boolean> {
  const wanted = login.toLowerCase();
  if (call.who.login.toLowerCase() === wanted) return true;
  return (await loginNow(call.deps, call.who)).toLowerCase() === wanted;
}

/** Whether the caller asked for the draft: by their account's id when the draft keeps one, else by login. */
export async function askedIt(call: Pick<WebCall, "who" | "deps">, asker: DraftAsker): Promise<boolean> {
  return asker.byId !== undefined ? asker.byId === call.who.id : await isCaller(call, asker.by);
}

/**
 * A draft's own door (GET /api/drafts/:id, and saving it into tickets): null when the caller asked
 * for it or is an admin; anyone else is refused as for its run, naming nobody.
 */
export async function refuseDraft(call: Pick<WebCall, "who" | "deps">, asker: DraftAsker): Promise<HttpResponse | null> {
  if (call.who.role === "admin") return null;
  return (await askedIt(call, asker)) ? null : notYourRun();
}

/**
 * A ticket's rule: null when the caller may go on, the refusal of whose it is otherwise. With
 * `reviewers`, a reviewer of the ticket goes on too, marked as one.
 */
async function refuseTicket(call: WebCall, raw: string | null, reviewers: boolean): Promise<HttpResponse | null> {
  const key = raw === null ? null : raw.toUpperCase();
  const refused = await refuseOthers(call, key);
  if (!refused) return null;
  if (!reviewers || key === null || !(await isReviewer(call.deps, key, call.who))) return refused;
  call.reviewer = true;
  return null;
}

/**
 * The door for a route about one ticket, or one run (route.ts, `ticket`), before the route is
 * asked: null when a member may go on, the refusal otherwise. An admin is never refused.
 */
export async function refuseAtDoor(call: WebCall, route: Pick<WebRoute, "method" | "ticket" | "reviewers">): Promise<HttpResponse | null> {
  if (call.who.role === "admin" || !route.ticket) return null;
  if (route.ticket === "key") return await refuseTicket(call, call.params.key ?? null, route.reviewers === true);
  const place = await placeOfRun(call.deps, call.params.id ?? "");
  switch (place.of) {
    case "ticket":
      return await refuseTicket(call, place.key, route.reviewers === true);
    case "person":
      return (await askedIt(call, place.asker)) ? null : notYourRun();
    case "shared":
      return null;
    case "nobody":
      return json(403, ADMINS_ONLY);
  }
}

/** The run an agent worker's task was started for: ECS's list, else the first event in its stream. Null: neither names one. */
async function runOfTask(deps: Deps, taskId: string): Promise<string | null> {
  const kept = (deps.webMemory.taskRuns ??= new Map());
  const held = kept.get(taskId);
  if (held !== undefined) return held;
  let failed = false;
  let cause: unknown;
  try {
    const listed = (await deps.launcher.recentTasks()).find((one) => one.taskId === taskId)?.runId;
    if (listed !== undefined && RUN_ID.test(listed)) {
      keep(kept, taskId, listed);
      return listed;
    }
  } catch (error) {
    failed = true;
    cause = error;
  }
  const logs = deps.ui.runs.logs;
  if (logs) {
    try {
      // The worker prints its first event before anything it runs prints a line.
      for (const line of (await logs.read(taskId))?.lines ?? []) {
        const event = parseRunEventLine(line.message.trimEnd());
        if (event === null || !RUN_ID.test(event.runId)) continue;
        keep(kept, taskId, event.runId);
        return event.runId;
      }
    } catch (error) {
      failed = true;
      cause ??= error;
    }
  }
  if (failed) throw new UpstreamError("AWS", cause);
  return null;
}

/**
 * Runners' log of an agent worker whose log names no ticket (ops/routes.ts), for a member. Runners
 * lists every such worker to every member, so its log stays theirs to read, unless its run is one
 * person's (a draft) or a ticket's after all (its record, or the list of fixes, names it).
 */
export async function refuseWorkerLog(call: WebCall, taskId: string): Promise<HttpResponse | null> {
  if (call.who.role === "admin") return null;
  const runId = await runOfTask(call.deps, taskId);
  if (runId === null) return null;
  const place = await placeOfRun(call.deps, runId);
  if (place.of === "ticket") return await refuseTicket(call, place.key, true);
  if (place.of === "person") return (await askedIt(call, place.asker)) ? null : notYourRun();
  return null;
}
