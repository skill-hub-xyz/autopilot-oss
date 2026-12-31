import {
  DEFAULT_CLAUDE,
  HISTORY_LIMITS,
  head,
  isClaudeEffort,
  isModelId,
  isRecord,
  isSkillName,
  keepReading,
  limitReadingOf,
  apiKeySourceKind,
  type ClaudeChoice,
  type LimitReading,
  type SignInKind,
} from "@autopilot/core";
import type { ClaudeSignIn } from "./claude-access";
import { NO_EVENTS, type Events } from "./emit";
import { ClaudeStream } from "./events/claude-stream";
import type { Transcript } from "./events/transcript";
import type { Exec, ExecHandle } from "./exec";
import type { DatabaseFacts } from "./facts";
import { CARRY_ON, LIMIT_TEXT, carryOnAt, type PlanLimit } from "./limits";
import type { RunLog } from "./log";
import { REPORT_SCHEMA, type AgentReport } from "./prompt";
import { StreamTokens, readModelUsage, readTokens, type ModelReport, type UsageTally } from "./usage";
import type { UsageStep, UsageTokens } from "@autopilot/core";

/**
 * How the worker runs Claude Code. Checked against the docs and the CLI's own help for the
 * pinned version (docs/claude-code-headless.md has the sources).
 *
 * - `-p` with the prompt on standard input. The output is streamed, one JSON message per
 *   line (`stream-json`, which needs `--verbose` in this mode): the live run screen shows each
 *   step as it happens, and the last line is the result, as `json` would have printed it.
 * - A call that would need approval is refused, never asked. Two flags say so:
 *   `--permission-mode dontAsk`, and `--permission-prompts none` for the case where Claude
 *   Code falls back to its default mode (it does when the credential scrub is on).
 * - An explicit allowlist, but for a run that only reads (see READ_TOOLS). The image also
 *   ships managed settings with the deny rules, where a repository cannot override them.
 * - `--setting-sources user`: the repository's own Claude settings are not loaded, so its
 *   hooks and environment overrides do not run. A `-p` session shows no trust dialog and
 *   would otherwise run them.
 * - `--strict-mcp-config` with no config: no MCP server from the repository is started.
 * - Never `--bare`: bare mode does not read the subscription token.
 *
 * A coding run is a session (docs/sessions.md): its prompt goes in as the first message of
 * `--input-format stream-json`, and standard input stays open for the person's messages until
 * the result. It may use the repository's skills (Skill), and loads Autopilot's own tools with
 * ToolSearch, as Claude Code defers MCP tools. Claude Code's own ways to ask or to stop for a
 * plan are refused: the session asks through Autopilot's tools.
 *
 * `dirs` are folders outside the one Claude Code starts in that its file tools may use, as in
 * it: the folder of a web run's screenshots, so that it can look at them with Read. A read
 * outside the working folders would need approval, and with prompts off it is refused (tried
 * with 2.1.336 in the worker image: docs/claude-code-headless.md).
 */
/**
 * The model and effort a run's Claude Code uses: what the control function passed for the
 * ticket (AUTOPILOT_CLAUDE_MODEL and AUTOPILOT_CLAUDE_EFFORT): the model by its shape (any id a
 * lab gives one, core's isModelId), the effort against Claude Code's levels. The task was started
 * with it, so an earlier model (Opus 5.5), or one added in Settings, Models, runs as it is:
 * the control function has settled it, and the task, its input and its start note agree on it.
 * Anything else, or nothing, is the default: Opus 5.6 at max. And the repository's skill the
 * runs load first (AUTOPILOT_CLAUDE_SKILL), when one was picked.
 */
export function claudeChoiceOf(env: Readonly<Record<string, string | undefined>>): ClaudeChoice {
  const model = env.AUTOPILOT_CLAUDE_MODEL;
  const effort = env.AUTOPILOT_CLAUDE_EFFORT;
  const skill = env.AUTOPILOT_CLAUDE_SKILL;
  return {
    // Any model's id, whether or not this build knows it: one added in Settings, Models after this
    // image was built runs by its own id. Only an id of another shape is the default.
    model: isModelId(model) ? model : DEFAULT_CLAUDE.model,
    effort: isClaudeEffort(effort) ? effort : DEFAULT_CLAUDE.effort,
    ...(isSkillName(skill) ? { skill } : {}),
  };
}

export function claudeArgs(
  options: {
    model?: string;
    /** Claude Code's effort level, such as "max". */
    effort?: string;
    schema?: object;
    tools?: readonly string[];
    session?: boolean;
    dirs?: readonly string[];
    /** Folders its file tools may read but not change: see readOnlyDirs in ClaudeRun. */
    readOnlyDirs?: readonly string[];
    /**
     * The session's id in Claude Code, so that its session file can be kept and picked up by
     * the ticket's next run (steps/resume.ts). With `resume`, Claude Code picks up that saved
     * session instead of starting one. Left out, Claude Code keeps no session file.
     */
    sessionId?: string;
    resume?: boolean;
  } = {},
): string[] {
  const tools = options.tools ?? ALLOWED_TOOLS;
  const session = options.session === true;
  const readsOnly =
    !session && tools.length > 0 && tools.every((tool) => (READ_TOOLS as readonly string[]).includes(tool));
  const allowed = session ? [...tools, ...SESSION_ALLOWED] : [...tools];
  const readOnly = (options.readOnlyDirs ?? []).filter((dir) => READ_ONLY_DIR.test(dir));
  const denied = [
    ...DENIED_TOOLS,
    ...(readsOnly ? READ_DENIED : []),
    ...(session ? SESSION_DENIED : []),
    // An Edit rule covers every tool that changes a file, Write included.
    ...readOnly.map((dir) => `Edit(/${dir}/**)`),
  ];
  const args = [
    "-p",
    ...(session ? ["--input-format", "stream-json"] : []),
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    ...(readsOnly ? [] : ["--allowedTools", allowed.join(",")]),
    "--disallowedTools",
    denied.join(","),
    "--setting-sources",
    "user",
    "--strict-mcp-config",
    ...(options.sessionId === undefined
      ? ["--no-session-persistence"]
      : [options.resume ? "--resume" : "--session-id", options.sessionId]),
    // One flag for each folder: the flag takes several, and must not take what follows.
    ...[...(options.dirs ?? []), ...readOnly].flatMap((dir) => ["--add-dir", dir]),
    "--json-schema",
    JSON.stringify(options.schema ?? REPORT_SCHEMA),
  ];
  if (readsOnly) args.push("--tools", tools.join(","), "--restricted");
  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--effort", options.effort);
  return args;
}

/**
 * The agent may run commands, edit files and create them. That is wide on purpose: what
 * contains it is not this list but where it runs. It is an unprivileged user in a throwaway
 * container, it holds no GitHub or AWS credential, and nothing it writes reaches GitHub except
 * as a diff that the runner checks. The deny list is repeated in the image's managed settings.
 *
 * Write is the tool that creates a file (Edit changes one that exists). In dontAsk mode a tool
 * that is not listed is refused: without it, a ticket that needs a new file, a test file say,
 * cannot be done (ENG-630, 2.1.336).
 */
export const ALLOWED_TOOLS = ["Bash", "Edit", "Write"] as const;
export const DENIED_TOOLS = ["WebFetch", "WebSearch"] as const;
/**
 * What a session adds: the repository's skills and Autopilot's own, which the worker copies into
 * the agent's ~/.claude/skills (skills.ts), and ToolSearch, which loads a deferred MCP tool such as the ask
 * tool. ToolSearch needed no rule where it was tried (2.1.337); the rule costs nothing.
 */
export const SESSION_ALLOWED = ["Skill", "ToolSearch"] as const;
/** Claude Code's own ways to ask the person or to stop for a plan. A session asks through Autopilot's tools. */
export const SESSION_DENIED = ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"] as const;
/**
 * A planning run reads and searches. It is given no tool that edits a file. It can still
 * write through a command, and that is harmless: its copies are thrown away with the task.
 */
export const PLAN_TOOLS = ["Bash"] as const;

/**
 * The tools that only read files. A run given these and nothing else, a ticket draft, runs no
 * command at all, so nothing it does can read Claude Code's environment, where the Claude token
 * is. `--tools` leaves it no other tool, Bash included. `--restricted` keeps the three inside
 * the folder Claude Code starts in, links included, and `READ_DENIED` refuses /proc on top:
 * /proc/self/environ would show the token. Such a run gets no allowlist: a read inside the
 * folder needs no approval, and with prompts off anything that would is refused, while an
 * allow rule would approve a read anywhere. Tried with 2.1.336 against a stand-in for the API,
 * on macOS and in the worker image (docs/claude-code-headless.md).
 */
export const READ_TOOLS = ["Read", "Grep", "Glob"] as const;
export const READ_DENIED = ["Read(//proc/**)"] as const;

/**
 * A folder Claude Code may read without asking but not change: an absolute path of plain
 * characters, so that it stands in a permission rule as it is (`//path`, from the filesystem's
 * root, in Claude Code's own syntax).
 */
const READ_ONLY_DIR = /^\/[A-Za-z0-9._/-]+$/;

/** The run's throwaway database for the repository's tests (postgres.ts). Test data only: it holds no real credential. */
export interface TestDatabase {
  /** TEST_DATABASE_URL: its address, as the tests read it. */
  url: string;
  /**
   * GOFLAGS: go test's -exec, so that each package's tests get a copy of the database of their
   * own, as in Autopilot's own runs of the suite (see ownDatabaseFlags in steps/tests.ts). Left
   * out, they all share the one database.
   */
  goFlags?: string;
  /** What Claude is told of it on the page of facts (facts.ts). Not passed to its environment. */
  about?: DatabaseFacts;
}

/**
 * Claude Code's environment, and the agent's: the only place a Claude Code call gets one.
 *
 * Its sign-in comes from the task's ClaudeAccess (claude-access.ts), and from nowhere else: no
 * token can be given here as text. Normally that is the relay's address and a token made up for
 * the task: the real token stays in the runner, which adds it as the relay passes each request
 * on, so a command the agent runs finds no real token in its environment, in Claude Code's, or in
 * any file. Only when the task's check shows the relay does not work is it the real token, as
 * before the relay, and the run says so. Left out, as for the agent's own test commands, Claude
 * Code is given no sign-in at all.
 *
 * Why the relay and not Claude Code's own credential scrub: see `scrub`.
 */
export function claudeEnv(options: {
  home: string;
  path: string;
  /** The sign-in the task's ClaudeAccess gives. Left out: none. */
  signIn?: ClaudeSignIn;
  /**
   * Claude Code's credential scrub (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB). Off by default.
   * On Linux the scrub makes Claude Code run every command in its own sandbox. Claude Code
   * says so itself: "bubblewrap is required for subprocess env scrubbing and isolation".
   * Bubblewrap must create user namespaces, and a container on Fargate may not (checked in
   * the worker image under Docker's default limits: it is refused). So with the scrub on,
   * the agent could run no command at all. The relay (claude-relay.ts) replaces it: the token
   * a command could read from Claude Code's environment is a made-up one, of use only through
   * the relay while the task lasts (docs/how-it-works.md).
   */
  scrub?: boolean;
  /**
   * How long one MCP tool call may take (MCP_TOOL_TIMEOUT). A session's ask waits for the
   * person; without this, Claude Code ends an MCP call that sends no progress after 60 seconds.
   */
  toolTimeoutMs?: number;
  /**
   * A web run's browser: the folder of the image that holds Playwright and its Chromium, and
   * the one the agent saves its screenshots in (see browser/cli.ts and screenshots.ts). Left
   * out, the commands it runs find no browser.
   */
  browser?: { dir: string; screenshots: string };
  /** The run's database for the repository's tests: see TestDatabase. */
  testDatabase?: TestDatabase;
}): Record<string, string> {
  const { browser, testDatabase, signIn } = options;
  const env: Record<string, string> = {
    ...(options.toolTimeoutMs === undefined ? {} : { MCP_TOOL_TIMEOUT: String(Math.round(options.toolTimeoutMs)) }),
    ...(browser === undefined
      ? {}
      : {
          AUTOPILOT_SCREENSHOTS: browser.screenshots,
          PLAYWRIGHT_BROWSERS_PATH: `${browser.dir}/browsers`,
          // So that any script of the agent's loads the image's Playwright: require("playwright").
          NODE_PATH: `${browser.dir}/node_modules`,
        }),
    ...(testDatabase === undefined ? {} : { TEST_DATABASE_URL: testDatabase.url }),
    ...(testDatabase?.goFlags ? { GOFLAGS: testDatabase.goFlags } : {}),
    PATH: options.path,
    HOME: options.home,
    USER: "agent",
    LOGNAME: "agent",
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    TERM: "dumb",
    CI: "true",
    // The sign-in: the relay's made-up token and its address, or the real credential the old way.
    ...(signIn === undefined ? {} : signInEnv(signIn)),
    // The version is pinned in the image and changes only through a pull request.
    DISABLE_AUTOUPDATER: "1",
    DISABLE_UPDATES: "1",
    // Since 2.1.341 `claude -p` may stop before continuing a session another sign-in started.
    // A run only ever continues its own session; its sign-in is the relay's token, made up anew
    // for each task (claude-access.ts), so the dialog would take each next run for another account.
    CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    // Said out loud either way: Claude Code turns the scrub on by itself in some places.
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: options.scrub ? "1" : "0",
    // Installs and builds outlast the default two minutes.
    BASH_DEFAULT_TIMEOUT_MS: "600000",
    BASH_MAX_TIMEOUT_MS: "1200000",
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
  };
  if (signIn !== undefined) SIGNED_IN.set(env, signIn);
  return env;
}

/**
 * How Claude Code is given its sign-in. Through the relay, the made-up token as a plan's token,
 * whatever the real credential is: the relay sends it on as the real one's kind needs
 * (claude-relay.ts). The old way, the real credential itself: a plan's token as
 * CLAUDE_CODE_OAUTH_TOKEN, an API key as ANTHROPIC_API_KEY, the only one of the two Claude Code
 * sends as a key. Never both: ANTHROPIC_API_KEY would win over the token.
 */
function signInEnv(signIn: ClaudeSignIn): Record<string, string> {
  if (signIn.baseUrl !== null) return { CLAUDE_CODE_OAUTH_TOKEN: signIn.token, ANTHROPIC_BASE_URL: signIn.baseUrl };
  return signIn.kind === "api_key" ? { ANTHROPIC_API_KEY: signIn.token } : { CLAUDE_CODE_OAUTH_TOKEN: signIn.token };
}

/** The sign-in each environment claudeEnv wrote out holds: read back as Claude Code says how it signed in (signedInAs). */
const SIGNED_IN = new WeakMap<Readonly<Record<string, string>>, ClaudeSignIn>();

/**
 * How a Claude Code call signed in, as Usage counts it (usage-status.ts): its init's
 * `apiKeySource`, except that "none", Claude Code's word for the token it was given, is that
 * sign-in's own kind. Through the relay Claude Code holds a made-up token whatever the real
 * credential is, so "none" says nothing of it: the kind is the real credential's, by its shape, as
 * Settings reads it. Without a sign-in claudeEnv gave, or of a shape of neither kind, Claude Code's word.
 */
export function signedInAs(source: unknown, env: Readonly<Record<string, string>>): SignInKind | null {
  const said = apiKeySourceKind(source);
  const given = SIGNED_IN.get(env)?.kind ?? null;
  return said === "subscription" && given !== null ? given : said;
}

export interface ClaudeResult {
  isError: boolean;
  subtype?: string;
  /** The final text. */
  text?: string;
  /** What came back in the shape the schema asked for, as it is. */
  structured?: unknown;
  /** The same, read as a coding run's report. Unset when it is not one. */
  report?: AgentReport;
  turns?: number;
  /** What it would cost at API prices: for a resumed session, the whole session so far (usage.ts). */
  costUsd?: number;
  /** Tokens and cost by model: for a resumed session, the whole session so far. */
  models?: Record<string, ModelReport>;
  /** The result's own tokens: the new part only. */
  tokens?: UsageTokens;
  /** The HTTP status when the model API refused the request, for example 401. */
  apiStatus?: number;
}

/**
 * Reads the result from what `claude -p` printed: the one object of `--output-format json`, or
 * the last line of `stream-json`, which is the same object. Null when it is neither.
 */
export function parseClaudeOutput(stdout: string): ClaudeResult | null {
  const candidates = [stdout.trim(), stdout.trim().split("\n").pop() ?? ""];
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    // One result object is expected. A list of messages is accepted too: its last result.
    const message = Array.isArray(parsed)
      ? [...parsed].reverse().find((m) => isRecord(m) && m.type === "result")
      : parsed;
    if (!isRecord(message)) continue;
    if (message.type !== "result" && message.result === undefined && message.subtype === undefined) {
      continue;
    }
    return {
      isError: message.is_error === true || String(message.subtype ?? "success") !== "success",
      subtype: typeof message.subtype === "string" ? message.subtype : undefined,
      text: typeof message.result === "string" ? message.result : undefined,
      structured: message.structured_output,
      report: parseReport(message.structured_output),
      turns: typeof message.num_turns === "number" ? message.num_turns : undefined,
      costUsd: typeof message.total_cost_usd === "number" ? message.total_cost_usd : undefined,
      models: readModelUsage(message.modelUsage),
      tokens: readTokens(message.usage),
      apiStatus: typeof message.api_error_status === "number" ? message.api_error_status : undefined,
    };
  }
  return null;
}

export function parseReport(value: unknown): AgentReport | undefined {
  if (!isRecord(value)) return undefined;
  const { outcome, summary, checks, questions, notes } = value;
  if (outcome !== "done" && outcome !== "needs_clarification" && outcome !== "cannot_do") {
    return undefined;
  }
  if (typeof summary !== "string" || typeof checks !== "string") return undefined;
  // The agent writes these. They are capped here, once, so nothing later has to handle a
  // megabyte of text.
  return {
    outcome,
    summary: head(summary, 20_000),
    checks: head(checks, 20_000),
    questions: Array.isArray(questions)
      ? questions
          .filter((q): q is string => typeof q === "string")
          .slice(0, 20)
          .map((q) => head(q, 1_000))
      : [],
    ...(typeof notes === "string" && notes.trim() !== "" ? { notes: head(notes.trim(), HISTORY_LIMITS.notes) } : {}),
  };
}

export type ClaudeOutcome<T = AgentReport> =
  | { ok: true; report: T }
  /**
   * `quiet`: stopped for printing nothing for QUIET_MS, as a hung command does. `limit`: it ended
   * at the Claude plan's usage limit, and when that resets (a step waits for it: steps/plan-limit.ts).
   */
  | { ok: false; timedOut: boolean; quiet?: true; limit?: PlanLimit; reason: string };

/**
 * How long Claude Code may print nothing before it is taken for stuck and stopped. Longer than
 * any one command may run (BASH_MAX_TIMEOUT_MS, 20 minutes), so a long build or test run is never
 * taken for it. Waiting on the person is not counted: the session pauses this clock too.
 */
export const QUIET_MS = 30 * 60_000;

export interface ClaudeRun {
  command: readonly string[];
  cwd: string;
  uid?: number;
  gid?: number;
  env: Record<string, string>;
  prompt: string;
  /** Claude Code's time limit. Infinity for a coding or planning run: they have none. */
  timeoutMs: number;
  /** How long it may print nothing before it is stopped as stuck. Default QUIET_MS. */
  quietMs?: number;
  /** How long after the plan's usage limit resets a session carries on (RESET_MARGIN_MS). Tests make it short. */
  limitMarginMs?: number;
  model?: string;
  /** Claude Code's effort level, such as "max". */
  effort?: string;
  log: RunLog;
  /**
   * What the live run screen shows. Claude Code's own steps (each file read, search, edit
   * and command) are translated into events from its streamed output: see ClaudeStream.
   */
  events?: Events;
  /** The now bar's words while Claude Code works and no step of its own says more. */
  doing?: string;
  /** Where Claude Code's whole stream is kept, to be uploaded at the end of the run. */
  transcript?: Transcript;
  /** A live session: see ClaudeSession. Left out, the prompt is all Claude Code is given. */
  session?: ClaudeSession;
  /** Folders besides cwd that its file tools may use: see claudeArgs. */
  dirs?: readonly string[];
  /**
   * Folders besides cwd that its file tools may read, without asking, and never change: the
   * repository's skills and Autopilot's in the agent's ~/.claude/skills, whose SKILL.md tells Claude to read the
   * files beside it. Claude Code's own terms (code.claude.com/docs/en/permissions, "Working
   * directories"): a folder given with --add-dir is read like the one it starts in, without a
   * prompt, by Read, Grep and Glob; an Edit deny rule for it refuses every tool that changes a
   * file, and a deny wins over the Edit and Write allowed elsewhere. Without it, every such read
   * was refused in dontAsk mode (fifteen times in twenty-six runs).
   */
  readOnlyDirs?: readonly string[];
  /** A session's id, and whether it picks up a kept one: see claudeArgs. */
  sessionId?: string;
  resume?: boolean;
  /**
   * What Autopilot has to tell a session besides, as it carries on after the plan's usage limit:
   * the default branch's new commits, brought into its copy meanwhile (steps/newest.ts). Asked
   * for once the limit has reset, before Claude Code is told to carry on, with its clocks still
   * stopped. Null: nothing to add.
   */
  carryOn?(): Promise<string | null>;
  /**
   * Where what the session used is recorded as it ends, however it ends, and for which step of
   * the run (usage.ts). Left out: nothing is recorded, as for a task that is no ticket's run.
   */
  usage?: { tally: UsageTally; step: UsageStep };
}

/**
 * A run that the person can talk to while it works (docs/sessions.md). Claude Code reads its
 * prompt as the first stream-json message, and its input stays open: the session writes the
 * person's messages to it, and stops Claude Code's clock while it waits on the person. When the
 * result comes, the input is closed, and Claude Code ends.
 */
export interface ClaudeSession {
  /** Claude Code has started: its input, and its clock. */
  started(handle: ExecHandle): void;
  /** Claude Code has given its result, or ended: nothing more goes to it. */
  ended(): void;
}

/** Where the plan's usage limit is said: the run's log and its page. */
type LimitTold = Pick<ClaudeRun, "log" | "events" | "doing">;

/**
 * What the log and the run's page say as Claude Code waits for the plan's usage limit to reset,
 * until `at` (epoch ms): the same for a session and for a step of the run (steps/plan-limit.ts).
 */
export function sayWaiting(told: LimitTold, limit: PlanLimit, at: number, now: number, who: string): void {
  const when = new Date(at).toISOString();
  const resets = limit.resetsAt === null ? "" : `, which resets at ${new Date(limit.resetsAt).toISOString()}`;
  told.log.step(`Claude Code reached the Claude plan's usage limit${resets}: ${who} waits until ${when}, then carries on`);
  told.events?.emit({
    kind: "run",
    title: "Waiting for the Claude plan's usage limit to reset",
    step: "limit_start",
    meta: `until ${when.slice(11, 16)} UTC${limit.resetsAt !== null && at - now > 20 * 60 * 60_000 ? ` on ${when.slice(0, 10)}` : ""}`,
    doing: "Carries on by itself when the limit resets",
  });
}

/** What they say once it has reset, as Claude Code carries on. */
export function sayCarryingOn(told: LimitTold): void {
  told.log.step("The Claude plan's usage limit has reset: Claude Code carries on");
  told.events?.emit({ kind: "run", title: "Carrying on: the usage limit has reset", step: "limit_end", doing: told.doing ?? "Claude Code is working" });
}

/** A user turn, as Claude Code reads it with `--input-format stream-json`: one JSON line. */
export function userLine(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}

/** What differs for a run that is asked for something other than a coding run's report. */
export interface ClaudeAsk<T> {
  schema: object;
  tools: readonly string[];
  /** Reads what came back. Undefined when it is not what was asked for. */
  read(value: unknown): T | undefined;
  /** What to say when Claude Code finished without it. */
  missing: string;
}

const CODING: ClaudeAsk<AgentReport> = {
  schema: REPORT_SCHEMA,
  tools: ALLOWED_TOOLS,
  read: parseReport,
  missing: "Claude Code finished but did not return its report, so nothing was pushed.",
};

export function runClaude(exec: Exec, options: ClaudeRun): Promise<ClaudeOutcome>;
export function runClaude<T>(exec: Exec, options: ClaudeRun, ask: ClaudeAsk<T>): Promise<ClaudeOutcome<T>>;
export async function runClaude<T>(
  exec: Exec,
  options: ClaudeRun,
  ask: ClaudeAsk<T> = CODING as unknown as ClaudeAsk<T>,
): Promise<ClaudeOutcome<T>> {
  const [program, ...prefix] = options.command;
  if (!program) throw new Error("No Claude Code command configured");
  const started = Date.now();
  const { session } = options;
  const args = claudeArgs({
    model: options.model,
    effort: options.effort,
    schema: ask.schema,
    tools: ask.tools,
    session: session !== undefined,
    dirs: options.dirs,
    readOnlyDirs: options.readOnlyDirs,
    sessionId: options.sessionId,
    resume: options.resume,
  });
  // A session's input stays open until the result: then it is closed, and Claude Code ends.
  let handle: ExecHandle | null = null;
  let over = false;
  // The plan's usage limit (limits.ts): the session waits for the reset, its clocks stopped,
  // then tells Claude Code to carry on. `hits`: times in a row, for a wait with no reset time.
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  let waitingOnLimit = false;
  let hits = 0;
  // A run that is not a session ends at the limit: what the plan said, for whoever waits for it.
  let endedAtLimit: PlanLimit | null = null;
  // The wait going on, as the run's record keeps it (usage.ts): ended at the carry-on, or with the session.
  let waitEnds: (() => void) | null = null;
  const endWait = () => {
    waitEnds?.();
    waitEnds = null;
  };
  const finished = () => {
    if (over) return;
    over = true;
    endWait();
    clearTimeout(limitTimer);
    handle?.end();
    session?.ended();
  };
  const atLimit = (limit: PlanLimit) => {
    if (over || handle === null) return finished();
    const given = handle;
    hits += 1;
    const now = Date.now();
    const at = carryOnAt(limit, hits, now, options.limitMarginMs);
    sayWaiting(options, limit, at, now, "the session");
    if (!waitingOnLimit) {
      waitingOnLimit = true;
      if (options.usage) waitEnds = options.usage.tally.waitBegins(options.usage.step, limit.type);
      given.pause();
    }
    clearTimeout(limitTimer);
    limitTimer = setTimeout(
      () => {
        void (async () => {
          if (over) return;
          sayCarryingOn(options);
          // What came in while it waited, first: its clocks are still stopped.
          const news = options.carryOn
            ? await options.carryOn().catch((error: unknown) => {
                options.log.step(`What came in while Claude Code waited could not be told: ${error instanceof Error ? error.message : "unknown error"}`);
                return null;
              })
            : null;
          if (over) return;
          waitingOnLimit = false;
          endWait();
          given.resume();
          if (!given.write(userLine(news ? `${CARRY_ON}\n\n${news}` : CARRY_ON))) finished();
        })();
      },
      Math.max(0, at - now),
    );
  };
  // What the session used (usage.ts): its tokens as they stream, for an end without a result,
  // and the time its clocks were stopped, waiting on the person or on the plan's limit.
  const streamed = new StreamTokens();
  // The plan's limit as the session reads it: its first reading and the latest (core's plan-limit.ts).
  let readings: LimitReading[] = [];
  const read = (message: unknown) => {
    streamed.take(message);
    const reading = limitReadingOf(message, Date.now());
    if (reading) {
      readings = keepReading(readings, reading);
      // Seen on a subscription, and sent to the control function as it comes.
      options.usage?.tally.reading(reading);
    }
    // How it signed in, as its init says, read against the sign-in it was given (signedInAs).
    if (isRecord(message) && message.type === "system" && message.subtype === "init") {
      const kind = signedInAs(message.apiKeySource, options.env);
      if (kind !== null) options.usage?.tally.saw("anthropic", kind);
    }
  };
  let pausedMs = 0;
  let pauses = 0;
  let pausedAt = 0;
  const counted = (given: ExecHandle): ExecHandle => ({
    write: (text) => given.write(text),
    end: () => given.end(),
    pause: () => {
      if (pauses++ === 0) pausedAt = Date.now();
      given.pause();
    },
    resume: () => {
      if (pauses > 0 && --pauses === 0) pausedMs += Date.now() - pausedAt;
      given.resume();
    },
    stop: () => given.stop?.(),
  });
  /** The time its clocks were stopped so far: no time of its work. */
  const waited = () => pausedMs + (pauses > 0 ? Date.now() - pausedAt : 0);
  const record = (result: ClaudeResult | null) => {
    if (!options.usage) return;
    options.usage.tally.add({
      step: options.usage.step,
      model: options.model,
      effort: options.effort,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(result?.costUsd === undefined ? {} : { costUsd: result.costUsd }),
      ...(result?.models === undefined ? {} : { models: result.models }),
      ...(result?.tokens === undefined ? {} : { tokens: result.tokens }),
      ...(result?.turns === undefined ? {} : { turns: result.turns }),
      streamed: streamed.total(),
      ms: Date.now() - started - waited(),
      ...(readings.length > 0 ? { limits: readings } : {}),
    });
  };
  const stream =
    options.events || session || options.usage
      ? new ClaudeStream({
          events: options.events ?? NO_EVENTS,
          log: options.log,
          cwd: options.cwd,
          doing: options.doing ?? "Claude Code is working",
          onMessage: read,
          ...(session
            ? { onResult: finished, onLimit: atLimit }
            : {
                onLimit: (limit: PlanLimit) => {
                  endedAtLimit = limit;
                },
              }),
        })
      : null;
  const { transcript } = options;
  let streamedAny = false;
  const run = await exec(program, [...prefix, ...args], {
    cwd: options.cwd,
    env: options.env,
    uid: options.uid,
    gid: options.gid,
    input: session ? userLine(options.prompt) : options.prompt,
    keepInput: session !== undefined,
    ...(session
      ? {
          onStart: (given: ExecHandle) => {
            handle = counted(given);
            session.started(handle);
          },
        }
      : {}),
    timeoutMs: options.timeoutMs,
    quietMs: options.quietMs ?? QUIET_MS,
    // The end of the stream is kept: the result is its last line.
    maxBytes: 5_000_000,
    onStdout: (chunk) => {
      streamedAny = true;
      transcript?.push(chunk);
      stream?.push(chunk);
    },
  });
  stream?.end();
  finished();
  // A program runner that hands on nothing as it comes still gives the end of the stream.
  if (!streamedAny && run.raw.length > 0) transcript?.push(run.raw);
  const minutes = ((Date.now() - started) / 60_000).toFixed(1);
  // What it finished in is its work, as its usage records it; a wait is said apart.
  const waitedMs = waited();
  const worked = ((Date.now() - started - waitedMs) / 60_000).toFixed(1);
  const waitedMin = (waitedMs / 60_000).toFixed(1);

  // Whatever came of it, what it used is recorded: a stopped or killed session gives no result,
  // and then its streamed tokens and its time are all there is.
  const result = parseClaudeOutput(run.stdout);
  record(result);

  if (run.timedOut) {
    options.log.step(`Claude Code was stopped after ${minutes} min: out of time`);
    return {
      ok: false,
      timedOut: true,
      reason: `Claude Code was still working after ${minutes} minutes.`,
    };
  }
  if (run.quiet) {
    const quiet = Math.round((options.quietMs ?? QUIET_MS) / 60_000);
    options.log.step(`Claude Code was stopped after ${minutes} min: it printed nothing for ${quiet} min`);
    return {
      ok: false,
      timedOut: false,
      quiet: true,
      reason: `Claude Code printed nothing for ${quiet} minutes, as when a command hangs, so Autopilot stopped it.`,
    };
  }

  if (!result) {
    options.log.step(`Claude Code exited with ${run.code ?? run.signal} and no result`);
    options.log.output("claude stderr", run.stderr);
    options.log.output("claude stdout", run.stdout);
    return {
      ok: false,
      timedOut: false,
      reason: `Claude Code ended without a result (exit ${run.code ?? run.signal}).`,
    };
  }

  options.log.step(
    `Claude Code finished in ${worked} min` +
      (result.turns === undefined ? "" : `, ${result.turns} turns`) +
      (result.subtype ? `, ${result.subtype}` : "") +
      (waitedMin === "0.0" ? "" : ` (it also waited ${waitedMin} min)`),
  );

  if (result.isError || run.code !== 0) {
    options.log.output("claude result", result.text ?? "");
    options.log.output("claude stderr", run.stderr);
    const why =
      result.apiStatus !== undefined
        ? `API error ${result.apiStatus}`
        : result.subtype && result.subtype !== "success"
          ? result.subtype
          : `exit ${run.code}`;
    const said = result.text ? ` ${options.log.cleanTail(result.text.trim(), 400)}` : "";
    // There are no logs to look this up in, so the ticket has to say what to do.
    const fix =
      result.apiStatus === 401
        ? " The Claude token in the worker secret was not accepted. Make a new one with `claude setup-token` and replace it in Autopilot: Settings, Connectors, Claude."
        : "";
    // A session waits for the plan's limit to reset by itself. Anything else ends, says so, and
    // says when the limit resets: a step of a run waits for it, and asks again (steps/plan-limit.ts).
    if (endedAtLimit !== null || LIMIT_TEXT.test(result.text ?? "")) {
      const limit: PlanLimit = endedAtLimit ?? { resetsAt: null, type: null };
      return { ok: false, timedOut: false, limit, reason: `Claude Code reached the Claude plan's usage limit.${said}` };
    }
    return { ok: false, timedOut: false, reason: `Claude Code stopped early (${why}).${said}${fix}` };
  }
  const report = ask.read(result.structured);
  if (report === undefined) {
    options.log.output("claude result", result.text ?? "");
    return { ok: false, timedOut: false, reason: ask.missing };
  }
  return { ok: true, report };
}
