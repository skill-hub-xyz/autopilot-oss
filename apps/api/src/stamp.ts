import { randomBytes } from "node:crypto";
import { isRecord } from "@autopilot/core";
import { json, type HttpResponse } from "./http";
import type { Deps } from "./ports";

/**
 * The change stamp: one small object in the bucket that says something changed what the
 * screens show. It is how an open page learns of a change it did not make itself, without
 * asking for its whole screen again and again.
 *
 * A page asks for the stamp every few seconds while it is looked at (GET /api/stamp: one small
 * read of the bucket), and reads its screen again only when the stamp is another than the one it
 * saw last. The stamp says nothing else: it is the same, or it is not.
 *
 * It is moved by what changes what a screen shows, once that is done: a person's action in the
 * web app, a ticket Linear says changed, a run that was started, a worker's report (it is up,
 * Claude asks, its result), the notes the watcher and the tick write on a ticket, and any call or
 * tick that wrote a fix of merge conflicts or the list of fixes (fixWrites). Never by a
 * read, and never by a worker's looks for answers and messages, which come every few seconds.
 *
 * Moving it costs the event it rides on next to nothing: it is tried once, for a short time,
 * and what goes wrong is dropped. A page that misses a move reads on its timers, as it did
 * before there was a stamp. Without a bucket there is no stamp, and nothing here does anything.
 *
 * Each copy of the function keeps answers from Linear, GitHub and AWS for a short while. A copy
 * that finds the stamp moved treats what it kept until then as old (`sinceChange`), so that a
 * page reading again because of a move is not handed the answer from before it, and a person's
 * action is not let in on whose a ticket was before it, nor on who was in the organization, and
 * as what. A copy looks at the stamp before every call a signed-in person makes, a read or a
 * write, once the session is verified and before it decides who may come in, and knows the moves
 * it makes itself. It only ever compares its own clock with its own: another copy's clock is
 * never read.
 */

/** Where the stamp is kept. The function's role may read and write the bucket's `config/` folder. */
export const STAMP_KEY = "config/stamp.json";

/** How long a move or a look may take, in ms. One that takes longer is left behind. */
export const STAMP_WAIT_MS = 400;

/** The address a signed-in person's page asks for the stamp at. */
export const STAMP_PATH = "/api/stamp";

/** GET /api/stamp. Null: nothing has moved it yet. */
export interface StampAnswer {
  stamp: string | null;
}

/** What `work` gives, or undefined when it fails or takes longer than STAMP_WAIT_MS. Never throws. */
async function inTime<T>(work: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, STAMP_WAIT_MS, undefined);
  });
  try {
    return await Promise.race([work().catch(() => undefined), late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Says that something changed what the screens show. Call it once the change is made, so that a
 * page that reads again finds it. It never fails and never takes longer than STAMP_WAIT_MS.
 */
export async function moveStamp(deps: Deps): Promise<void> {
  const objects = deps.ui.objects;
  if (!objects) return;
  const memory = deps.webMemory;
  // No two moves write the same: the time, for a person who reads the bucket, and a few bytes of chance.
  const stamp = `${new Date(deps.now()).toISOString()} ${randomBytes(6).toString("hex")}`;
  // What this copy kept is from before the change, whether or not the bucket takes the stamp.
  memory.stamp = stamp;
  memory.changedAt = deps.now();
  await inTime(async () => objects.putJson(STAMP_KEY, { stamp } satisfies StampAnswer));
}

/**
 * The stamp as the bucket has it now: null when nothing has moved it yet, undefined when it
 * could not be read in time. A stamp other than the one this copy saw last makes what the copy
 * kept until now old.
 */
async function lookAtStamp(deps: Deps): Promise<string | null | undefined> {
  const objects = deps.ui.objects;
  if (!objects) return undefined;
  const read = await inTime(async () => ({ value: await objects.getJson(STAMP_KEY) }));
  if (read === undefined) return undefined;
  const stamp = isRecord(read.value) && typeof read.value.stamp === "string" ? read.value.stamp : null;
  const memory = deps.webMemory;
  if (stamp !== memory.stamp) {
    memory.stamp = stamp;
    memory.changedAt = deps.now();
  }
  return stamp;
}

/**
 * Before a signed-in person's call, a read or a write: learns whether the stamp has moved, so
 * that the call is not answered, or let in, from before the move. One small read of the bucket,
 * for STAMP_WAIT_MS at most. Never fails: a copy that cannot look goes on with what it knows.
 * Gives what it read, as lookAtStamp does: the stamp's own route answers with it.
 */
export async function heedStamp(deps: Deps): Promise<string | null | undefined> {
  return await lookAtStamp(deps);
}

/**
 * Whether an answer this copy kept at `at`, by its own clock in ms, is from after the last
 * change it knows of. Every answer that such a change can make wrong asks this before it is
 * given again.
 */
export function sinceChange(deps: Pick<Deps, "webMemory">, at: number): boolean {
  return at >= (deps.webMemory.changedAt ?? 0);
}

/**
 * GET /api/stamp, for a signed-in person's page: the stamp as the call looked at it before the
 * person was let in (heedStamp, web.ts), so that it is read once for the call.
 */
export function stampAnswer(stamp: string | null | undefined): HttpResponse {
  // Not told: the page goes on by its timers, and asks again later.
  if (stamp === undefined) return json(503, { error: "the stamp could not be read" });
  return json(200, { stamp } satisfies StampAnswer);
}
