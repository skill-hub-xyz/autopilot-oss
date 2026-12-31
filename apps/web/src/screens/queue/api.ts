import { ApiError, apiGet, apiPost } from "../../api/client";
import type { BatchAct, BatchActed, BatchMade, QueuePage, WaitCandidates, WaitChanged } from "../../api/types";

/** The Queue's calls: the Queue, the picker's list, and a change to what a waiting ticket waits for. */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export const QUEUE_KEY = "/api/queue";
export const candidatesKey = (forKey: string | null) => `/api/queue/candidates${forKey === null ? "" : `?for=${encodeURIComponent(forKey)}`}`;

const isQueue = (body: unknown): body is QueuePage => isRecord(body) && Array.isArray(body.tickets) && typeof body.generatedAt === "string";

/** Every ticket in flight, what each starts after, and every ticket one of them waits for. */
export function getQueue(signal?: AbortSignal): Promise<QueuePage> {
  return apiGet(QUEUE_KEY, isQueue, signal);
}

/** The tickets a wait may name, for a ticket (or for one not sent yet). */
export function getCandidates(forKey: string | null, signal?: AbortSignal): Promise<WaitCandidates> {
  return apiGet(candidatesKey(forKey), (body): body is WaitCandidates => isRecord(body) && Array.isArray(body.tickets), signal);
}

/** The server's refusals, in the person's words. A circle is named apart (circleRefusal). */
export const WAIT_REFUSED: Readonly<Record<string, string>> = {
  "not waiting": "It is not waiting to start, so what it starts after cannot change.",
  itself: "A ticket cannot start after itself.",
  "no such ticket": "Linear has no such ticket, or it is not the team's.",
  "no such ticket to start after": "One of the tickets it starts after is not one of the team's in Linear.",
  linear: "That one is a block in Linear: use Don't wait for it.",
  autopilot: "That one is a wait set in Autopilot: remove it.",
  "not in linear": "Linear no longer has that block.",
  "no such wait": "It does not wait for that ticket.",
  "another change of the waits is under way": "Someone is changing these waits right now. Try again in a moment.",
  "Autopilot keeps no waits without its bucket": "This Autopilot has no storage to keep waits in.",
  "being ordered": "Autopilot is working out its order with the tickets sent with it: its waits can be changed once it has.",
};

const BATCH_REFUSED: Readonly<Record<string, string>> = {
  "no such batch": "Autopilot no longer has those tickets waiting for their order.",
  "the batch is another person's": "Only the person who sent them, or an admin, can do that.",
  ordered: "The order is already worked out: change a wait in the Queue, or start a ticket anyway.",
  "not failed": "Autopilot is still working out their order.",
  "none of them is yours": "None of them is yours to start.",
  "Autopilot keeps no batches without its bucket": "This Autopilot has no storage to keep tickets sent together in.",
};

/** Several tickets about to be sent with Let Autopilot decide: one batch, which each Send names. */
export function makeBatch(keys: readonly string[]): Promise<BatchMade> {
  return apiPost("/api/queue/batches", { tickets: keys }, (body): body is BatchMade => isRecord(body) && typeof body.id === "string", BATCH_REFUSED);
}

/**
 * Tickets sent with Let Autopilot decide: `sent`, every one it could send is sent (their order is
 * worked out now); `again`, work it out again after it failed; `together`, start them now, side
 * by side, as if sent Together.
 */
export function actOnBatch(id: string, act: BatchAct): Promise<BatchActed> {
  return apiPost(`/api/queue/batches/${encodeURIComponent(id)}`, { act }, (body): body is BatchActed => isRecord(body) && body.ok === true, BATCH_REFUSED);
}

/** A refusal that names a circle, in words: null for any other. */
export function circleRefusal(cause: unknown): ApiError | null {
  if (!(cause instanceof ApiError) || !cause.said?.startsWith("circle: ")) return null;
  return new ApiError(`Not added: that would close a circle, ${cause.said.slice(8)}, and none of them could start by itself.`, cause.status, cause.said);
}

const isChanged = (body: unknown): body is WaitChanged => isRecord(body) && body.ok === true;

async function change(key: string, body: Record<string, string>): Promise<WaitChanged> {
  try {
    return await apiPost(`/api/features/${encodeURIComponent(key)}/waits`, body, isChanged, WAIT_REFUSED);
  } catch (cause) {
    throw circleRefusal(cause) ?? cause;
  }
}

/** `key` starts after `on` too. Refused, with words, for itself, a circle or a ticket that is not waiting. */
export const addWait = (key: string, on: string) => change(key, { add: on });

/** Takes a wait set in Autopilot off. With none left unfinished, the ticket starts by itself. */
export const removeWait = (key: string, on: string) => change(key, { remove: on });

/** Does not wait for one of Linear's blocks any more. Linear still shows it. */
export const setAsideWait = (key: string, on: string) => change(key, { setAside: on });

/** Waits for a block in Linear it was told not to wait for. */
export const takeBackWait = (key: string, on: string) => change(key, { takeBack: on });

/** What the page says once a change went: and when nothing is left to wait for, that it starts by itself. */
export const changedWords = (done: string, answer: WaitChanged) =>
  answer.letGo === true ? `${done} Nothing is left to wait for: it starts by itself within a minute.` : done;
