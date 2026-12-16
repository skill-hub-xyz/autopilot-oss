import { isRecord } from "@autopilot/core";

/**
 * The Claude plan's usage limit (docs/sessions.md, "The plan's usage limit").
 *
 * Runs have no time limit: what can stop one halfway is the plan the worker's Claude token
 * belongs to, when its 5-hour or weekly usage runs out. Claude Code says so in its stream-json
 * output. Each answer from the model brings the plan's state in a `rate_limit_event`, its
 * `rate_limit_info.status` "rejected" once requests are refused, with `resetsAt` in epoch
 * seconds. Then the turn ends with an error result ("You've hit your usage limit"). Read from
 * Claude Code 2.1.341's own description of the event (2026-12-10).
 *
 * In a terminal, Claude Code offers to wait and carry on by itself at the reset. Headless, the
 * turn just ends. So a session waits in its own container instead: its clocks stop, and at the
 * reset the worker tells Claude Code to carry on, in the same conversation. Nothing is lost,
 * and Claude's work goes on being saved to the shared disk meanwhile.
 */

/** The plan's state, as the last rate_limit_event gave it. */
export interface RateLimit {
  /** "allowed", "allowed_warning" or "rejected": refused while rejected. */
  status: string;
  /** When the limiting window resets, epoch ms. Null when not given. */
  resetsAt: number | null;
  /** five_hour, seven_day, seven_day_opus… when given. */
  type: string | null;
}

/** A turn that ended at the plan's usage limit. */
export interface PlanLimit {
  /** When the limit resets, epoch ms. Null when Claude Code did not say. */
  resetsAt: number | null;
  type: string | null;
}

/** What Claude Code's own words say when the plan refuses it, for a version that sends no rate_limit_event. */
export const LIMIT_TEXT = /hit your (?:usage )?limit|usage limit reached|(?:5-hour|weekly|session|opus|sonnet) limit reached/i;

/** After the reset, a little more: the plan's clock and the worker's are not the same clock. */
export const RESET_MARGIN_MS = 60_000;
/** Without a reset time, the first wait, doubled each time the limit is hit again, up to an hour. */
const FIRST_WAIT_MS = 5 * 60_000;
const LONGEST_GUESS_MS = 60 * 60_000;

/** What the session tells Claude Code once the limit has reset. */
export const CARRY_ON =
  "The Claude plan's usage limit has reset. Carry on with the task from where you were when the limit was reached; do not repeat work that is already done.";

/**
 * What a step of a run that started Claude Code afresh tells the one it starts again after the
 * reset, below the step's own prompt: that conversation is gone, its files are not.
 */
export const CARRY_ON_AFRESH =
  "You already began this task in this copy, and stopped when the Claude plan's usage limit was reached. The limit has reset. What you changed then is still here: look at it first, keep what is done, and carry on from where you were; do not repeat work that is already done.";

/**
 * The same for a run that changes no files, the planning run: it is only asked again, below its
 * prompt.
 */
export const ASKED_AGAIN =
  "You were asked this before, and stopped when the Claude plan's usage limit was reached. The limit has reset: do the task now.";

/** The plan's state in one of Claude Code's messages. Null for any other message. */
export function rateLimitOf(message: unknown): RateLimit | null {
  if (!isRecord(message) || message.type !== "rate_limit_event" || !isRecord(message.rate_limit_info)) return null;
  const info = message.rate_limit_info;
  if (typeof info.status !== "string") return null;
  const resets = typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) && info.resetsAt > 0 ? info.resetsAt * 1000 : null;
  return { status: info.status, resetsAt: resets, type: typeof info.rateLimitType === "string" ? info.rateLimitType : null };
}

/**
 * Whether a result message is a turn the plan refused: an error, with the plan's last state
 * "rejected", or in Claude Code's own words. Null when it is any other result.
 */
export function limitOf(message: unknown, last: RateLimit | null): PlanLimit | null {
  if (!isRecord(message) || message.type !== "result") return null;
  const error = message.is_error === true || (typeof message.subtype === "string" && message.subtype !== "success");
  if (!error) return null;
  if (last?.status === "rejected") return { resetsAt: last.resetsAt, type: last.type };
  const text = typeof message.result === "string" ? message.result : "";
  return LIMIT_TEXT.test(text) ? { resetsAt: null, type: null } : null;
}

/**
 * When to carry on after the limit was hit for the `hits`th time in a row: a little after the
 * reset, when it is known and still ahead; otherwise after a wait that doubles each time.
 */
export function carryOnAt(limit: PlanLimit, hits: number, nowMs: number, marginMs = RESET_MARGIN_MS): number {
  if (limit.resetsAt !== null && limit.resetsAt > nowMs) return limit.resetsAt + marginMs;
  return nowMs + Math.min(FIRST_WAIT_MS * 2 ** Math.max(0, hits - 1), LONGEST_GUESS_MS);
}
