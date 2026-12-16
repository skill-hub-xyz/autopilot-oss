import type { AnswerRecord, Ask } from "./ask";
import { MAX_PATCH_BYTES } from "./guardrails";
import type { ClaudeEffort, ClaudeModel } from "./claude";
import { readRunSkills, type RunSkills } from "./skill-library";

/**
 * Picking a Claude Code session back up (docs/sessions.md). A coding run that stops with
 * Claude's questions, at its time limit, or because Claude Code ended before it finished keeps
 * its session and the files Claude had changed. The ticket's next coding run, on the same
 * repository and branch, picks them up: the same conversation goes on, with the person's
 * answers when there are any, on the same files.
 *
 * Browser-safe: the control function and the worker both read this.
 */

export const RESUME_LIMITS = {
  /**
   * Claude Code's session file. A 45-minute session is a few megabytes. Runs have no time limit
   * since 2026-12-10, so a long one is kept up to 100 MB: the bucket and the shared disk take it
   * whole, and the worker holds it in memory once, as it keeps it.
   */
  sessionBytes: 100_000_000,
  /** The files changed so far, as a patch: at most what a pull request may take. */
  patchBytes: MAX_PATCH_BYTES,
  /**
   * How long a session is picked back up after it stopped: the bucket empties the folder it is
   * kept in after 30 days. Then a run starts afresh, from the work saved on the branch.
   */
  days: 28,
} as const;

/** Claude Code's session id. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A run's folder, by its name in the worker's work folder. Claude Code's paths name it. */
export const RUN_FOLDER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** A file a run keeps: its size and its SHA-256, in hex. */
export interface KeptFile {
  bytes: number;
  sha256: string;
}

/**
 * Why a run kept its session, when not to ask:
 * - "time_limit": Autopilot's time limit ended Claude Code while it worked. Runs had one until
 *   2026-12-10; sessions kept before then may still say so.
 * - "ended": Claude Code ended before it finished (an error, or no result).
 * - "quiet": Claude Code printed nothing for 30 minutes, as when a command hangs, and was stopped.
 */
/**
 * Since 2026-12-11 every way a coding run ends keeps its session, so that the ticket's next run
 * goes on from it (Try again, the ticket sent again, a request for changes):
 * - "cannot_do": Claude Code finished saying it could not do the ticket.
 * - "no_changes": Claude Code finished, and nothing needed changing.
 * - "failed": Claude Code finished, and a later step failed (the tests, the change's checks, the push).
 * - "pull_request": the run opened its pull request, or added to it. The session's base is the
 *   commit the pull request ended on, and it keeps no patch.
 */
export type KeptStop = "time_limit" | "ended" | "quiet" | "cannot_do" | "no_changes" | "failed" | "pull_request";
export const KEPT_STOPS: readonly KeptStop[] = ["time_limit", "ended", "quiet", "cannot_do", "no_changes", "failed", "pull_request"];

/** What a run that stopped before it was done keeps, as its worker tells the control function. */
export interface KeptSession {
  /** Claude Code's session id. */
  sessionId: string;
  /** The commit the run worked from. */
  base: string;
  /** The run's folder's name: the session's paths name it. */
  folder: string;
  /** Claude Code's session file. */
  session: KeptFile;
  /** The files Claude had changed, as a patch against `base`. Null when it had changed none. */
  patch: KeptFile | null;
  /** Why it stopped. Left out when it stopped with Claude's questions. */
  stop?: KeptStop;
  /**
   * The skills the run went by (RunInput.skills): the run that picks the session up goes by the
   * same, so a save in Settings → Skills between the two does not change a run half-way. Left
   * out by a worker from before: the run picking it up reads the settings as they are.
   */
  skills?: RunSkills;
}

/**
 * RunInput.resumeShared: the run a run picks up when the bucket keeps no session of it, as when
 * its worker was lost before it could keep one (AWS took its machine, or it ran out of memory).
 * The worker looks for that run's last save on the shared disk, where every run saves its work
 * as it goes (the worker's steps/shared.ts), and starts afresh when there is none.
 */
export interface SharedResume {
  /** The run whose save is picked up. */
  runId: string;
  /** As ResumePoint.answered. */
  answered?: ResumePoint["answered"];
}

/** Why a session that is picked up had stopped: as its run kept it (KeptStop), or "lost" with its worker. */
export type ResumeStop = KeptStop | "lost";

/** A session a run picks up, from the bucket or from the shared disk, once its files are at hand. */
export interface Resuming extends Omit<KeptSession, "stop"> {
  /** The run whose session this is. */
  runId: string;
  stop?: ResumeStop;
  /** The author that run worked with, when its save on the shared disk says (the worker's steps/shared.ts). */
  claude?: { model: ClaudeModel; effort: ClaudeEffort };
  answered?: ResumePoint["answered"];
  /** ISO 8601: when that run kept it, or last saved it. */
  at?: string;
}

/** RunInput.resume: where a run picks up, with an address to download each file from. */
export interface ResumePoint extends KeptSession {
  /** The run whose session this is. */
  runId: string;
  session: KeptFile & { url: string };
  patch: (KeptFile & { url: string }) | null;
  /**
   * What Claude asked as that run stopped, and the person's answer, when it was answered on the
   * run's page. The run gives it to Claude first. Left out when it was answered another way: the
   * ticket's description has it then.
   */
  answered?: { ask: Ask; record: AnswerRecord };
  /** ISO 8601: when that run kept it, as it stopped. The run's page says so. */
  at?: string;
}

function keptFile(value: unknown, most: number): KeptFile | null {
  if (typeof value !== "object" || value === null) return null;
  const { bytes, sha256 } = value as Record<string, unknown>;
  if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 1 || bytes > most) return null;
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) return null;
  return { bytes, sha256 };
}

/** What a worker says it keeps, checked. A string says what is wrong. */
export function readKeptSession(value: unknown): KeptSession | string {
  if (typeof value !== "object" || value === null) return "not an object";
  const given = value as Record<string, unknown>;
  if (typeof given.sessionId !== "string" || !SESSION_ID.test(given.sessionId)) return "sessionId";
  if (typeof given.base !== "string" || !COMMIT.test(given.base)) return "base";
  if (typeof given.folder !== "string" || !RUN_FOLDER.test(given.folder)) return "folder";
  const session = keptFile(given.session, RESUME_LIMITS.sessionBytes);
  if (!session) return "session";
  let patch: KeptFile | null = null;
  if (given.patch !== null) {
    patch = keptFile(given.patch, RESUME_LIMITS.patchBytes);
    if (!patch) return "patch";
  }
  const { stop } = given;
  if (stop !== undefined && !KEPT_STOPS.includes(stop as KeptStop)) return "stop";
  // Skills that cannot be read are left out, never a reason to lose the session: the run that
  // picks it up then reads the settings as they are.
  const skills = given.skills === undefined ? undefined : readRunSkills(given.skills);
  return {
    sessionId: given.sessionId,
    base: given.base,
    folder: given.folder,
    session,
    patch,
    ...(stop === undefined ? {} : { stop: stop as KeptStop }),
    ...(skills === undefined ? {} : { skills }),
  };
}
