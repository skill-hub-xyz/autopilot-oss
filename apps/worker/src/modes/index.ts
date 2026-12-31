import type { TaskClaimsKind } from "@autopilot/core";
import type { SecurityCalls, TaskControlPort, UploadPort } from "../control";
import type { Events } from "../emit";
import type { ClaudeAccess } from "../claude-access";
import type { Exec } from "../exec";
import type { RunLog } from "../log";
import type { Identity } from "../runner";
import { runAdvisories } from "./advisories";
import { runConflicts } from "./conflicts";
import { runCredentialTest } from "./connector-test";
import { runPlanRead } from "./plan-read";
import { runDraft } from "./draft";
import { runExplain } from "./explain";
import { runToolTest } from "./mcp-test";
import { runModelCheck } from "./model-check";
import { runReview } from "./review";
import { runScan } from "./scan";
import { runSkillReading } from "./skill-reading";
import { runnerCheckMode } from "./runner-check";
import { runQueueOrder } from "./queue-order";

/**
 * The tasks that belong to no ticket, one mode each. main.ts picks the mode from
 * AUTOPILOT_TASK_KIND; each mode reads its own input from the control function, does its
 * work, and sends its own result. A mode returns the exit status: 0 when it ended well.
 */
export interface TaskContext {
  /** Security's two tasks say more than an input and a result: see SecurityCalls. */
  control: TaskControlPort & UploadPort & Partial<SecurityCalls>;
  exec: Exec;
  log: RunLog;
  events: Events;
  /** An empty folder the task owns. */
  workDir: string;
  /**
   * The task's own run id (12 hex digits): AUTOPILOT_RUN_ID, as the control function's launcher
   * sets it, read once in main.ts (taskRunId). Empty when it is not one. Optional only so that
   * the modes that never read it need nothing new; the advisories task names it in its manifest.
   */
  runId?: string;
  home: string;
  path: string;
  agent: Identity;
  reviewer: Identity;
  /** The scanners' own user (security/scanner.ts). Unset where the image has none: then nothing is scanned. */
  scanner?: Identity;
  claudeCommand: readonly string[];
  codexCommand: readonly string[];
  /** How its Claude Code signs in: through the relay, checked once (claude-access.ts). */
  claude: ClaudeAccess;
  codexKey?: string;
  /** The model Claude Code works with, and its effort: what the ticket's sender picked, or the default. */
  claudeModel?: string;
  claudeEffort?: string;
  codexModel?: string;
  /** How long the check of Codex's sandbox may take (codex-sandbox.ts). Left out: SANDBOX_PROBE_MS. Tests make it short. */
  sandboxProbeMs?: number;
  /** The MCP servers' tokens, by key. Every value is already a secret the log removes. */
  mcpTokens: Readonly<Record<string, string>>;
  /** The task must have ended by this time (epoch milliseconds). */
  deadlineAt: number;
  now(): number;
  stopRequested(): boolean;
}

/** The task's run id from the worker's environment: AUTOPILOT_RUN_ID when it is 12 hex digits, else empty. */
export function taskRunId(env: Readonly<Record<string, string | undefined>>): string {
  const id = env.AUTOPILOT_RUN_ID ?? "";
  return /^[0-9a-f]{12}$/.test(id) ? id : "";
}

export type TaskMode = (ctx: TaskContext) => Promise<number>;

export const MODES: Readonly<Record<TaskClaimsKind, TaskMode>> = {
  draft: runDraft,
  review: runReview,
  explain: runExplain,
  conflicts: runConflicts,
  "mcp-test": runToolTest,
  scan: runScan,
  advisories: runAdvisories,
  "connector-test": runCredentialTest,
  "skill-reading": runSkillReading,
  "plan-read": runPlanRead,
  "runner-check": runnerCheckMode,
  "model-check": runModelCheck,
  "queue-order": runQueueOrder,
};

/**
 * The kinds of task that run Claude Code, besides a coding or planning run ("run"). Their
 * sign-in is decided before anything else (decideSignIn); the others never check it. A test
 * fails when a mode reaches `signIn()` and is not on this list.
 */
export const CLAUDE_KINDS: readonly TaskClaimsKind[] = ["draft", "explain", "conflicts", "connector-test", "plan-read", "model-check", "queue-order"];

/** Whether a kind of task, "run" included, runs Claude Code. */
export function runsClaude(kind: string): boolean {
  return kind === "run" || (CLAUDE_KINDS as readonly string[]).includes(kind);
}

/** Why a task that runs Claude Code did not start, when the worker was given no Claude token. */
export const NO_CLAUDE_TOKEN = "No Claude token is saved yet, so Claude Code could not run. Add it in Settings, Connectors.";

/**
 * Whether a kind of task cannot start without a Claude token: a run, and every kind that runs
 * Claude Code but the test of Claude and Codex, which says on its own result that there is none,
 * and still tries Codex. The others (Codex's review, Security's scan and data, a tool's test, the
 * read of a skill) go ahead without one: a fresh install starts some before its token is saved.
 */
export function needsClaudeToken(kind: string): boolean {
  return runsClaude(kind) && kind !== "connector-test";
}

/**
 * Decides how the task's Claude Code signs in, before the task does anything else: before a
 * repository is cloned, kept files are brought back or anything runs as the agent. Code from the
 * repository runs as the agent's user, as the check's Claude Code does; decided later, such a
 * process could stop the check and so force the old way, with the real token then in its reach.
 * Once made, the choice holds for the whole task. A kind that is not listed gets no sign-in at
 * all: one asked for later, by a mode that should have been listed, is refused, not decided late.
 * Nor does a task given no token: it has nothing to sign in with, and checks nothing.
 */
export async function decideSignIn(kind: string, claude: Pick<ClaudeAccess, "signIn" | "none" | "hasToken">): Promise<void> {
  if (runsClaude(kind) && claude.hasToken) await claude.signIn();
  else claude.none(kind);
}

/**
 * Runs a task's mode. A mode that fails in an unexpected way still ends: the screen hears a
 * failed end, and the control function a failed result, so nothing waits on a task that is
 * gone. Both are best effort: the worker is on its way out.
 */
export async function runTaskMode(mode: TaskMode, given: TaskContext): Promise<number> {
  const ctx: TaskContext = { ...given, control: withRelayFact(given.control, given.claude) };
  try {
    return await mode(ctx);
  } catch (error) {
    const why = error instanceof Error ? error.message : "unknown error";
    const summary = `The task failed in an unexpected way: ${ctx.log.cleanTail(why, 600)}`;
    ctx.log.step(summary);
    ctx.events.emit({ kind: "end", title: "The task failed", note: summary, status: "failed", bad: true, doing: "" });
    await ctx.control.result({ status: "failed", summary }).catch(() => undefined);
    return 1;
  }
}

/** What a mode that is not built yet does: it says so, on the screen and to the control function. */
export async function notBuiltYet(ctx: TaskContext, what: string): Promise<number> {
  const summary = `${what} is not built yet.`;
  ctx.log.step(summary);
  ctx.events.emit({ kind: "end", title: summary, status: "failed", bad: true, doing: "" });
  await ctx.control.result({ status: "failed", summary }).catch(() => undefined);
  return 1;
}

/**
 * The task's control, whose result also says whether its Claude Code used the relay
 * (claude-access.ts), once it has run: whatever the mode sends, the fact is added.
 */
function withRelayFact(control: TaskContext["control"], claude: ClaudeAccess): TaskContext["control"] {
  const told: TaskContext["control"] = Object.create(control);
  told.result = (result: unknown) => {
    const fact = claude?.fact();
    const sent = fact !== undefined && typeof result === "object" && result !== null && !Array.isArray(result) ? { ...result, claudeRelay: fact } : result;
    return control.result(sent);
  };
  return told;
}
