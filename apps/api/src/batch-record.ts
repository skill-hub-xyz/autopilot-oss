import { BATCH_ID, RUN_ID, isRecord } from "@autopilot/core";

/**
 * A batch: tickets sent together with "Let Autopilot decide", as the waits' record keeps it
 * (config/waits.json, beside the waits: waits.ts). Who sent them and when, which tickets the page
 * said it would send and which it did, where the check of their order stands, and what came of it.
 * The logic is in batches.ts; this is the shape, and how a kept one is read.
 *
 * - `sending`: the page is sending its tickets, one by one, each a single Send that names the batch.
 * - `checking`: the check runs (or waits for an agent slot: `check.busy`).
 * - `ordered`: the waits it found are kept, and its tickets are let go by the holds that exist.
 * - `failed`: the check failed; nothing starts by itself (Try again, Start them together).
 * - `together`: a person pressed Start them together; the batch is over.
 */

export type BatchState = "sending" | "checking" | "ordered" | "failed" | "together";

/** One ticket of a batch: Linear's id, its key, and its name. */
export interface BatchTicket {
  id: string;
  key: string;
  title: string;
  url: string;
}

/** The newest check of a batch's order: the task's run id, when it was asked for (ISO 8601), and what its input named. */
export interface BatchCheck {
  runId: string;
  at: string;
  /** ECS's id for its task, once started. */
  taskArn?: string;
  /** Every agent slot was in use when it was asked for: the tick starts it once one is free. */
  busy?: true;
  /** What its input named: the batch's tickets (by Linear id), and the tickets in flight then. */
  given?: { tickets: string[]; inFlight: BatchTicket[] };
}

export interface Batch {
  id: string;
  /** Who sent them, by login, and their GitHub id (whose Claude token the check uses). */
  by: string;
  person: number | null;
  /** When it was made (ISO 8601). */
  at: string;
  /** Where the check's task calls back: the function's own address, as the page reached it. */
  baseUrl: string;
  /** The tickets the page said it would send, by key, in its order. */
  asked: string[];
  /** The tickets sent into it, in the order they came. */
  tickets: BatchTicket[];
  state: BatchState;
  check?: BatchCheck;
  /** Failed: why, in plain words. */
  why?: string;
  /** Ordered: when, which of its tickets were ordered (by key), how many waits were kept and left out. */
  ordered?: { at: string; keys: string[]; kept: number; left: number };
  /** Together: when, and who pressed it. */
  ended?: { at: string; by: string };
}

const text = (value: unknown): value is string => typeof value === "string" && value !== "";

function ticketOf(value: unknown): BatchTicket | null {
  if (!isRecord(value) || !text(value.id) || !text(value.key) || typeof value.title !== "string" || typeof value.url !== "string") return null;
  return { id: value.id, key: value.key, title: value.title, url: value.url };
}

const tickets = (value: unknown): BatchTicket[] => (Array.isArray(value) ? value.map(ticketOf).filter((one) => one !== null) : []);

function checkOf(value: unknown): BatchCheck | undefined {
  if (!isRecord(value) || typeof value.runId !== "string" || !RUN_ID.test(value.runId) || !text(value.at)) return undefined;
  const given =
    isRecord(value.given) && Array.isArray(value.given.tickets) && value.given.tickets.every(text)
      ? { tickets: value.given.tickets as string[], inFlight: tickets(value.given.inFlight) }
      : undefined;
  return {
    runId: value.runId,
    at: value.at,
    ...(text(value.taskArn) ? { taskArn: value.taskArn } : {}),
    ...(value.busy === true ? { busy: true as const } : {}),
    ...(given ? { given } : {}),
  };
}

const STATES: readonly BatchState[] = ["sending", "checking", "ordered", "failed", "together"];

/** A kept batch, or null when it cannot be read as one: it is then left out. */
export function batchOf(value: unknown): Batch | null {
  if (!isRecord(value) || typeof value.id !== "string" || !BATCH_ID.test(value.id) || !text(value.by) || !text(value.at) || typeof value.baseUrl !== "string") return null;
  if (!STATES.includes(value.state as BatchState) || !Array.isArray(value.asked) || !value.asked.every(text)) return null;
  const person = typeof value.person === "number" && Number.isSafeInteger(value.person) && value.person > 0 ? value.person : null;
  const check = checkOf(value.check);
  const ordered =
    isRecord(value.ordered) && text(value.ordered.at) && Array.isArray(value.ordered.keys) && value.ordered.keys.every(text)
      ? {
          at: value.ordered.at,
          keys: value.ordered.keys as string[],
          kept: typeof value.ordered.kept === "number" ? value.ordered.kept : 0,
          left: typeof value.ordered.left === "number" ? value.ordered.left : 0,
        }
      : undefined;
  const ended = isRecord(value.ended) && text(value.ended.at) && text(value.ended.by) ? { at: value.ended.at, by: value.ended.by } : undefined;
  return {
    id: value.id,
    by: value.by,
    person,
    at: value.at,
    baseUrl: value.baseUrl,
    asked: value.asked as string[],
    tickets: tickets(value.tickets),
    state: value.state as BatchState,
    ...(check ? { check } : {}),
    ...(text(value.why) ? { why: value.why } : {}),
    ...(ordered ? { ordered } : {}),
    ...(ended ? { ended } : {}),
  };
}

/** The batches of a kept record, each that reads as one. */
export const batchesOf = (value: unknown): Batch[] => (Array.isArray(value) ? value.map(batchOf).filter((one) => one !== null) : []);

/** Whether a batch's order is settled: worked out, or given up for Start them together. Its tickets are then held only by their waits. */
export const orderSettled = (batch: Batch | undefined): boolean => batch !== undefined && (batch.state === "ordered" || batch.state === "together");
