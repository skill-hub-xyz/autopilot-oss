import path from "node:path";
import { CLAUDE_PLAN_ENV, TASK_KINDS, isRecord, suiteOf, trustHandedClaudeModels, type ClaudePlan, type TaskClaimsKind } from "@autopilot/core";
import { GitHubRepo } from "@autopilot/connectors/github";
import { claudeChoiceOf } from "./claude";
import { ClaudeAccess, claudeCheck } from "./claude-access";
import { claudeTokenOf, type GivenToken } from "./claude-token";
import { askClaudeToken, controlClient, isControlUrl, taskControlClient } from "./control";
import { runRunnerCheck } from "./modes/runner-check";
import { NO_EVENTS, RunEvents } from "./emit";
import { exec, killRunning } from "./exec";
import { libraryDirOf } from "./library";
import { RunLog } from "./log";
import { MODES, NO_CLAUDE_TOKEN, decideSignIn, needsClaudeToken, runTaskMode, taskRunId } from "./modes";
import { postgresSetup } from "./postgres";
import { STOP_BUDGET_MS, runWorker, type Identity, type RunnerContext } from "./runner";
import type { ScannerIdentity } from "./security/scanner";
import { sharedDirOf } from "./steps/shared";
import { makeWorkDir } from "./workdir";

/**
 * The container's entry point. ECS starts it with the worker secret's two values in the
 * environment, and the control function adds the run's token and its own address, and whose
 * Claude plan the run uses. For a person's own token, the worker asks the control function for it
 * with the run's token, once, at the start, and keeps it in memory only (claude-token.ts).
 *
 * Exit status: 0 when the run ended with a result that is not a failure, 1 when it failed
 * or ran out of time, 2 when it was not started by Autopilot at all.
 */

const SECRET_NAMES = [
  "AUTOPILOT_RUN_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_API_KEY",
  "AUTOPILOT_MCP_TOKENS",
];

const RUN_ID = /^[0-9a-f]{12}$/;

/**
 * The MCP servers' tokens: one JSON object in the worker's environment, a token for each key.
 * Anything else counts as none.
 */
function mcpTokensOf(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
}
const CHILD_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

function identity(env: NodeJS.ProcessEnv, name: "AGENT" | "REVIEWER" | "SCANNER"): Identity | null {
  const uid = Number.parseInt(env[`AUTOPILOT_${name}_UID`] ?? "", 10);
  const gid = Number.parseInt(env[`AUTOPILOT_${name}_GID`] ?? "", 10);
  const home = env[`AUTOPILOT_${name}_HOME`];
  if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(gid) || gid <= 0 || !home) return null;
  return { uid, gid, home };
}

async function main(): Promise<number> {
  // Every model the control function hands this task is Claude's, whether or not this build knows
  // it: one an admin added in Settings, Models gets its reviews, and settings naming it are read
  // whole (core's claude.ts). For every mode and every step, so before anything else.
  trustHandedClaudeModels();
  const env = process.env;
  const runToken = env.AUTOPILOT_RUN_TOKEN ?? "";
  const controlUrl = (env.AUTOPILOT_CONTROL_URL ?? "").replace(/\/+$/, "");
  // Whose Claude token the task uses: the shared one, or the person's own, asked for below.
  const given: GivenToken = { shared: env.CLAUDE_CODE_OAUTH_TOKEN ?? "", plan: env[CLAUDE_PLAN_ENV] };
  const codexKey = env.CODEX_API_KEY || undefined;
  const agent = identity(env, "AGENT");
  const reviewer = identity(env, "REVIEWER");
  // The scanners' own user. An image without it runs everything else as before, and scans nothing.
  const scannerUser = identity(env, "SCANNER");
  // With the image's launcher that cuts the scanners off from the network, where it has one (security/scanner.ts).
  const scanner: ScannerIdentity | undefined = scannerUser ? { ...scannerUser, ...(env.AUTOPILOT_SCANNER_NO_NETWORK ? { noNetwork: env.AUTOPILOT_SCANNER_NO_NETWORK } : {}) } : undefined;
  // A coding or planning run has no time limit: it goes on until its work is done, Claude needs
  // the person, or the person stops it (docs/sessions.md). A task that belongs to no ticket, a
  // draft say, is given its minutes.
  const minutes = Number.parseInt(env.AUTOPILOT_DEADLINE_MINUTES ?? "", 10);
  const deadlineAt = minutes > 0 ? Date.now() + minutes * 60_000 : Number.POSITIVE_INFINITY;
  const mcpTokens = mcpTokensOf(env.AUTOPILOT_MCP_TOKENS);
  const runId = env.AUTOPILOT_RUN_ID ?? "";
  // A coding or planning run sets none. A task that belongs to no ticket names its kind.
  const kind = env.AUTOPILOT_TASK_KIND ?? "run";

  // From here on nothing this process starts can inherit a credential by accident: every
  // program gets an environment written out for it.
  for (const name of SECRET_NAMES) delete process.env[name];

  const log = new RunLog();
  log.addSecret(runToken);
  log.addSecret(given.shared);
  log.addSecret(codexKey);
  for (const token of Object.values(mcpTokens)) log.addSecret(token);
  // The live run screen reads these from the task's log stream, by the run's id.
  const events = RUN_ID.test(runId) ? new RunEvents(runId, log) : NO_EVENTS;

  // The run token goes only to an address shaped like a Lambda function URL.
  if (!runToken || !isControlUrl(controlUrl)) {
    log.step("Not started by Autopilot: no run token, or no usable control address. Nothing to do.");
    return 2;
  }
  if (kind !== "run" && !(TASK_KINDS as readonly string[]).includes(kind)) {
    log.step(`Not a kind of task this worker knows: ${log.clean(kind).slice(0, 40)}. Nothing to do.`);
    return 2;
  }
  // When the task was told to stop. From then on, everything has to end by the stop's deadline:
  // ECS kills the task soon after (see STOP_BUDGET_MS). The control function's calls too.
  let stoppedAt: number | null = null;
  const stopDeadline = () => (stoppedAt === null ? null : stoppedAt + STOP_BUDGET_MS);
  const stopped = new AbortController();
  // Aborted at the deadline itself: a call to the control function under way then ends there.
  // A task that belongs to no ticket calls it the same way (see below).
  const deadline = new AbortController();
  // Test the runner: before any sign-in, so that an install with no Claude token saved yet can test it.
  if (kind === "runner-check") {
    return await runRunnerCheck({
      control: taskControlClient(controlUrl, runToken, { deadline: deadline.signal }),
      log,
      env,
      claudeTokenGiven: given.shared !== "",
      path: CHILD_PATH,
      usersReady: process.getuid?.() === 0 && agent !== null && reviewer !== null,
    });
  }
  // Whose Claude plan the task uses goes with its result and its readings, once known (below).
  const bound: { until: () => number | null; deadline: AbortSignal; claudePlan: ClaudePlan | null } = { until: stopDeadline, deadline: deadline.signal, claudePlan: null };
  const control = controlClient(controlUrl, runToken, bound);

  const refuse = async (said: string): Promise<number> => {
    // The text may quote an error. It leaves here without credentials, like everything else.
    const summary = log.cleanTail(said, 600);
    log.step(summary);
    await control.result({ status: "failed", summary }).catch(() => undefined);
    return 1;
  };
  // The person's own token, when the run uses their plan: asked for with the run's token, which
  // reaches that person's token and no other. Kept in this process only, as the shared one is.
  const read = await claudeTokenOf(given, () => askClaudeToken(controlUrl, runToken, bound));
  bound.claudePlan = read.plan;
  if (!read.ok) {
    // A test of the person's token says why, as a test does, rather than ending without a word.
    if (kind === "connector-test") {
      log.step(read.why);
      await taskControlClient(controlUrl, runToken, bound).result({ claude: { ok: false, detail: read.why }, codex: null }).catch(() => undefined);
      return 1;
    }
    return refuse(read.why);
  }
  const claudeToken = read.token;
  log.addSecret(claudeToken);
  if (read.own) log.step("Claude Code uses the Claude token of the person whose run this is");
  // Only a task that runs Claude Code needs its token. The test of Claude and Codex goes on, and
  // says on its result that there is none.
  if (!claudeToken && needsClaudeToken(kind)) return refuse(NO_CLAUDE_TOKEN);
  // Claude Code must never run as root: the separate users are what keeps the tokens from it.
  if (process.getuid?.() !== 0 || !agent || !reviewer) {
    return refuse("The worker image is not set up with its separate users, so nothing was run.");
  }

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (stoppedAt === null) {
        stoppedAt = Date.now();
        log.step(`The task was told to stop (${signal})`);
        // ECS kills the task about 30 seconds after asking it to stop. Whatever ignores the
        // polite signal is killed after five, so the runner still gets to report.
        setTimeout(() => killRunning("SIGKILL"), 5_000).unref();
        setTimeout(() => deadline.abort(), STOP_BUDGET_MS).unref();
        stopped.abort();
      }
      killRunning("SIGTERM");
    });
  }
  const stopping = () => stoppedAt !== null;
  const claude = claudeChoiceOf(env);
  log.step(`Claude Code works with ${claude.model}, at ${claude.effort} effort${claude.skill ? `, with ${claude.skill.startsWith("ap-") ? `the skill ${claude.skill}` : "a skill"} picked` : ""}.`);

  const reason = (error: unknown) => (error instanceof Error ? error.message : "unknown error");
  let workDir: string;
  try {
    workDir = await makeWorkDir(env);
  } catch (error) {
    return refuse(`The worker could not create its working folder: ${reason(error)}`);
  }

  // How the task's Claude Code signs in: through the relay that keeps the real token in this
  // process, checked before its first call (claude-access.ts). The upstream is the Claude API's
  // own address, a constant: nothing here sets another.
  const access = ClaudeAccess.relayed({
    token: claudeToken,
    check: claudeCheck(exec, { command: ["claude"], path: CHILD_PATH, agent }),
    log,
    events,
  });
  const runTask = async (claudeAccess: ClaudeAccess): Promise<number> => {
  if (kind !== "run") {
    // A mode that throws still ends on the screen and reports: see runTaskMode.
    return await runTaskMode(MODES[kind as TaskClaimsKind], {
      control: taskControlClient(controlUrl, runToken, bound),
      exec,
      log,
      events,
      workDir,
      runId: taskRunId({ AUTOPILOT_RUN_ID: runId }),
      home: "/root",
      path: CHILD_PATH,
      agent,
      reviewer,
      scanner,
      claudeCommand: ["claude"],
      codexCommand: ["codex"],
      claude: claudeAccess,
      codexKey,
      claudeModel: claude.model,
      claudeEffort: claude.effort,
      codexModel: env.AUTOPILOT_CODEX_MODEL || undefined,
      mcpTokens,
      deadlineAt,
      now: () => Date.now(),
      stopRequested: stopping,
    });
  }

  const ctx: RunnerContext = {
    control,
    events,
    mcpTokens,
    openPull: ({ token, owner, name, ...pull }) => new GitHubRepo(token, owner, name).openPull(pull),
    findPull: ({ token, owner, name, head }) => new GitHubRepo(token, owner, name).findPull(head),
    exec,
    log,
    workDir,
    home: "/root",
    path: CHILD_PATH,
    agent,
    reviewer,
    scanner,
    claudeCommand: ["claude"],
    codexCommand: ["codex"],
    claude: claudeAccess,
    codexKey,
    scrubEnv: env.AUTOPILOT_CLAUDE_ENV_SCRUB === "1",
    // The image's browser, for a web run's agent: see steps/screenshots.ts.
    browser: env.AUTOPILOT_BROWSER || undefined,
    claudeModel: claude.model,
    claudeEffort: claude.effort,
    claudeSkill: claude.skill,
    codexModel: env.AUTOPILOT_CODEX_MODEL || undefined,
    // Autopilot's own skills, in the image (library.ts). Nothing reads them yet.
    skillsDir: libraryDirOf(env),
    deadlineAt,
    now: () => Date.now(),
    stopRequested: stopping,
    stopDeadline,
    stopSignal: stopped.signal,
    // The shared disk, when the task mounts one: Claude's work is saved there as it goes.
    sharedDir: sharedDirOf(env),
    // Each repository's whole test suite, from the registry, and Postgres for those that need it.
    testSuite: suiteOf,
    postgres: postgresSetup(env) ?? undefined,
  };

  try {
    const result = await runWorker(ctx);
    return result.status === "failed" || result.status === "timed_out" ? 1 : 0;
  } catch (error) {
    // runWorker reports its own failures. This is for a fault in the runner itself.
    return refuse(`The worker failed in an unexpected way: ${reason(error)}`);
  }
  };
  try {
    // Decided first, before anything of the repository is fetched or run as the agent.
    await decideSignIn(kind, access);
    return await runTask(access);
  } finally {
    await access.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`worker: ${error instanceof Error ? error.message : "failed"}\n`);
    process.exit(1);
  },
);
