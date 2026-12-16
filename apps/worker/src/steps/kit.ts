import type { EndReason, RunStatus } from "@autopilot/core";
import type { Events } from "../emit";
import type { ExecResult } from "../exec";
import type { Identity, RunnerContext } from "../runner";

/**
 * The pipeline's steps (plan review, the change's commit, the checks, the code review), each
 * in a file of its own. They run inside a coding run and keep to its rules: the runner's
 * clone is the runner's alone, the agent's copy is only touched as the agent, and the
 * reviewer gets text.
 *
 * What the runner lends its steps: its own git, its clock and its way of ending a run.
 */
export interface StepKit {
  ctx: RunnerContext;
  events: Events;
  /** git as the runner, with the runner's settings. Throws when git fails. */
  git(cwd: string | undefined, args: string[], options: GitOptions): Promise<ExecResult>;
  /** No step gets more time than the run has left. */
  within(ms: number): number;
  /** Throws when the run was stopped from outside or is out of time. */
  checkpoint(before: string): void;
  /** Gives a folder to another user, before that user's program starts. */
  handOver(folder: string, to: Identity): Promise<void>;
  /** Ends every process of a user. */
  stopUser(who: Identity): Promise<void>;
  /**
   * An error that ends the run with this status and summary. Throw it. `pullOver`: the pull
   * request the run adds to was merged or closed on GitHub, so the run is over rather than stuck.
   */
  stop(status: RunStatus, summary: string, details?: string[], extra?: { pullOver?: true; reason?: EndReason }): Error;
  describe(error: unknown): string;
  sleep(ms: number): Promise<void>;
}

export interface GitOptions {
  /** What the command is for, in the words of an error: "Pushing the branch". */
  what: string;
  token?: string;
  input?: Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  keep?: "head" | "tail";
  /**
   * Exit codes that are an answer and not a failure, besides 0: 1 from `git merge-tree` (the two
   * commits conflict), from `git merge-base --is-ancestor` (it is not) or from `git grep`
   * (nothing matches). The result's `code` says which.
   */
  allow?: readonly number[];
}

/** A text on one line, cut to size: for a title or a name in a prompt. */
export function oneLine(text: string, maxChars: number): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1).trimEnd()}…` : flat;
}

export const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;
