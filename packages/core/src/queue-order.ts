import type { DraftInput } from "./screens/tickets";

/**
 * "Let Autopilot decide": the check of the order of tickets sent together, as the control function
 * hands it to its task and the task answers. Browser-safe: types and constants only.
 *
 * The task is given the batch's tickets, the tickets already in flight with where each stands,
 * Linear's blocks among all of them, and the code of their repositories (read only). It answers,
 * for each ticket of the batch, the tickets it must start after, each with why in a few plain
 * words. The control function checks the answer before it uses any of it (apps/api's batches.ts).
 */

/** The limits of what goes in and what comes back. */
export const ORDER_LIMITS = {
  /** A ticket's text, as the task is given it. */
  text: 4_000,
  /** The tickets in flight the task is given, at most: the newest. */
  inFlight: 25,
  /** A wait's reason, as Autopilot keeps and shows it: one line. */
  why: 80,
  /** The waits an answer may name, at most. */
  waits: 60,
} as const;

/** One ticket, as the task reads it. */
export interface OrderTicket {
  key: string;
  title: string;
  text: string;
}

/** One ticket already in flight, and where it stands, in plain words ("A run is going", "Its pull request waits to be merged"). */
export interface OrderInFlight extends OrderTicket {
  stands: string;
}

/** What the task is given (its input, from the control function). */
export interface QueueOrderInput {
  kind: "queue-order";
  batch: string;
  /** The tickets sent together, whose order is worked out. */
  tickets: OrderTicket[];
  /** The tickets already in flight: one of the batch may start after one of them. */
  inFlight: OrderInFlight[];
  /** Linear's blocks among all of these: `ticket` is blocked by `by`. They hold by themselves already. */
  blocks: { ticket: string; by: string }[];
  /** The repositories the tickets belong to, read only. */
  repos: DraftInput["repos"];
  github: DraftInput["github"];
}

/** One wait the task found: `ticket` starts after `after` has merged, because `why`. */
export interface OrderWait {
  ticket: string;
  after: string;
  why: string;
}

/** What the task reports. */
export type QueueOrderOutcome = { status: "ordered"; waits: OrderWait[] } | { status: "failed"; summary: string };
