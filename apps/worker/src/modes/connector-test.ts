import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { CLAUDE_ANSWERED, DEFAULT_CLAUDE, isRecord } from "@autopilot/core";
import { READ_TOOLS, claudeEnv, runClaude } from "../claude";
import { runCodex } from "../codex";
import { UsageTally, withUsage } from "../usage";
import type { UsageStep } from "@autopilot/core";
import type { TaskContext } from "./index";
import { handOver, stopUser } from "./kit";

/**
 * Claude's token and Codex's key, tried as runs use them: Settings, Connectors starts this task
 * after one of them changed. ECS gives a task the worker secret's values as they are when it
 * starts, so this is the only true test of a new value. Each is asked for one word, from an empty
 * folder, by the user it runs as in a run. What each said goes back to the control function,
 * cleaned of every secret the worker holds: when one fails, its own reason.
 */

const WORD = "ready";
const PROMPT = `Reply with the single word "${WORD}" and nothing else.`;
const EACH_MS = 3 * 60_000;
/** Kept back from the task's deadline to hand the result in and end. */
const RESERVE_MS = 30_000;
const LEAST_MS = 1_000;
const DETAIL_MAX = 600;

/**
 * How long one of them may take: at most three minutes, and never more than its share of what
 * is left, so one that hangs still leaves the other its turn and the result time to go back.
 */
function budget(ctx: TaskContext, left: number): number {
  return Math.min(EACH_MS, Math.floor((ctx.deadlineAt - ctx.now() - RESERVE_MS) / left));
}

export interface Tried {
  ok: boolean;
  detail: string;
}

const answerSchema = { type: "object", properties: { word: { type: "string" } }, required: ["word"], additionalProperties: false };

/** How Claude is asked: on which model and effort, and as which step of the usage it hands in. */
export interface AskClaude {
  step: UsageStep;
  model: string;
  effort: string;
}

/**
 * The test's way: on the model a run starts on by default, at low effort, so a pass means this
 * sign-in can use it, and a plan that cannot (an Enterprise plan with the model not turned on)
 * fails with the API's own reason. The read of the plan's limits asks on Haiku (plan-read.ts).
 */
const TEST_ASK: AskClaude = { step: "connector_test", model: DEFAULT_CLAUDE.model, effort: "low" };

export async function tryClaude(ctx: TaskContext, folder: string, usage: UsageTally, ask: AskClaude = TEST_ASK): Promise<Tried> {
  if (!ctx.claude.hasToken) return { ok: false, detail: "No Claude token is saved yet." };
  const timeoutMs = budget(ctx, 2);
  if (timeoutMs < LEAST_MS) return { ok: false, detail: "No time was left to ask Claude." };
  await handOver(ctx, folder, ctx.agent);
  try {
    const outcome = await runClaude(
      ctx.exec,
      {
        command: ctx.claudeCommand,
        cwd: folder,
        uid: ctx.agent.uid,
        gid: ctx.agent.gid,
        env: claudeEnv({ home: ctx.agent.home, path: ctx.path, signIn: await ctx.claude.signIn() }),
        usage: { tally: usage, step: ask.step },
        prompt: PROMPT,
        timeoutMs,
        log: ctx.log,
        model: ask.model,
        effort: ask.effort,
      },
      {
        schema: answerSchema,
        tools: READ_TOOLS,
        read: (value) => (isRecord(value) && typeof value.word === "string" ? value.word : undefined),
        missing: "Claude answered, but not with the word it was asked for.",
      },
    );
    if (!outcome.ok) return { ok: false, detail: ctx.log.cleanTail(outcome.reason, DETAIL_MAX) };
    // The kind it found, by the credential's shape: Claude Code itself cannot tell behind the relay.
    return { ok: true, detail: CLAUDE_ANSWERED[ctx.claude.kind ?? "unknown"] };
  } finally {
    await stopUser(ctx, ctx.agent);
  }
}

async function tryCodex(ctx: TaskContext, folder: string, usage: UsageTally): Promise<Tried> {
  if (!ctx.codexKey) return { ok: false, detail: "No Codex key is saved yet." };
  const timeoutMs = budget(ctx, 1);
  if (timeoutMs < LEAST_MS) return { ok: false, detail: "No time was left to ask Codex." };
  await handOver(ctx, folder, ctx.reviewer);
  try {
    const said = await runCodex(ctx.exec, {
      command: ctx.codexCommand,
      apiKey: ctx.codexKey,
      cwd: folder,
      home: ctx.reviewer.home,
      path: ctx.path,
      uid: ctx.reviewer.uid,
      gid: ctx.reviewer.gid,
      prompt: PROMPT,
      timeoutMs,
      log: ctx.log,
      usage: { tally: usage, step: "connector_test" },
    });
    if (!said.ran) return { ok: false, detail: ctx.log.cleanTail(said.reason, DETAIL_MAX) };
    return { ok: true, detail: "Codex answered with the key this worker was given." };
  } finally {
    await stopUser(ctx, ctx.reviewer);
  }
}

export async function runCredentialTest(ctx: TaskContext): Promise<number> {
  const { log, events } = ctx;
  events.emit({ kind: "run", title: "Started the test of Claude and Codex", doing: "Asking Claude for one word" });
  await ctx.control.input();
  await chmod(ctx.workDir, 0o755);
  const claudeDir = path.join(ctx.workDir, "claude");
  const codexDir = path.join(ctx.workDir, "codex");
  await mkdir(claudeDir, { mode: 0o755 });
  await mkdir(codexDir, { mode: 0o755 });

  // What the two used, handed in with the result: added up as the other runs' (usage.ts).
  const usage = new UsageTally();
  const claude = await tryClaude(ctx, claudeDir, usage).catch((error: unknown) => failed(ctx, error));
  log.step(`Claude: ${claude.ok ? "worked" : claude.detail}`);
  events.emit({ kind: "run", title: claude.ok ? "Claude answered" : "Claude failed", doing: "Asking Codex for one word" });
  const codex = await tryCodex(ctx, codexDir, usage).catch((error: unknown) => failed(ctx, error));
  log.step(`Codex: ${codex.ok ? "worked" : codex.detail}`);

  await ctx.control.result(withUsage({ claude, codex }, usage));
  const ok = claude.ok && codex.ok;
  events.emit({
    kind: "end",
    title: ok ? "Claude and Codex both work" : "The test failed",
    ...(ok ? {} : { note: [claude.ok ? null : `Claude: ${claude.detail}`, codex.ok ? null : `Codex: ${codex.detail}`].filter(Boolean).join(" ") }),
    status: ok ? "done" : "failed",
    ...(ok ? {} : { bad: true }),
    doing: "",
  });
  return ok ? 0 : 1;
}

export function failed(ctx: TaskContext, error: unknown): Tried {
  return { ok: false, detail: ctx.log.cleanTail(error instanceof Error ? error.message : "unknown error", DETAIL_MAX) };
}
