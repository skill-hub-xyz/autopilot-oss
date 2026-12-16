import { HttpError } from "@autopilot/connectors/http";
import type { ExecResult } from "../exec";
import { gitAuthEnv, type Identity } from "../runner";
import type { TaskContext } from "./index";

/**
 * Git and users for the tasks that read a repository and write nothing (a draft, an explanation),
 * as the runner does them for a run.
 */

/** Settings for every git command: no hooks, no helpers, no surprises. */
const RUNNER_GIT = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "advice.detachedHead=false",
];

function runnerEnv(ctx: TaskContext): Record<string, string> {
  return {
    PATH: ctx.path,
    HOME: ctx.home,
    LANG: "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

/** No step gets more time than the task has left. */
function within(ctx: TaskContext, ms: number): number {
  return Math.max(1_000, Math.min(ms, ctx.deadlineAt - ctx.now()));
}

export async function git(
  ctx: TaskContext,
  cwd: string | undefined,
  args: string[],
  options: { what: string; token?: string; timeoutMs?: number },
): Promise<ExecResult> {
  // The token reaches git through its environment, never in a URL or the arguments.
  const env = options.token ? { ...runnerEnv(ctx), ...gitAuthEnv(options.token) } : runnerEnv(ctx);
  const run = await ctx.exec("git", [...RUNNER_GIT, ...args], {
    cwd,
    env,
    timeoutMs: within(ctx, options.timeoutMs ?? 60_000),
  });
  if (run.code !== 0) {
    ctx.log.output(options.what, run.stderr || run.stdout);
    throw new Error(`${options.what} failed${run.timedOut ? " (out of time)" : ""}.`);
  }
  return run;
}

export function checkpoint(ctx: TaskContext, before: string): void {
  if (ctx.stopRequested()) throw new Error(`The task was stopped from outside before ${before}.`);
  if (ctx.now() >= ctx.deadlineAt) throw new Error(`The task reached its time limit before ${before}.`);
}

/** Gives a folder to another user. Done before that user's program starts, never after. */
export async function handOver(ctx: TaskContext, folder: string, to: Identity): Promise<void> {
  if (to.uid === undefined) return;
  const run = await ctx.exec("chown", ["-R", `${to.uid}:${to.gid ?? to.uid}`, folder], {
    env: runnerEnv(ctx),
    timeoutMs: within(ctx, 2 * 60_000),
  });
  if (run.code !== 0) {
    ctx.log.output("chown", run.stderr);
    throw new Error("A working folder could not be handed to its user.");
  }
}

/** Ends every process of a user, so nothing of the agent's is still running. */
export async function stopUser(ctx: TaskContext, who: Identity): Promise<void> {
  if (who.uid === undefined) return;
  try {
    await ctx.exec("pkill", ["-KILL", "-U", String(who.uid)], { env: runnerEnv(ctx), timeoutMs: 10_000 });
  } catch {
    // pkill missing: the container ends with the task anyway.
  }
}

export function describe(error: unknown, ctx: TaskContext): string {
  const text =
    error instanceof HttpError
      ? `${error.service} answered ${error.status}: ${error.bodySnippet}`
      : error instanceof Error
        ? error.message
        : "Unknown error";
  return ctx.log.cleanTail(text, 600);
}
