import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import {
  HISTORY_LIMITS,
  currentClaudeModel,
  currentRunSkills,
  repositories,
  answerForClaude,
  answerParts,
  answerSummary,
  head,
  isAutopilotBranch,
  isFigmaServer,
  readPlan,
  CHECK_ASKS,
  MAX_CANDIDATE_WHY,
  REPO_QUESTION,
  type AnswerRecord,
  type Ask,
  type HandedAnswer,
  type KeptStop,
  type PlanInput,
  type ResumeStop,
  type Resuming,
  type RunResult,
  type RunStatus,
  type EndReason,
  fitResultSteps,
  type TestSuite,
  type TicketHistory,
} from "@autopilot/core";
import { HttpError, type FetchLike } from "@autopilot/connectors/http";
import { PLAN_TOOLS, claudeEnv, runClaude, type TestDatabase } from "./claude";
import type { ClaudeAccess } from "./claude-access";
import { longTexts, type LongTexts } from "./long-text";
import { RunContext, TICKETS_DIR, cloneCopy } from "./context";
import { TicketFiles, type FilesPort } from "./ticket-files";
import { publicFetch } from "./public-fetch";
import type {
  ArchivePort,
  BaseFailuresPort,
  ContextPort,
  ControlPort,
  ExplanationPort,
  ResumePort,
  ScreenshotPort,
  SecurityCalls,
  SessionPort,
  UploadPort,
} from "./control";
import type { Exec, ExecResult } from "./exec";
import { NO_EVENTS, type Events } from "./emit";
import { StepRecorder } from "./steps-record";
import { Transcript, saveTranscript, type Put } from "./events/transcript";
import { UsageTally } from "./usage";
import type { RunLog } from "./log";
import { withTools } from "./mcp";
import { FIXED_DATABASE, Postgres, type PostgresSetup } from "./postgres";
import {
  agentPrompt,
  commitMessage,
  savedMessage,
  newMark,
  parsePlanReport,
  planPrompt,
  planSchema,
  pullBody,
  pullTitle,
  resumePrompt,
  type AgentReport,
  type BrowserNote,
} from "./prompt";
import { IMPLEMENT, SESSION_TOOL_TIMEOUT_MS, Session } from "./session";
import { factsPage, probeTools, writeScratchProgram, type ToolProbe } from "./facts";
import { placeholderValues, runSkillsFor, skillLineEvent, skillLineOf, skillUseOf, stageImported, stageLibrary, stageSkills, testCommandOf, type StagedImports } from "./skills";
import type { RunSkills, SkillUse } from "@autopilot/core";
import { sourcesOf } from "./sources";
import { branchToWorkOn, pushBranch, stillOpen } from "./steps/branch";
import { MAX_FIXES, waitAndFix } from "./steps/checks";
import { REVIEW_LATER, reviewLines, reviewPullRequest } from "./steps/code-review";
import { sinceReview } from "./steps/review-fixes";
import { MAX_LIST_BYTES, collectAndCommit, names, trackedButIgnored, type SetAside } from "./steps/commit";
import { checkBeforePull } from "./steps/pull-check";
import { explainOwnFix, keepExplanation, ownPlace, sinceChecks, sinceTests } from "./steps/explain";
import { throughLimit } from "./steps/plan-limit";
import { ASKED_AGAIN } from "./limits";
import { runGitHub } from "./steps/github";
import { oneLine, type StepKit } from "./steps/kit";
import { bringIn, broughtText, leftMarked, leftMarkedText, lookAgain, type Brought, type Moment } from "./steps/newest";
import { lookAtPlan, planReviews, type PlanText } from "./steps/plan-review";
import { carryOnto, fetchKept, keepSession, pickUpSession, saveWork, type GetKept, type KeptFiles } from "./steps/resume";
import { SAVE_DEADLINE_MS, Saver, holdsKept, readSave, removeOwn, resumingFrom, tidyShared } from "./steps/shared";
import { SCREENSHOTS_DIR, saveScreenshots } from "./steps/screenshots";
import { migrate, ownDatabaseFlags, testTheChange } from "./steps/tests";

export { parseRawDiff, type Change } from "./steps/commit";

/**
 * One run, start to finish, inside one container.
 *
 * Three users take part and they do not trust each other:
 *
 * - The runner (this code, root). It alone holds the run token and the GitHub token. It keeps
 *   a clone that nobody else can touch, and only what is committed there is ever pushed.
 * - The agent (Claude Code, unprivileged). It works in its own copy of the repository, which
 *   has no remote and no credential. It can run any command there, so the runner treats
 *   everything in that copy as untrusted: it never runs git in it and never opens its files.
 *   The agent's work comes out as a patch, produced by a process running as the agent.
 * - The reviewer (Codex, unprivileged). It gets the patch as text and holds only its API key.
 *
 * The patch is applied to the runner's clone and checked there, so the checks see exactly
 * what would be pushed: no protected path, no link, no credential, not too large. Then one
 * branch is pushed, by name, without force, and a pull request is opened.
 *
 * Claude Code works in a session (session.ts): it asks the person who watches the run, and
 * sends its plan for approval, through Autopilot's own tools, and the run waits for the answer.
 * Codex reviews the plan before the person sees it. The repository's skills are Claude Code's
 * to use (skills.ts). In the web app's repository it has a browser, to look at the pages it
 * changes: its screenshots go to the person (steps/screenshots.ts).
 *
 * Around that, the pipeline's steps, each in steps/: the run's session explains the fix as its
 * last step before the pull request; once that is open, the run waits for its checks and fixes
 * what failed; and Codex reviews the pull request as it ends up.
 * A ticket labelled again while its pull request is open gets a run that adds to that pull
 * request.
 *
 * A planning run is the same container doing less: the agent reads copies of several
 * repositories and hands back a plan. Nothing is collected from its copies, nothing is
 * pushed, and the GitHub token it runs beside can only read. See planAttempt.
 */

export interface Identity {
  /** Unset where everything runs as one user (tests, a developer's machine). */
  uid?: number;
  gid?: number;
  home: string;
}

export interface PullRequest {
  token: string;
  owner: string;
  name: string;
  title: string;
  head: string;
  base: string;
  body: string;
}

export interface RunnerContext {
  /**
   * The control function. Without uploadUrl, Claude Code's transcript is not saved, and without
   * screenshotUrls, nor are its screenshots. Without the session's routes, nobody can answer
   * Claude Code while it works (see Session). Without keepSession, a run that stops with
   * Claude's questions keeps no session for the next run to pick up (steps/resume.ts). Without
   * explained, the run does not explain its fix: nothing would keep it (steps/explain.ts).
   */
  control: ControlPort &
    Partial<UploadPort> &
    Partial<SessionPort> &
    Partial<ScreenshotPort> &
    Partial<ResumePort> &
    Partial<ArchivePort> &
    Partial<ExplanationPort> &
    // Another ticket's card and a read of another repository (context.ts). Without them, neither.
    Partial<ContextPort> &
    // A ticket's pictures and files, signed for the runner to download (ticket-files.ts). Without it, none.
    Partial<FilesPort> &
    // What the repository's tests did on the base commit, kept between runs (steps/tests.ts).
    Partial<BaseFailuresPort> &
    // The check of the run's own change before the pull request (steps/pull-check.ts).
    Partial<Pick<SecurityCalls, "say">>;
  openPull(request: PullRequest): Promise<{ url: string; number: number }>;
  /** The open pull request for a branch, or null when there is none. */
  findPull(
    request: Pick<PullRequest, "token" | "owner" | "name" | "head">,
  ): Promise<{ url: string; number: number } | null>;
  exec: Exec;
  log: RunLog;
  /** What the live run screen shows. Left out: nothing is shown. */
  events?: Events;
  /** Where Claude Code's whole stream is kept for upload. Left out: runWorker makes one. */
  transcript?: Transcript;
  /** What the run's Claude Code sessions used (usage.ts). Left out: runWorker makes one. */
  usage?: UsageTally;
  /** The MCP servers' tokens, by key, for the servers a run's input names. */
  mcpTokens?: Readonly<Record<string, string>>;
  /** An empty folder the runner owns. */
  workDir: string;
  /** HOME and PATH for the programs the runner itself starts. */
  home: string;
  path: string;
  agent: Identity;
  reviewer: Identity;
  /** The scanners' own user (security/scanner.ts). Unset where the image has none: then nothing is scanned. */
  scanner?: Identity;
  claudeCommand: readonly string[];
  codexCommand?: readonly string[];
  /** How its Claude Code signs in: through the relay, checked once (claude-access.ts). */
  claude: ClaudeAccess;
  codexKey?: string;
  /** True turns on Claude Code's credential scrub. Off by default: see claudeEnv. */
  scrubEnv?: boolean;
  /**
   * Where the image keeps the agent's browser, Playwright and its Chromium (AUTOPILOT_BROWSER).
   * Left out, no run has one. See steps/screenshots.ts.
   */
  browser?: string;
  /** Uploads a screenshot to its signed address. Tests replace it. */
  putScreenshot?: Put;
  /** Uploads and downloads a kept session's files (steps/resume.ts), and names a new session. Tests replace them. */
  putKept?: Put;
  /** Uploads a packed run folder from the shared disk (tidyShared). Tests replace it. */
  putArchive?: Put;
  /**
   * The shared disk's folder (AUTOPILOT_SHARED_DIR), when the task mounts one: Claude's work is
   * saved there every minute while it works, and once more as the run stops (steps/shared.ts).
   */
  sharedDir?: string | null;
  /** How often Claude's session and the files it changed are saved there (steps/shared.ts). Tests make them short. */
  saveEveryMs?: { session: number; changes: number };
  /** Removes the run's own folder from the shared disk once its result is reported (removeOwn), and how long that may take. Tests stand in for both. */
  removeOwn?: typeof removeOwn;
  removeOwnMs?: number;
  getKept?: GetKept;
  newSessionId?: () => string;
  /** The model Claude Code works with, and its effort: what the ticket's sender picked, or the default. */
  claudeModel?: string;
  claudeEffort?: string;
  /** The repository's skill the ticket's sender picked for its runs to load first. None: Claude decides. */
  claudeSkill?: string;
  codexModel?: string;
  /**
   * Autopilot's own skills, as the image carries them (library.ts), placed beside the
   * repository's (skills.ts). Left out, a run has none.
   */
  skillsDir?: string;
  /** The run must have ended by this time (epoch milliseconds). */
  deadlineAt: number;
  now(): number;
  /** The wait between two tries. Tests replace it. */
  sleep?(ms: number): Promise<void>;
  /** True once the task has been told to stop from outside. */
  stopRequested?(): boolean;
  /**
   * After a stop: by when the run must have ended its screen and reported (epoch ms), counted
   * from the signal. Null before a stop. Left out, it counts from when the runner sees the stop.
   */
  stopDeadline?(): number | null;
  /** Aborted when the task is told to stop: what the run is waiting on from GitHub ends with it. */
  stopSignal?: AbortSignal;
  /**
   * How long Claude Code, or Codex, may print nothing before it is stopped as stuck (QUIET_MS,
   * CODEX_QUIET_MS), in the session and in every step after it. Tests make it short.
   */
  quietMs?: number;
  /** How long the check of Codex's sandbox may take (codex-sandbox.ts). Left out: SANDBOX_PROBE_MS. Tests make it short. */
  sandboxProbeMs?: number;
  /** How long after the plan's usage limit resets a session, or a step after it, carries on (limits.ts). Tests make it short. */
  limitMarginMs?: number;
  /** Time kept back after Claude Code for the review, the push and the report. */
  reserveMs?: number;
  /** The same for a planning run, which only has to report. */
  planReserveMs?: number;
  /** Claude Code is not started with less time than this. */
  minAgentMs?: number;
  /**
   * The whole test suite of a repository, by its name, which Autopilot runs once Claude Code is
   * done (steps/tests.ts). Left out, or null: none is run.
   */
  testSuite?(repoName: string): TestSuite | null;
  /** Postgres, for a suite whose tests need a database (postgres.ts). Left out: they run without one. */
  postgres?: PostgresSetup;
  /** Tests only: accept a clone address that is not on github.com. */
  allowLocalRemote?: boolean;
  /** Tests only: the tools the page of facts looks for (facts.ts). Left out: TOOL_PROBES. */
  toolProbes?: readonly ToolProbe[];
  /** GitHub's API for the steps after the pull request: checks, logs, comments. Tests replace it. */
  fetchGitHub?: FetchLike;
  /**
   * The download of a ticket's pictures and files from Linear's uploads (ticket-files.ts). Left
   * out: the worker's check of public addresses, which follows no redirect. Tests replace it.
   */
  fetchFiles?: FetchLike;
  /**
   * The run's own ticket's pictures and files, once fetched for its session: every later step that
   * calls Claude Code reads them too, and is told where they are (ticketFilesFor). Set by the run.
   */
  ticketFiles?: TicketFiles;
  /**
   * Tests only: where the MCP gate listens (0: any free port), how often the session looks for
   * answers, and how long it waits on the person in all.
   */
  gatePort?: number;
  sessionPollMs?: number;
  sessionWaitMs?: number;
}

const RESERVE_MS = 7 * 60_000;
/**
 * ECS kills a task about 30 seconds after asking it to stop (its stop timeout). Everything the
 * run does after the signal fits in this, counted from the signal, with a few seconds to spare.
 */
export const STOP_BUDGET_MS = 25_000;
/** Of that, what the result keeps for itself: the transcript gets no more than what is left. */
const STOP_RESULT_MS = 10_000;
/**
 * After a stop: the most the transcript may take, the upload address included, counted from the
 * stop when it comes while the transcript is being saved.
 */
const STOP_TRANSCRIPT_MS = 8_000;
/**
 * The end of a stopped run: the transcript, then the result. The steps after the pull request
 * end by themselves after a stop, and are given up only when they leave the end less than this.
 */
const STOP_ENDING_MS = STOP_RESULT_MS + STOP_TRANSCRIPT_MS;
const PLAN_RESERVE_MS = 2 * 60_000;
const MIN_AGENT_MS = 2 * 60_000;
/** Kept after the checks for Codex's review of the pull request and the report. */
const CODE_REVIEW_MS = 5 * 60_000;
/** How many times the default branch's new commits are brought in once Claude Code is done, before the tests. */
const PUSH_ROUNDS = 2;

/** Ends the run with a result that is not a crash: blocked, out of time, and so on. */
class Stop extends Error {
  constructor(
    readonly status: RunStatus,
    summary: string,
    readonly details?: string[],
    /**
     * A run that stops with Claude's questions, out of time, or with Claude Code ended early:
     * whether a question is left open for later, and the commit its work was saved to.
     */
    readonly pause?: { paused: boolean; saved: string | null },
    /** The pull request the run adds to was merged or closed on GitHub: see RunResult.pullOver. */
    readonly pullOver?: true,
    /** Why it stopped, when its status does not say: see RunResult.reason. */
    readonly reason?: EndReason,
  ) {
    super(summary);
  }
}

/** The time Claude Code is given, in words for the log. A coding or planning run gives it no limit. */
function timeFor(budget: number): string {
  return Number.isFinite(budget) ? ` with ${Math.round(budget / 60_000)} min` : ", with no time limit";
}

/** How the run whose session a run picks up stopped, in words for the run's events. */
function stoppedHow(stop: ResumeStop | undefined): string {
  if (stop === "time_limit") return "stopped at its time limit";
  if (stop === "ended") return "stopped before Claude Code finished";
  if (stop === "quiet") return "stopped when Claude Code went quiet";
  if (stop === "lost") return "lost its worker";
  if (stop === "cannot_do") return "found it could not do the ticket";
  if (stop === "no_changes") return "found nothing to change";
  if (stop === "failed") return "failed after Claude Code finished";
  if (stop === "pull_request") return "opened the pull request";
  return "stopped with Claude's questions";
}

/** When a session was kept, in words for the run's page: "11 Dec, 14:05 UTC". Empty when it is not known. */
export function keptWhen(at: string | undefined): string {
  if (at === undefined || Number.isNaN(Date.parse(at))) return "";
  const when = new Date(at);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][when.getUTCMonth()]!;
  const time = `${String(when.getUTCHours()).padStart(2, "0")}:${String(when.getUTCMinutes()).padStart(2, "0")}`;
  return `${when.getUTCDate()} ${month}, ${time} UTC`;
}

/** Where the person's long answers are put for Claude, in the run's folder. */
export const ANSWERS_DIR = "answers";
/**
 * Where the read-only copies of other repositories go (context.ts), in the run's folder: the
 * runner's, beside the agent's folder and never inside its repository.
 */
export const OTHERS_DIR = "others";

/** The history's answers, each whole where the whole was handed (TicketHistory.whole). */
export function withWholeAnswers(history: TicketHistory): HandedAnswer[] {
  const whole = new Map((history.whole ?? []).map((one) => [one.askId, one.answer]));
  return history.answered.map((one) => {
    const all = whole.get(one.ask.askId);
    if (!all) return one;
    const { cut: _cut, ...rest } = one;
    return { ...rest, answer: all };
  });
}

/** Each whole answer the history was handed, written to a file for Claude, by its ask. */
export async function historyAnswerFiles(texts: LongTexts, history: TicketHistory | undefined): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const one of history ? withWholeAnswers(history) : []) {
    if (!history?.whole?.some((whole) => whole.askId === one.ask.askId)) continue;
    const file = await texts.file("earlier", one.ask.askId, answerForClaude(one.ask, one.answer, one.by));
    if (file !== null) files.set(one.ask.askId, file);
  }
  return files;
}

/** The answer a picked-up session was paused for, as Claude is given it: in place, or as a file when long. */
export async function answeredForClaude(texts: LongTexts, answered: { ask: Ask; record: AnswerRecord }): Promise<string> {
  const { ask, record } = answered;
  const auto = record.auto === true;
  const parts = answerParts(ask, record.answer, record.by, auto);
  return parts ? await texts.handOver("answer", ask.askId, parts) : answerForClaude(ask, record.answer, record.by, auto);
}

/** What a run is told of its ticket's history, in a few words for the run's page. */
export function historyMeta(history: TicketHistory): string {
  const count = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
  const answers = history.answered.length;
  return [
    answers > 0 ? count(answers, "answer", "answers") : null,
    history.plan ? "the approved plan" : null,
    history.notes.length > 0 ? count(history.notes.length, "note", "notes") : null,
    history.ends.length > 0 ? count(history.ends.length, "earlier run", "earlier runs") : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

export async function runWorker(given: RunnerContext): Promise<RunResult> {
  const transcript = given.transcript ?? new Transcript();
  // The stop's deadline, from the signal. Without one given, from when the runner sees the stop.
  let seen: number | null = null;
  const stopDeadline = (): number | null => {
    const deadline = given.stopDeadline?.() ?? null;
    if (deadline !== null) return deadline;
    if (given.stopRequested?.() !== true) return null;
    seen ??= given.now();
    return seen + STOP_BUDGET_MS;
  };
  // After a stop no program starts but the one that ends the agent's (see stopUser): what the
  // run was doing has been killed (see main.ts), and whatever of it still goes on must not
  // start anything new behind the run's end.
  const exec: RunnerContext["exec"] = (command, args, options) =>
    given.stopRequested?.() === true && command !== "pkill"
      ? Promise.reject(new Stop("failed", `The task was stopped from outside before it could run ${command}.`))
      : given.exec(command, args, options);
  // Every event the run emits passes through the recorder, which keeps what its steps need (Insights).
  const recorder = new StepRecorder(given.events ?? NO_EVENTS, () => given.now());
  const usage = given.usage ?? new UsageTally(recorder);
  // Each reading of the plan goes to the control function as it comes: the Usage page has it while
  // the run works. Once, quickly; a failure is dropped, as the result hands it in again.
  const limit = given.control.limit?.bind(given.control);
  if (limit) usage.sendReadings((reading, seen) => void limit(reading, seen).catch(() => undefined));
  const ctx: RunnerContext = { ...given, events: recorder, transcript, usage, stopDeadline, exec };
  const held: Held = { database: null };
  let result: RunResult;
  let threw = false;
  try {
    result = await attempt(ctx, held);
  } catch (error) {
    threw = true;
    if (error instanceof Stop) {
      result = { status: error.status, summary: error.message, details: error.details };
      if (error.reason) result.reason = error.reason;
      if (error.pause?.paused) result.paused = true;
      if (error.pause?.saved) result.saved = error.pause.saved;
      if (error.pullOver) result.pullOver = true;
    } else {
      result = { status: "failed", summary: describe(error) };
    }
    // Whatever broke while the task was being stopped broke because of the stop: it killed
    // the program that was running.
    if (ctx.stopRequested?.()) result.stopped = true;
    // Claude Code had finished, and a later step failed: its session is kept all the same.
    // Not when the pull request it added to was merged or closed: that work is over, and the
    // ticket's next run starts on a new branch.
    else if (held.keepOnFail && !(error instanceof Stop && error.pullOver)) {
      try {
        await held.keepOnFail();
      } catch (kept) {
        ctx.log.step(`The session was not kept: ${describe(kept)}`);
      }
    }
  }
  if (held.notes) result.notes = ctx.log.cleanTail(held.notes, HISTORY_LIMITS.notes);
  // The run's own folder stays on the shared disk only while its work is not done: only then may
  // its save be the one the ticket's next run goes on from (tidyShared). Done too, when the bucket
  // did not get its session (an upload failed): then its save there is the only one.
  const done = result.status === "pr_opened" || result.status === "no_changes";
  const onlyOnDisk = done && held.bucketKept === false;
  if (held.sharedKept && result.stopped !== true && (result.status === "blocked" || result.status === "timed_out" || result.status === "failed" || onlyOnDisk)) {
    result.sharedKept = true;
  }
  // The run's database ends with it. After a stop it is left to go with the container.
  if (held.database && !ctx.stopRequested?.()) {
    await atMost(held.database.stop().catch(() => undefined), 30_000);
  }

  // Much of this text was written by the agent. It is cut to size and cleaned before it
  // goes anywhere, the log included. A detail is a path or a question: its start is kept.
  // A plan is cleaned where it is made: see planAttempt.
  result.summary = ctx.log.cleanTail(result.summary, 6_000);
  result.details = result.details
    ?.slice(0, 50)
    .map((detail) => ctx.log.cleanTail(detail, 2_000))
    .map((detail) => (detail.length > 500 ? `${detail.slice(0, 499)}…` : detail));
  if (threw) ctx.log.step(`Ended: ${result.status}. ${result.summary}`);
  if (result.status === "failed" || result.status === "timed_out") {
    result.logTail = ctx.log.tail(3_000);
  }
  // Before the result: once the ticket says the run has ended, its token opens nothing.
  // ECS ends a task about 30 seconds after asking it to stop, so after a stop the transcript
  // gets a few seconds in all, the upload address included, and the result goes first. A stop
  // that comes while the transcript is saved counts as much: from then on the transcript gets
  // the same few seconds, and the result keeps its share.
  const stopping = ctx.stopRequested?.() === true;
  // The shared disk, tidied meanwhile, and before the result for the same reason. Not after a
  // stop: its few seconds are the result's.
  const archiveUrl = ctx.control.archiveUrl?.bind(ctx.control);
  // The run's own folder, once archived, goes only after its result is reported: a run whose
  // result never reaches the ticket is started again, and picks its work up from there.
  let ownArchived = false;
  const tidying =
    held.shared && archiveUrl && !stopping
      ? atMost(
          tidyShared({
            ...held.shared,
            done: done && result.sharedKept !== true,
            exec: ctx.exec,
            path: ctx.path,
            archiveUrl,
            ...(ctx.putArchive ? { put: ctx.putArchive } : {}),
            nowMs: ctx.now(),
          }).then(
            (tidied) => {
              for (const line of tidied.said) ctx.log.step(`Shared disk: ${line}`);
              ownArchived = tidied.ownArchived;
            },
            () => undefined,
          ),
          TIDY_MS,
        )
      : Promise.resolve();
  const givenUp = new AbortController();
  const saving = saveTranscript({
    transcript,
    control: ctx.control,
    log: ctx.log,
    events: ctx.events ?? NO_EVENTS,
    timeoutMs: stopping ? STOP_TRANSCRIPT_MS : 60_000,
    signal: givenUp.signal,
  });
  if (!(await beforeStopDeadline(ctx, saving, STOP_RESULT_MS, STOP_TRANSCRIPT_MS))) {
    // Given up: the save is aborted, and it ends at once, saying nothing of itself.
    givenUp.abort();
    await atMost(saving, 1_000);
  }
  await tidying;
  // A stop that came once the pull request was open, even after the run's last step, is said
  // beside it. A run that ended otherwise on its own (questions, nothing to change) stays as it
  // ended: the stop changed nothing there.
  if (!threw && result.status === "pr_opened" && ctx.stopRequested?.()) result.stopped = true;
  const ending = endOf(result, result.stopped === true);
  (ctx.events ?? NO_EVENTS).emit({
    kind: "end",
    title: ending.title,
    note: head(result.summary, 1_500),
    status: ending.status,
    bad: ending.status === "failed",
    doing: "",
    ...(result.prUrl ? { pr: result.prUrl } : {}),
    // The screen counts the phase a run ended in as done only when nothing cut it short.
    ...(ending.status === "done" ? { cutShort: CUT_SHORT.has(result) } : {}),
  });
  // What Claude Code used, however the run ended.
  const used = usage.all();
  if (used.length > 0) result.usage = used;
  // Whether its Claude Code reached the API through the relay (claude-access.ts): unset when it never ran.
  const relayFact = ctx.claude.fact();
  if (relayFact !== undefined) result.claudeRelay = relayFact;
  // And each wait on the plan's limit, as a step of its own.
  const waits = usage.waits();
  if (waits.length > 0) result.waits = waits;
  // And its steps, for Insights: who had the ball, from its first event to its end.
  try {
    const folded = recorder.folded();
    if (folded.steps.length > 0) result.steps = folded.steps;
    if (folded.cut > 0) result.stepsCut = folded.cut;
  } catch {
    // Handed in without them: the result counts all the same.
  }
  const shared = held.shared;
  // Within what the control function takes: over it, the steps go first, never the result.
  const posted = fitResultSteps(result);
  if (posted !== result) ctx.log.step(`The run's steps were left out of its result to keep it within what the control function takes (${posted.stepsCut ?? 0} left out)`);
  const reporting = ctx.control.result(posted).then(
    async () => {
      ctx.log.step(`Reported: ${result.status}`);
      // With a deadline: a shared disk that stopped answering must not keep the task running once
      // the ticket says the run ended. What stays is removed by a later run's tidy (tidyShared).
      if (ownArchived && shared) {
        const ms = ctx.removeOwnMs ?? REMOVE_OWN_MS;
        const removed = await withinDeadline((ctx.removeOwn ?? removeOwn)(shared), ms, null);
        ctx.log.step(
          `Shared disk: ${removed ?? `run ${shared.runId} stays on the disk: it did not answer within ${Math.max(1, Math.round(ms / 1000))} s, so a later run tidies it`}`,
        );
      }
    },
    (error: unknown) => ctx.log.step(`The result could not be reported: ${describe(error)}`),
  );
  // After a stop, not past the stop's deadline: the task is killed soon after it.
  if (!(await beforeStopDeadline(ctx, reporting, 0))) {
    ctx.log.step("The result was not reported before the stop's deadline");
  }
  return result;
}

/** What the run holds that must end with it. */
interface Held {
  database: Postgres | null;
  /** What Claude left for the ticket's next run, from its last report. */
  notes?: string;
  /** Set while a failure would end a run whose Claude Code had finished: keeps its session first. */
  keepOnFail?: () => Promise<void>;
  /** The save made as the run stopped is on the shared disk, holding Claude's session. */
  sharedKept?: boolean;
  /** Whether the bucket got Claude's session, record and files, once the run tried to keep it there. */
  bucketKept?: boolean;
  /** The run's folder on the shared disk, once it has one: tidied as the run ends (tidyShared). */
  shared?: { shared: string; ticket: string; runId: string };
}

/** The longest the removal of the run's own folder, after its result, keeps the task going. */
const REMOVE_OWN_MS = 60_000;

/** The longest the shared disk's tidying holds up a run's result. What is not done by then is left for the next run. */
const TIDY_MS = 60_000;

/** The database Claude Code's commands get, beside the one for each of Autopilot's own runs of the tests. */
const CLAUDE_DATABASE = "claude";

async function attempt(ctx: RunnerContext, held: Held): Promise<RunResult> {
  const { log } = ctx;
  const events = ctx.events ?? NO_EVENTS;
  const input = await ctx.control.input();
  log.addSecret(input.github.token);
  // The first event names what the run works on, for the screens that list runs.
  events.emit({
    phase: 0,
    kind: "run",
    title: "Reading the ticket",
    doing: "Reading the ticket",
    ticket: input.issue.key,
    ...("kind" in input ? {} : { repo: `${input.repo.owner}/${input.repo.name}`, branch: input.branch }),
  });
  if ("kind" in input) return await planAttempt(ctx, input);
  const { repo, issue, branch } = input;
  log.step(`Run ${input.runId}: ${issue.key} in ${repo.owner}/${repo.name}, branch ${branch}`);
  // The session of the ticket's run before, which stopped with Claude's questions, at its time
  // limit, or because Claude Code ended early: this run picks it up when it can
  // (steps/resume.ts), and otherwise starts afresh, saying why.
  let resume: Resuming | null = input.resume ?? null;
  const afresh = (why: string) => {
    if (!resume) return;
    log.step(`Starting afresh instead of picking up run ${resume.runId}'s session: ${why}`);
    events.emit({
      kind: "run",
      title: "Started afresh",
      note: `The session of run ${resume.runId}, which ${stoppedHow(resume.stop)}, could not be picked up: ${why}. Claude Code starts again with the ticket as it is now.`,
    });
    resume = null;
  };
  // Its files first: a run that cannot have them starts afresh in its own folder, from the
  // default branch as it is now, as any run does. The shared disk has them when the run kept
  // them there as it stopped (steps/shared.ts): nothing to download then.
  let kept: KeptFiles | null = null;
  // Set when the session is picked up from a save on the shared disk (resumingFrom).
  let fromDisk = false;
  // A shared disk that does not answer is not waited on: the run goes on as if it had no save there.
  const savedOf = (runId: string) =>
    ctx.sharedDir
      ? withinDeadline(
          readSave(ctx.sharedDir, { ticket: issue.key, runId, repo: `${repo.owner}/${repo.name}`, branch }, ctx.now()),
          SAVE_DEADLINE_MS,
          "the shared disk did not answer",
        )
      : Promise.resolve("this worker has no shared disk");
  if (input.resume) {
    checkpoint(ctx, "downloading the session");
    const disk = await savedOf(input.resume.runId);
    if (typeof disk !== "string" && holdsKept(disk.record, input.resume)) {
      kept = disk.files;
      log.step(`Took run ${input.resume.runId}'s session from the shared disk`);
    } else {
      const files = await fetchKept(stepKit(ctx), input.resume, ctx.getKept);
      if (typeof files !== "string") kept = files;
      else if (typeof disk !== "string") {
        // The bucket's copy cannot be had, but the run's last save on the shared disk can: a
        // little older, perhaps, and still its work.
        const { runId, answered } = input.resume;
        log.step(`Run ${runId}'s session could not be downloaded (${files}): going on from its last save on the shared disk, made ${disk.record.at}`);
        resume = resumingFrom(disk.record, { runId, ...(answered ? { answered } : {}) });
        kept = disk.files;
        fromDisk = true;
      } else afresh(files);
    }
  } else if (input.resumeShared) {
    // The bucket keeps nothing of the run before: its worker was lost before it could keep its
    // session. What it saved as it went is on the shared disk.
    const { runId } = input.resumeShared;
    checkpoint(ctx, "reading the shared disk");
    const disk = await savedOf(runId);
    if (typeof disk !== "string") {
      resume = resumingFrom(disk.record, input.resumeShared);
      kept = disk.files;
      fromDisk = true;
      log.step(`Took run ${runId}'s last save from the shared disk, made ${disk.record.at}`);
    } else if (ctx.sharedDir) {
      log.step(`Starting afresh instead of picking up run ${runId}'s work: ${disk}`);
      events.emit({
        kind: "run",
        title: "Started afresh",
        note: `The work of run ${runId} could not be picked up from the shared disk: ${disk}. Claude Code starts again with the ticket as it is now.`,
      });
    } else log.step(`Not picking up run ${runId}'s work: ${disk}`);
  }
  // A session picked up from the shared disk goes by the settings and the author its run went by,
  // as its save holds them, when the input's are not that run's: the bucket could not say. The
  // ticket's own pick of a model still holds (RunInput.authorPicked). This run is a new start:
  // an earlier model there is the one that took its place (core's currentClaudeModel), at the
  // effort it was saved with, as the control function settles it for a run it can read.
  let givenSkills = input.skills;
  if (fromDisk && resume && input.settingsOf !== resume.runId) {
    const { skills: earlier, claude: author } = resume;
    if (earlier) givenSkills = currentRunSkills(earlier);
    if (author && !input.authorPicked) {
      ctx.claudeModel = currentClaudeModel(author.model) ?? author.model;
      ctx.claudeEffort = author.effort;
    }
    if (earlier || author) log.step(`Going by the settings run ${resume.runId} went by, as its save on the shared disk holds them`);
  }
  // The run before left a session this run does not go on from: the control function says why.
  if (!input.resume && !input.resumeShared && input.afresh) {
    log.step(`Starting afresh instead of going on from run ${input.afresh.runId}: ${input.afresh.why}`);
    events.emit({
      kind: "run",
      title: "Started afresh",
      note: `Run ${input.afresh.runId} is not continued: ${input.afresh.why}. Claude Code starts again with the ticket as it is now, and with its history.`,
    });
  }
  // The ticket's history, whether the run goes on from a session or starts afresh: cleaned as the
  // log is, before it goes into a prompt or onto the page.
  const history: TicketHistory | undefined = input.history ? (JSON.parse(log.clean(JSON.stringify(input.history))) as TicketHistory) : undefined;
  if (history) {
    log.step(`The ticket's history: ${historyMeta(history)}`);
    events.emit({
      kind: "run",
      title: "Read the ticket's history",
      meta: historyMeta(history),
      note: head(
        [
          ...history.answered.map(
            (one) => `${one.auto ? "Claude's recommended answer, taken by Autopilot" : "Answered"} on ${keptWhen(one.at)}: ${oneLine(answerSummary(one.ask, one.answer), 160)}`,
          ),
          ...(history.plan
            ? [`Plan approved${history.plan.auto ? " by Autopilot, once Codex had reviewed it," : ""} on ${keptWhen(history.plan.at)}: ${oneLine(history.plan.plan.summary, 160)}`]
            : []),
          ...history.notes.map((one) => `Note from run ${one.runId}: ${oneLine(one.text, 160)}`),
        ].join("\n") || "How earlier runs ended.",
        1_200,
      ),
    });
    if (history.plan?.changedFrom) {
      events.emit({
        kind: "run",
        title: "The ticket changed since its plan was approved",
        note: "Claude says what changed, and plans again for it.",
      });
    }
  }
  // Claude Code's paths in that session name the folder of the run that kept it. Each task has
  // a container of its own, so a folder of that name is free here.
  if (resume) {
    const folder = path.join(path.dirname(ctx.workDir), resume.folder);
    if (folder !== ctx.workDir) {
      try {
        await mkdir(folder, { mode: 0o700 });
        ctx.workDir = folder;
      } catch (error) {
        afresh(`its folder could not be made (${describe(error)})`);
      }
    }
  }
  // The ticket as GitHub will show it: in the commit, and in the pull request's title and
  // text. A credential someone pasted into a title stays in Linear.
  const shown = { ...input, issue: { ...issue, title: log.clean(issue.title) } };

  // GitHub cannot enforce this for us on the Free plan, so it is enforced here: the runner
  // works on, and later pushes, nothing but an autopilot branch.
  if (!isAutopilotBranch(branch)) {
    throw new Stop("blocked", `Autopilot does not push to a branch named \`${branch}\`.`);
  }
  const expected = `https://github.com/${repo.owner}/${repo.name}.git`;
  if (repo.cloneUrl !== expected && !ctx.allowLocalRemote) {
    throw new Error("The clone address is not the repository's address on GitHub.");
  }

  const kit = stepKit(ctx);
  // The branch must be free, or the head of the open pull request this run adds to.
  checkpoint(ctx, "checking that the branch is free");
  const place = await branchToWorkOn(kit, input);
  // The open pull request this run adds to, if any; and whether the run starts on its branch,
  // that pull request's or the one an earlier run saved its work to.
  const continuing = place.kind === "pull" ? place.pull : null;
  const onBranch = place.kind !== "new";
  const from = onBranch ? branch : repo.defaultBranch;

  const trusted = path.join(ctx.workDir, "trusted");
  const agentRoot = path.join(ctx.workDir, "agent");
  const agentRepo = path.join(agentRoot, "repo");
  const reviewDir = path.join(ctx.workDir, "review");
  // In the web app's repository the agent has a browser, and a folder for its screenshots
  // beside its copy, where no file becomes part of the change. The mobile app is told why it
  // has none: a browser cannot show it. See steps/screenshots.ts.
  const kindOfRepo = repositories().find((target) => target.owner === repo.owner && target.name === repo.name)?.kind;
  const shotsDir = ctx.browser !== undefined && kindOfRepo === "web" ? path.join(agentRoot, SCREENSHOTS_DIR) : null;
  const browser: BrowserNote | undefined =
    shotsDir !== null ? { screenshots: shotsDir } : ctx.browser !== undefined && kindOfRepo === "mobile" ? "mobile" : undefined;
  // The agent and the reviewer must be able to reach their own folders through the run's
  // folder, and must not be able to enter the runner's clone.
  await chmod(ctx.workDir, 0o755);
  await mkdir(trusted, { mode: 0o700 });
  await mkdir(agentRoot, { mode: 0o755 });
  if (shotsDir !== null) await mkdir(shotsDir, { mode: 0o755 });
  await mkdir(reviewDir, { mode: 0o755 });

  // 1. The runner's own clone.
  checkpoint(ctx, "cloning the repository");
  await git(
    ctx,
    undefined,
    [
      "clone",
      "--quiet",
      "--no-tags",
      "--single-branch",
      "--depth",
      "50",
      "--branch",
      from,
      "--",
      repo.cloneUrl,
      trusted,
    ],
    { what: "Cloning the repository", token: input.github.token, timeoutMs: 5 * 60_000 },
  );
  let base = (
    await git(ctx, trusted, ["rev-parse", "--verify", "HEAD"], { what: "Reading the base commit" })
  ).stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(base)) throw new Error("The base commit could not be read.");
  // The newest commit of what was cloned: a run that still works from it once its copy is made
  // has the default branch as it is now.
  const cloned = base;
  log.step(`Cloned ${from} at ${base.slice(0, 12)}`);
  // A session goes on from the commit it worked from. A pull request's branch that moved since
  // is not that commit any more: pushing on top of what the session started from would fail.
  if (resume && resume.base !== base) {
    // A run lost right after it pushed the default branch's newest commits, merged in, before it
    // saved again: its work is carried onto that merge (steps/resume.ts).
    const onMerge = onBranch && kept
      ? await carryOnto(kit, { trusted, from: resume.base, onto: base, patch: kept.patch, author: input.author })
      : null;
    if (onMerge !== null && typeof onMerge !== "string" && kept) {
      log.step(`The branch is at ${base.slice(0, 12)}, the merge run ${resume.runId} pushed of ${repo.defaultBranch}'s newest commits: its work goes on from there`);
      kept = { ...kept, patch: onMerge.patch };
      const sum = (data: Buffer) => createHash("sha256").update(data).digest("hex");
      resume = {
        ...resume,
        base,
        patch: onMerge.patch === null ? null : { bytes: onMerge.patch.length, sha256: sum(onMerge.patch) },
      };
    } else if (onBranch) {
      if (typeof onMerge === "string") log.step(`Run ${resume.runId}'s work could not be carried onto the branch as it is now: ${onMerge}`);
      afresh(continuing ? "the pull request's branch has moved on since" : "its branch has moved on since its work was saved");
    } else {
      const kept = resume.base;
      const have = await git(ctx, trusted, ["cat-file", "-e", `${kept}^{commit}`], { what: "Looking for the session's commit" })
        .then(() => true)
        .catch(() => false);
      const fetched =
        have ||
        (await git(ctx, trusted, ["fetch", "--quiet", "--no-tags", "--depth", "1", "origin", kept], {
          what: "Fetching the session's commit",
          token: input.github.token,
          timeoutMs: 2 * 60_000,
        })
          .then(() => true)
          .catch(() => false));
      if (!fetched) afresh("the commit it worked from could not be fetched");
      else {
        await git(ctx, trusted, ["checkout", "--quiet", "-B", from, kept], { what: "Going back to the session's commit" });
        base = kept;
        log.step(`Went back to ${base.slice(0, 12)}, the commit run ${resume.runId}'s session worked from`);
      }
    }
  }
  // What the run works from, for the screen's Working from: see sources.ts.
  const sources = await sourcesOf(input, trusted, ctx.mcpTokens ?? {});
  events.emit({
    kind: "run",
    title: `Cloned ${repo.name}`,
    meta: `${continuing ? `#${continuing.number}` : from} at ${base.slice(0, 7)}`,
    doing: "Preparing the agent's copy",
    from: sources,
  });

  // Files the repository tracks although its own .gitignore names them: a node_modules
  // that was committed, a build folder. Installing and building rewrite them, and none of
  // that is the ticket's work, so they never become part of a change. The list is read
  // here, in the clean clone: the rules are the base commit's, and the agent cannot alter
  // them. Read again whenever the run moves on to another commit (steps/newest.ts).
  let aside = await trackedButIgnored(kit, trusted);

  // 2. The agent's copy: no remote, no credential.
  // --no-hardlinks matters. A local clone normally shares its object files with its source;
  // handing such a copy to the agent user would hand over files of the runner's clone too.
  await git(ctx, undefined, ["clone", "--quiet", "--no-hardlinks", "--", trusted, agentRepo], {
    what: "Copying the repository for the agent",
    timeoutMs: 3 * 60_000,
  });
  await git(ctx, agentRepo, ["remote", "remove", "origin"], { what: "Preparing the agent's copy" });
  if (!onBranch) {
    await git(ctx, agentRepo, ["checkout", "--quiet", "-b", branch], {
      what: "Preparing the agent's copy",
    });
  }
  await handOver(ctx, agentRoot, ctx.agent);
  // The person's long answers and messages, as files Claude reads (long-text.ts): the runner's
  // folder, beside the agent's and outside its copy of the repository, so none is ever committed.
  const answersDir = path.join(ctx.workDir, ANSWERS_DIR);
  await mkdir(answersDir, { mode: 0o755 });
  await chmod(answersDir, 0o755);
  const texts = longTexts(answersDir);
  // The read-only copies of other repositories Claude asks for (context.ts): the runner's folder
  // too, which Claude Code reads and cannot change. Empty until Claude asks; gone with the session.
  const othersDir = path.join(ctx.workDir, OTHERS_DIR);
  await mkdir(othersDir, { mode: 0o755 });
  await chmod(othersDir, 0o755);
  // The tickets' pictures and files (ticket-files.ts), in that folder too, which the copies' end
  // leaves: the run's own, fetched before Claude Code starts, at every start of a worker.
  const ticketFiles = new TicketFiles({
    home: path.join(othersDir, TICKETS_DIR),
    own: issue.key,
    port: filesPortOf(ctx.control),
    fetch: ctx.fetchFiles ?? publicFetch,
    log,
    events,
  });
  ctx.ticketFiles = ticketFiles;

  // The kept session, back where Claude Code looks for it, and the files Claude had changed.
  if (resume && kept) {
    checkpoint(ctx, "picking up the session");
    const why = await pickUpSession(stepKit(ctx), { agentRepo, resume, files: kept });
    if (why !== null) afresh(why);
    else {
      log.step(`Picked up run ${resume.runId}'s session`);
      const when = keptWhen(resume.at);
      events.emit({
        kind: "run",
        title: `Picked up the session of run ${resume.runId}`,
        meta: resume.patch ? "with the files Claude had changed" : undefined,
        note: `Continues run ${resume.runId}, which ${stoppedHow(resume.stop)}${when ? `, from where it was on ${when}` : ""}.`,
        doing: resume.stop ? "Claude Code carries on where it stopped" : "Claude Code carries on with the answers",
      });
    }
  }
  const sessionId = resume?.sessionId ?? ctx.newSessionId?.() ?? randomUUID();

  // The default branch's newest commits, brought into the run's work each time it gets going
  // again: now, when an answer reaches Claude in this container, when the plan's usage limit
  // has reset, and once Claude is done (steps/newest.ts). From here on `base` and `aside` are
  // what the last of them left. No save is made meanwhile, and the next one is against the
  // new commit.
  let saver: Saver | null = null;
  // The repository's whole test suite, which Autopilot runs itself once Claude Code is done (see
  // steps/tests.ts), and the database Claude Code's commands get for its tests (below).
  const suite = ctx.testSuite?.(repo.name) ?? null;
  let claudeDatabase: TestDatabase | undefined;
  // Files that got conflict markers on the way: none may be left in what is pushed.
  const unresolved = new Set<string>();
  // The run's copy could not be put back after a merge that failed: nothing is taken from it.
  let broken: unknown = null;
  const newest = async (moment: Moment, alive: boolean): Promise<Brought> => {
    const bring = async () => {
      const migrations = suite?.database?.migrations;
      const brought = await bringIn(kit, {
        input,
        trusted,
        agentRepo,
        base,
        onBranch,
        ...(continuing ? { pull: continuing } : {}),
        moment,
        alive,
        testDatabase: claudeDatabase,
        ...(migrations ? { watch: [migrations] } : {}),
      });
      if (brought.kind === "merged") {
        base = brought.base;
        aside = brought.aside;
        for (const file of brought.conflicts) unresolved.add(file);
        saver?.moveTo(base, aside);
        // Claude Code's database gets the migrations that came in: made anew, as at the start.
        if (migrations && claudeDatabase && held.database && brought.touched.includes(migrations)) {
          try {
            await held.database.fresh([CLAUDE_DATABASE]);
            const again = ` again, with ${repo.defaultBranch}'s new commits`;
            await migrate(kit, held.database, agentRepo, migrations, held.database.url(CLAUDE_DATABASE), again, 5 * 60_000);
          } catch (error) {
            log.step(`Claude Code's database could not be made anew for the migrations that came in: ${describe(error)}`);
          }
        }
      }
      return brought;
    };
    if (!saver) return bring();
    // A run on a branch pushes a merge when the newest commits come in: its work is saved first,
    // against the commit the branch is at, for a run that picks it up should this worker be lost
    // right after the push.
    if (onBranch) await saver.now();
    return saver.during(bring);
  };
  // What Claude is told of it while it works. Never throws: the session goes on either way.
  const news = async (moment: Moment): Promise<string | null> => {
    if (broken !== null || ctx.stopRequested?.() === true) return null;
    try {
      return broughtText(await newest(moment, true), { main: repo.defaultBranch, onBranch });
    } catch (error) {
      broken = error;
      log.step(`The default branch's new commits left the run's copy in a state Autopilot cannot use: ${describe(error)}`);
      return "Autopilot tried to bring the default branch's new commits into your copy and could not put the copy back as it was. Change nothing more: finish now with outcome cannot_do, and say so.";
    }
  };
  // Claude's work, saved off the machine while it goes: a lost worker loses at most a minute.
  // Made before the default branch's newest commits come in at the start: a run on a branch
  // saves its work before it pushes a merge there, so a worker lost just after that push is
  // picked up, not started afresh (see the catch-up above).
  saver = ctx.sharedDir
    ? new Saver(kit, {
        shared: ctx.sharedDir,
        ticket: issue.key,
        runId: input.runId,
        repo: `${repo.owner}/${repo.name}`,
        branch,
        agentRepo,
        base,
        aside,
        sessionId,
        ...(ctx.saveEveryMs ? { sessionEveryMs: ctx.saveEveryMs.session, changesEveryMs: ctx.saveEveryMs.changes } : {}),
        // What the run goes by, for a run that goes on from this save (SharedSave.skills).
        skills: runSkillsFor(givenSkills, ctx.claudeSkill),
        claude: authorOf(ctx, runSkillsFor(givenSkills, ctx.claudeSkill)),
      })
    : null;
  if (ctx.sharedDir) held.shared = { shared: ctx.sharedDir, ticket: issue.key, runId: input.runId };

  // A first start works from the commit just cloned. Every other start may be behind: a branch
  // that holds earlier work left the default branch a while ago, and a session picked up goes
  // back to the commit it worked from.
  let startNews: string | undefined;
  let moved = false;
  if (onBranch || resume !== null || base !== cloned) {
    checkpoint(ctx, "bringing in the default branch's newest commits");
    const brought = await newest("start", false);
    moved = brought.kind === "merged";
    // A Claude Code that starts now has read nothing yet: it is told only what it could not see.
    if (resume !== null || brought.kind !== "current") {
      startNews = broughtText(brought, { main: repo.defaultBranch, onBranch, fresh: resume === null });
    }
    // An earlier run's work can have been kept before Claude had resolved what came in with
    // such commits: those files still hold the markers, and are held to the same rule.
    const left = (await leftMarked(kit, { input, trusted, agentRepo })).filter((file) => !unresolved.has(file));
    await stopUser(ctx, ctx.agent);
    if (left.length > 0) {
      for (const file of left) unresolved.add(file);
      const shownLeft = left.map((file) => oneLine(file, 200));
      log.step(`${left.length} file(s) still hold conflict markers an earlier run left: ${shownLeft.join(", ")}`);
      events.emit({
        kind: "run",
        title: "An earlier run left conflict markers",
        meta: left.length === 1 ? "1 file" : `${left.length} files`,
        note: head(`${shownLeft.join("\n")}\nClaude resolves them first.`, 1_200),
      });
      startNews = [startNews, leftMarkedText(left, repo.defaultBranch)].filter(Boolean).join(" ");
    }
  }
  let asideShown: string[] = [];
  if (aside.names.size > 0) {
    log.step(`${aside.names.size} tracked file(s) are named by .gitignore and stay out of the change`);
    const all = await git(ctx, trusted, ["ls-files", "--cached", "-z"], {
      what: "Listing the tracked files",
      maxBytes: MAX_LIST_BYTES,
      keep: "head",
    });
    asideShown = asideNames(aside.names, all.truncated ? undefined : names(all.raw));
  }

  // The repository's skills, as the commit the run works from has them, and Autopilot's own
  // beside them; then which one the run uses: see skills.ts.
  checkpoint(ctx, "giving Claude Code its skills");
  const runSkills = runSkillsFor(givenSkills, ctx.claudeSkill);
  const given = await giveSkills(ctx, trusted, runSkills, testCommandOf(suite));
  const skills = [...given.repo, ...given.library];
  const picked = pickedSkill(ctx, runSkills, given);


  // The throwaway database the suite's tests need (postgres.ts). Claude Code's commands get a
  // database of their own there too, with the migrations of the commit the run works from.
  claudeDatabase = suite?.database ? await startDatabase(ctx, kit, held, agentRepo, suite.database.migrations) : undefined;

  // A page of facts about this container, checked now, at the top of Claude's instructions: see facts.ts.
  checkpoint(ctx, "looking at what the container has");
  const facts = await containerFacts(ctx, {
    trusted,
    base,
    suite,
    database: claudeDatabase,
    browser: browser === undefined ? undefined : browser === "mobile" ? "mobile" : "web",
  });

  // The ticket's pictures and files, for Claude to open: a failure is a line in the prompt, never a stop.
  checkpoint(ctx, "fetching the ticket's pictures and files");
  await ticketFiles.fetchOwn();

  // 3. Claude Code, in a session with the person who watches the run: see session.ts. It asks
  // and sends its plan through Autopilot's own tools, and Codex reviews the plan first.
  checkpoint(ctx, "starting Claude Code");
  // Claude Code leaves the time for one run of the whole suite after it.
  const budget = ctx.deadlineAt - ctx.now() - (ctx.reserveMs ?? RESERVE_MS) - (suite ? suite.minutes * 60_000 : 0);
  if (budget < (ctx.minAgentMs ?? MIN_AGENT_MS)) {
    throw new Stop("timed_out", "There was not enough time left to start Claude Code.");
  }
  log.step(`Starting Claude Code${timeFor(budget)}`);
  const mark = newMark();
  // Claude Code reads the code and asks first: the run is in Clarify until it plans or edits.
  events.emit({
    phase: 1,
    kind: "run",
    title: "Started Claude Code",
    ...(Number.isFinite(budget) ? { meta: `${Math.round(budget / 60_000)} min` } : {}),
    doing: "Claude Code is working on the ticket",
  });
  // The whole of earlier long answers, and the answer this session was paused for, as files
  // when long: Claude reads them, and the prompt says where.
  const historyFiles = await historyAnswerFiles(texts, history);
  const answeredText = resume?.answered ? await answeredForClaude(texts, resume.answered) : undefined;
  // What Claude may find out beyond this repository: another ticket's card, a read of another
  // repository with a token that only the runner holds.
  const context = new RunContext({
    calls: contextPortOf(ctx.control),
    home: othersDir,
    copy: cloneCopy({ exec: ctx.exec, env: runnerEnv(ctx), git: RUNNER_GIT, auth: gitAuthEnv, log }),
    others: input.others ?? [],
    log,
    events,
    mark,
    files: ticketFiles,
    ...(ctx.allowLocalRemote ? { allowLocalRemote: true } : {}),
  });
  const filesSection = await ticketFiles.section(mark);
  const session = new Session({
    runId: input.runId,
    port: sessionPortOf(ctx.control),
    context,
    log,
    events,
    now: () => ctx.now(),
    stopRequested: () => ctx.stopRequested?.() === true,
    // Waiting on the person does not use up the run's time: its deadline moves on by as much.
    waited: (ms) => {
      ctx.deadlineAt += ms;
    },
    review: ((reviews) => (plan: PlanText, round: number, earlier: string | null) => lookAtPlan(kit, { input, reviewDir, trusted, commit: () => base, reviews }, plan, round, earlier))(planReviews()),
    // The person's answer gets Claude going again: the default branch's newest commits first.
    news: () => news("answer"),
    // A question asked again is answered from the history, with the whole answer when it was handed.
    ...(history ? { answered: withWholeAnswers(history) } : {}),
    texts,
    pollMs: ctx.sessionPollMs,
    waitMs: ctx.sessionWaitMs,
  });
  // Claude Code's first change of a file is the start of the work itself.
  const working: Events = {
    phase: (index) => events.phase(index),
    doing: (text) => events.doing(text),
    emit: (event) => events.emit(event.kind === "edit" && event.phase === undefined ? { ...event, phase: IMPLEMENT } : event),
  };
  // The screen takes a run's last word on its sources: a Figma server counted on at the clone
  // that Claude Code was not given after all (its gate could not open) is said here.
  const givenTools = (servers: readonly { id: string; url: string }[]) => {
    if (sources.figma !== "design" || servers.some(isFigmaServer)) return;
    events.emit({
      kind: "run",
      title: "Claude Code was not given Figma",
      bad: true,
      from: { ...sources, figma: "unreachable" },
    });
  };
  let claude;
  saver?.start();
  try {
    claude = await withTools(
      ctx,
      input.tools,
      (run) => runClaude(ctx.exec, run),
      {
        command: ctx.claudeCommand,
        cwd: agentRepo,
        uid: ctx.agent.uid,
        gid: ctx.agent.gid,
        env: claudeEnv({
          home: ctx.agent.home,
          path: ctx.path,
          signIn: await ctx.claude.signIn(),
          scrub: ctx.scrubEnv,
          toolTimeoutMs: SESSION_TOOL_TIMEOUT_MS,
          ...(shotsDir !== null && ctx.browser !== undefined ? { browser: { dir: ctx.browser, screenshots: shotsDir } } : {}),
          testDatabase: claudeDatabase,
        }),
        prompt: resume
          ? resumePrompt(input, mark, {
              saved: place.kind === "saved",
              resume,
              moved,
              history,
              historyFiles,
              ...(answeredText === undefined ? {} : { answeredText }),
              ...(startNews ? { news: startNews } : {}),
              facts,
              files: filesSection,
            })
          : agentPrompt(input, mark, asideShown, {
              session: true,
              skills,
              imported: given.imported.given.map((one) => one.name),
              picked,
              browser,
              wholeSuite: suite !== null,
              onSavedWork: place.kind === "saved",
              history,
              historyFiles,
              ...(startNews ? { news: startNews } : {}),
              facts,
              files: filesSection,
            }),
        sessionId,
        resume: resume !== null,
        // So does the reset of the plan's usage limit, after hours of waiting.
        carryOn: () => news("limit"),
        timeoutMs: budget,
        ...(ctx.quietMs === undefined ? {} : { quietMs: ctx.quietMs }),
        ...(ctx.limitMarginMs === undefined ? {} : { limitMarginMs: ctx.limitMarginMs }),
        model: ctx.claudeModel,
        effort: ctx.claudeEffort,
        log,
        events: working,
        doing: "Claude Code is working on the ticket",
        transcript: ctx.transcript,
        ...(ctx.usage ? { usage: { tally: ctx.usage, step: "work" as const } } : {}),
        session,
        ...(shotsDir !== null ? { dirs: [shotsDir] } : {}),
        // The skills' own files, which their SKILL.md says to read, and the person's long
        // answers: see ClaudeRun.readOnlyDirs.
        readOnlyDirs: [...(skills.length > 0 || given.imported.given.length > 0 ? [skillsHome(ctx)] : []), answersDir, othersDir],
      },
      givenTools,
      session,
    );
  } finally {
    // An ask nobody waits for any more is withdrawn: the screens stop asking for it.
    session.finish();
    await saver?.end();
    // The copies of other repositories go with the session: none is kept, none is saved.
    await context.removeCopies();
  }
  await stopUser(ctx, ctx.agent);
  // The copy was left in a state nobody chose (see `news`): nothing of it is kept or pushed.
  if (broken !== null) throw broken;
  // What the agent saw of the pages it changed goes to the person, however the run goes on.
  // Not after a stop: what is left of the task's time is for its end.
  const shots =
    shotsDir !== null && ctx.stopRequested?.() !== true
      ? (await saveScreenshots(kit, shotsDir, ctx.putScreenshot)).shots
      : [];
  // Nobody answered in the time a session waits, and Claude Code was told to finish with its
  // questions. When it did not (it went on, said it was done, or ended badly), the run stops
  // with the questions all the same: nothing it changed after that is pushed.
  const late = session.lateQuestions;
  const finishedAsTold =
    claude.ok && claude.report.outcome === "needs_clarification" && (claude.report.questions ?? []).length > 0;
  // Before the run ends with Claude's questions, out of time, or with Claude Code ended early:
  // Claude's work so far, saved to the branch, and its session, for the ticket's next run to
  // pick up (steps/resume.ts). Not after a stop: what is left is for the end. `paused`: the
  // question nobody answered in time stays open on the run's page. `stop`: why, when not to ask.
  const paused = late !== null && session.leftForLater;
  // `save`: Claude's work is saved to the branch first (a run that stops before it is done). A run
  // that ended otherwise keeps it in the session as a patch, or, once it is in a pull request
  // (`at`), keeps the session at the commit the pull request ends on.
  let keptOnce = false;
  const keep = async (stop?: KeptStop, how: { save?: boolean; at?: string } = {}): Promise<{ paused: boolean; saved: string | null }> => {
    if (ctx.stopRequested?.() === true) {
      // A person's Stop is a cancel: the question is not left open either.
      await session.withdrawLeft();
      return { paused: false, saved: null };
    }
    if (keptOnce) return { paused, saved: null };
    keptOnce = true;
    if (how.at !== undefined) {
      const kept = await keepSession(kit, { agentRepo, base: how.at, saved: true, aside, sessionId, control: ctx.control, put: ctx.putKept, skills: runSkills, ...(stop ? { stop } : {}) });
      held.bucketKept = kept;
      if (kept) events.emit({ kind: "run", title: "Kept Claude's session", note: "A request for changes goes on from it, with what was asked." });
      // The bucket did not get it: the shared disk keeps it instead, at the pull request's commit.
      else if (await saver?.finish({ ...(stop ? { stop } : {}), saved: how.at })) held.sharedKept = true;
      return { paused: false, saved: null };
    }
    // Unfinished work does not go to an open pull request's branch: the session keeps it as a patch.
    const saved = continuing || how.save === false
      ? null
      : await saveWork(kit, {
          trusted,
          agentRepo,
          base,
          aside,
          repo,
          branch,
          onBranch,
          author: input.author,
          message: savedMessage(shown),
          token: async () => {
            const access = await ctx.control.token();
            log.addSecret(access.token);
            return access.token;
          },
        });
    if (saved !== null) {
      events.emit({
        kind: "run",
        title: `Saved Claude's work to ${branch}`,
        meta: saved.slice(0, 7),
        note: "The ticket's next run goes on from here.",
      });
    }
    // The shared disk's last save of the run: what a new worker picks up when this one is lost
    // before the bucket has the session.
    // When the bucket cannot keep the session, the result says this save holds it (RunResult.sharedKept).
    if (await saver?.finish({ ...(stop ? { stop } : {}), ...(saved !== null ? { saved } : {}) })) held.sharedKept = true;
    const kept = await keepSession(kit, {
      agentRepo,
      base: saved ?? base,
      saved: saved !== null,
      aside,
      sessionId,
      control: ctx.control,
      put: ctx.putKept,
      skills: runSkills,
      ...(stop ? { stop } : {}),
    });
    held.bucketKept = kept;
    if (kept) {
      events.emit({
        kind: "run",
        title: "Kept Claude's session",
        note: stop
          ? how.save === false
            ? "The ticket's next run goes on from it."
            : "The ticket's next run picks it up where it stopped."
          : "Once its questions are answered, the ticket's next run picks it up where it stopped.",
      });
    }
    return { paused, saved };
  };
  if (late !== null && !finishedAsTold) {
    events.emit({ kind: "gate", title: "Claude Code has questions", note: late.join("\n"), doing: "Waiting for your answers" });
    const pause = await keep();
    throw new Stop(
      "blocked",
      "Nobody answered Claude Code in the time Autopilot waits for a person, so the run paused with its questions.",
      late,
      pause,
      undefined,
      "question",
    );
  }
  if (!claude.ok) {
    // Out of time, or Claude Code ended before it finished: its work so far is kept all the
    // same, and the ticket's next run carries on from it.
    const pause = await keep(claude.timedOut ? "time_limit" : claude.quiet ? "quiet" : "ended");
    const kept = pause.saved !== null ? " Its work so far is saved to the branch, for the ticket's next run to carry on from." : "";
    throw new Stop(claude.timedOut ? "timed_out" : "failed", `${claude.reason}${kept}`, undefined, pause);
  }
  checkpoint(ctx, "collecting the change");

  let report = claude.report;
  // What Claude left for the ticket's next run goes with the result, however the run ends.
  if (report.notes) held.notes = report.notes;
  // A report that is not "done" ends the run: with Claude's questions, its work and session kept.
  const unlessDone = async (given: AgentReport): Promise<void> => {
    if (given.outcome === "done") return;
    if (given.outcome === "needs_clarification") {
      events.emit({
        kind: "gate",
        title: "Claude Code has questions",
        note: (given.questions ?? []).join("\n"),
        doing: "Waiting for your answers",
      });
    }
    // Could not do it: the session is kept all the same, with what Claude changed as a patch, for
    // the ticket's next run to go on from (Try again, or the ticket sent again).
    const pause = given.outcome === "needs_clarification" ? await keep() : (await keep("cannot_do", { save: false }), undefined);
    const lead =
      given.outcome === "needs_clarification"
        ? "Claude Code needs answers before it can do this ticket."
        : "Claude Code could not do this ticket.";
    throw new Stop(
      "blocked",
      `${lead}\n\n${head(given.summary.trim(), 2_400)}`,
      given.questions,
      pause,
      undefined,
      given.outcome === "needs_clarification" ? "question" : undefined,
    );
  };
  await unlessDone(report);
  // Claude Code is done: whatever it asked or planned on the way, the work is implemented.
  events.phase(IMPLEMENT);
  // From here to the push, a step that fails (the tests, the change's checks, the push) still
  // leaves the session kept, for the ticket's next run to go on from: see runWorker.
  held.keepOnFail = async () => {
    await keep("failed", { save: false });
  };

  // Before the tests and the push: the default branch's newest commits once more (steps/newest.ts).
  // Claude worked for a while, and what is tested and pushed should sit on the code as it is now.
  // When commits came in, the run's own session looks at its change again with them, and reports
  // again. Twice at most: a branch that moves faster than that is caught up with on the pull request.
  for (let round = 1; round <= PUSH_ROUNDS; round++) {
    checkpoint(ctx, "bringing in the default branch's newest commits");
    const brought = await newest("push", false);
    if (brought.kind !== "merged") break;
    const again = await lookAgain(
      kit,
      { input, agentRepo, onBranch, sessionId, testDatabase: claudeDatabase, until: ctx.deadlineAt - (ctx.reserveMs ?? RESERVE_MS) },
      brought,
    );
    if (again === null) break;
    report = again;
    if (report.notes) held.notes = report.notes;
    await unlessDone(report);
  }

  // Autopilot's own run of the whole test suite, and Claude Code's fixes for what the change
  // broke: see steps/tests.ts. The pull request and the ticket say how it went.
  const tested = suite
    ? await testTheChange(kit, {
        input,
        suite,
        trusted,
        agentRepo,
        base,
        baseName: onBranch ? "the branch before this run" : repo.defaultBranch,
        folder: path.join(ctx.workDir, "tests"),
        database: held.database,
        claudeDatabase,
        until: ctx.deadlineAt - (ctx.reserveMs ?? RESERVE_MS),
        // What earlier runs found on the same commit of the default branch: never for a branch,
        // which holds work of Autopilot's own (core's base-failures.ts).
        ...(!onBranch && ctx.control.readBase && ctx.control.keepBase
          ? { known: { readBase: ctx.control.readBase.bind(ctx.control), keepBase: ctx.control.keepBase.bind(ctx.control) } }
          : {}),
      })
    : null;

  // The pull request carries the report in full. The ticket gets the start of each part,
  // short enough that the comment shows all of it.
  const notes = `${head(report.summary.trim(), 1_600)}\n\nChecks: ${head(report.checks.trim(), 800)}${tested ? `\n\n${tested.line}` : ""}`;

  // 4. The agent's work, collected, checked and committed in the runner's clone: see
  // steps/commit.ts. A run that continues a pull request, or builds on saved work, is on its
  // branch already.
  if (!onBranch) {
    await git(ctx, trusted, ["checkout", "--quiet", "-b", branch], { what: "Creating the branch" });
  }
  const change = await collectAndCommit(kit, {
    trusted,
    agentRepo,
    base,
    aside,
    repoName: repo.name,
    author: input.author,
    message: commitMessage(shown),
    unresolved: [...unresolved],
  });
  if (change.kind !== "committed") {
    // Nothing to change: the session is kept all the same, and the ticket's next run goes on from it.
    held.keepOnFail = undefined;
    await keep("no_changes", { save: false });
    return { status: "no_changes", summary: notes };
  }
  const { commit, leftOut } = change;
  // The check of the change's own security (steps/pull-check.ts): its text goes into the pull
  // request's description. It never stops the run, and does nothing when Settings has it off.
  const securityCheck = await checkBeforePull(kit, { repo: `${repo.owner}/${repo.name}`, trusted, commit, until: ctx.deadlineAt - (ctx.reserveMs ?? RESERVE_MS) });

  // 5. The fix, explained by the session that made it: the last step before the pull request
  // (steps/explain.ts). It is held until the pull request has a number, and then kept for the
  // ticket's page. Nothing in it ends the run: without it, the pull request is opened all the same.
  const explains = ctx.control.explained
    ? await ownPlace(kit, { input, trusted, agentRepo, sessionId, base, onBranch })
    : null;
  const explained = explains
    ? await explainOwnFix(kit, explains, {
        commit,
        pull: continuing?.number ?? null,
        since: tested && tested.fixes > 0 ? [sinceTests(tested.fixes)] : [],
        until: ctx.deadlineAt - (ctx.reserveMs ?? RESERVE_MS),
        next: "Pushing the branch",
      })
    : null;

  // 6. Push one branch, by its full name, only on top of it as this run found it: see
  // steps/branch.ts. Then the pull request.
  checkpoint(ctx, "pushing the branch");
  const access = await ctx.control.token();
  log.addSecret(access.token);
  // A pull request that was merged or closed while the run worked takes no more commits.
  if (continuing) {
    await stillOpen(kit, { pull: continuing, token: access.token, owner: repo.owner, name: repo.name, branch });
  }
  await pushBranch(kit, {
    trusted,
    cloneUrl: repo.cloneUrl,
    branch,
    token: access.token,
    after: onBranch ? base : null,
  });
  log.step(`Pushed ${branch} at ${commit.slice(0, 12)}`);
  held.keepOnFail = undefined;
  events.emit({ kind: "run", title: `Pushed ${branch}`, meta: commit.slice(0, 7), doing: "Opening the pull request" });

  let pull;
  if (continuing) {
    pull = continuing;
    log.step(`Added to ${pull.url}`);
    events.emit({ kind: "run", title: `Added to pull request #${pull.number}`, doing: "" });
  } else {
    try {
      pull = await openPullRequest(ctx, {
        token: access.token,
        owner: repo.owner,
        name: repo.name,
        title: pullTitle(shown),
        head: branch,
        base: repo.defaultBranch,
        body: pullBody(shown, report, REVIEW_LATER, (text, max) => log.cleanTail(text, max), leftOut, shots, tested ?? undefined) + securityCheck,
      });
    } catch {
      throw new Stop(
        "failed",
        `The branch \`${branch}\` was pushed, but the pull request could not be opened. Open it by hand, or delete the branch and add the label again.`,
      );
    }
    log.step(`Opened ${pull.url}`);
    events.emit({ kind: "run", title: `Opened pull request #${pull.number}`, step: "pr_opened", doing: "" });
  }

  // 7. CI on the pull request, and a fix for what failed: see steps/checks.ts. Then Codex
  // reviews the pull request as it ends up: see steps/code-review.ts.
  //
  // The pull request is open now, and it stands whatever happens next. A stop from outside,
  // or the run's time limit, ends these steps where they are: the run still ends as having
  // opened the pull request, and says what it did not get to.
  const opened = { status: "pr_opened" as const, prUrl: pull.url, prNumber: pull.number };
  const github = runGitHub(ctx, repo.owner, repo.name, access);
  let checksLine: string | null = null;
  const steps = async () => {
    // The pull request has its number now: the explanation written before it is kept for it.
    if (explained) await keepExplanation(kit, { pull: pull.number, commit, explained });
    const checks = await waitAndFix(kit, {
      input,
      pull,
      trusted,
      agentRepo,
      base,
      aside,
      head: commit,
      patch: change.patch,
      until: ctx.deadlineAt - CODE_REVIEW_MS,
      github,
      testDatabase: claudeDatabase,
      // A fix moves the pull request to another commit: its explanation is written again.
      ...(explains
        ? {
            afterFix: async (fix: { commit: string; attempt: number }) => {
              const again = await explainOwnFix(kit, explains, {
                commit: fix.commit,
                pull: pull.number,
                since: [sinceChecks(fix.attempt, MAX_FIXES)],
                until: ctx.deadlineAt - CODE_REVIEW_MS,
                next: "Waiting for CI",
                phase: 4,
              });
              await keepExplanation(kit, { pull: pull.number, commit: fix.commit, explained: again, phase: 4 });
            },
          }
        : {}),
    });
    checksLine = checks.line;
    // The code review, and its rounds of fixes: each fix tested by Autopilot's own run of the
    // suite, pushed, explained again, and reviewed again (steps/code-review.ts, review-fixes.ts).
    const reviewed = await reviewPullRequest(kit, {
      input,
      reviewDir,
      trusted,
      agentRepo,
      base,
      aside,
      sessionId,
      testDatabase: claudeDatabase,
      patch: checks.patch,
      commit: checks.head,
      pull,
      github,
      retest: suite
        ? (round: number) =>
            testTheChange(kit, {
              input,
              suite,
              trusted,
              agentRepo,
              base,
              baseName: onBranch ? "the branch before this run" : repo.defaultBranch,
              folder: path.join(ctx.workDir, `tests-review-${round}`),
              database: held.database,
              claudeDatabase,
              until: ctx.deadlineAt - CODE_REVIEW_MS,
            })
        : null,
      ...(explains
        ? {
            afterFix: async (fix: { commit: string; round: number }) => {
              const again = await explainOwnFix(kit, explains, {
                commit: fix.commit,
                pull: pull.number,
                since: [sinceReview(fix.round)],
                until: ctx.deadlineAt - CODE_REVIEW_MS,
                next: "Codex is reviewing the change",
                phase: 5,
              });
              await keepExplanation(kit, { pull: pull.number, commit: fix.commit, explained: again, phase: 5 });
            },
          }
        : {}),
    });
    // The session, at the commit the pull request ends on: a request for changes goes on from it.
    await keep("pull_request", { at: reviewed.head });
    const retested = reviewed.rounds.tested ? `\n\n${reviewed.rounds.tested.line}` : "";
    return { ...opened, summary: `${notes}\n\n${checks.line}${retested}\n\n${reviewLines(reviewed)}` };
  };
  try {
    // A stop ends what the steps wait on (see runGitHub, exec in runWorker, and main.ts), so
    // they end by themselves, and what they say comes before the run's end. Only steps that
    // still wait when the end needs the time left are given up: the run ends and reports in the
    // time ECS leaves.
    return await untilStopped(ctx, steps());
  } catch (error) {
    const stopped = ctx.stopRequested?.() === true;
    if (!stopped && !(error instanceof Stop && error.status === "timed_out")) throw error;
    log.step(`Ended after the pull request: ${describe(error)}`);
    const ended: RunResult = {
      ...opened,
      ...(stopped ? { stopped: true } : {}),
      summary: [notes, ...(checksLine === null ? [] : [checksLine]), cutShort(stopped, checksLine !== null)].join("\n\n"),
    };
    CUT_SHORT.add(ended);
    return ended;
  }
}

/**
 * The results of runs a stop or the time limit cut short after their pull request opened, before
 * the checks or Codex's review had finished. Their end says so (see RunEvent.cutShort).
 */
const CUT_SHORT = new WeakSet<RunResult>();

/**
 * What a run that was cut short after its pull request did not get to, in one line. No Codex
 * check line follows: the review did not happen, and that says nothing about Codex.
 */
export function cutShort(stopped: boolean, checked: boolean): string {
  const why = stopped ? "The run was stopped" : "The run reached its time limit";
  return checked
    ? `${why} before Codex reviewed the pull request.`
    : `${why} before the checks on the pull request had finished, so they were not waited for, and Codex did not review it.`;
}

/**
 * A planning run. The agent gets one copy of each repository, side by side, and says which
 * of them the ticket needs and what has to change in each.
 *
 * The copies are cloned by the runner and then handed to the agent without a remote. The
 * token that cloned them reached git through its environment for that one command, so no
 * copy holds it, and it could only read in the first place. Whatever the agent does to its
 * copies stays there: this run collects no change and pushes nothing.
 */
async function planAttempt(ctx: RunnerContext, input: PlanInput): Promise<RunResult> {
  const { log } = ctx;
  const { issue, repos } = input;
  const names = repos.map((repo) => repo.name);
  log.step(`Run ${input.runId}: checking which repository ${issue.key} needs, over ${names.join(", ")}`);
  (ctx.events ?? NO_EVENTS).emit({
    kind: "run",
    title: `Finding which repository the ticket needs, across ${names.join(", ")}`,
    doing: "Claude Code is looking over the repositories",
  });

  const agentRoot = path.join(ctx.workDir, "agent");
  const copies = path.join(agentRoot, "repos");
  await chmod(ctx.workDir, 0o755);
  await mkdir(agentRoot, { mode: 0o755 });
  await mkdir(copies, { mode: 0o755 });

  for (const repo of repos) {
    checkpoint(ctx, `cloning ${repo.name}`);
    const expected = `https://github.com/${repo.owner}/${repo.name}.git`;
    if (repo.cloneUrl !== expected && !ctx.allowLocalRemote) {
      throw new Error("The clone address is not the repository's address on GitHub.");
    }
    const copy = path.join(copies, repo.name);
    // The newest commit is enough to plan from.
    await git(
      ctx,
      undefined,
      [
        "clone",
        "--quiet",
        "--no-tags",
        "--single-branch",
        "--depth",
        "1",
        "--branch",
        repo.defaultBranch,
        "--",
        repo.cloneUrl,
        copy,
      ],
      { what: `Cloning ${repo.name}`, token: input.github.token, timeoutMs: 5 * 60_000 },
    );
    await git(ctx, copy, ["remote", "remove", "origin"], {
      what: `Preparing the copy of ${repo.name}`,
    });
  }
  log.step(`Cloned ${names.join(", ")}`);
  await handOver(ctx, agentRoot, ctx.agent);

  checkpoint(ctx, "starting Claude Code");
  const budget = ctx.deadlineAt - ctx.now() - (ctx.planReserveMs ?? PLAN_RESERVE_MS);
  if (budget < (ctx.minAgentMs ?? MIN_AGENT_MS)) {
    throw new Stop("timed_out", "There was not enough time left to start Claude Code.");
  }
  log.step(`Starting Claude Code${timeFor(budget)} to plan`);
  // At the plan's usage limit it waits for the reset, and is asked again (steps/plan-limit.ts).
  const until = ctx.deadlineAt - (ctx.planReserveMs ?? PLAN_RESERVE_MS);
  const doing = "Claude Code is looking over the repositories";
  const claude = await throughLimit(stepKit(ctx), { prompt: planPrompt(input), resumed: false, until, doing, afresh: ASKED_AGAIN, step: "plan" }, async (asked) => runClaude(
    ctx.exec,
    {
      command: ctx.claudeCommand,
      cwd: copies,
      uid: ctx.agent.uid,
      gid: ctx.agent.gid,
      env: claudeEnv({
        home: ctx.agent.home,
        path: ctx.path,
        signIn: await ctx.claude.signIn(),
        scrub: ctx.scrubEnv,
      }),
      prompt: asked,
      timeoutMs: Math.max(1_000, until - ctx.now()),
      model: ctx.claudeModel,
      effort: ctx.claudeEffort,
      log,
      events: ctx.events,
      doing,
      transcript: ctx.transcript,
      ...(ctx.usage ? { usage: { tally: ctx.usage, step: "plan" as const } } : {}),
    },
    {
      schema: planSchema(names, input.chosen !== undefined),
      tools: PLAN_TOOLS,
      read: parsePlanReport,
      missing: "Claude Code finished but did not return its plan.",
    },
  ));
  await stopUser(ctx, ctx.agent);
  if (!claude.ok) throw new Stop(claude.timedOut ? "timed_out" : "failed", claude.reason);

  const report = claude.report;
  const account = head(report.summary.trim(), 2_400);
  const keyOf = (name: string) => repos.find((repo) => repo.name === name)?.key;
  // The person picked: their pick decides. Parts in other repositories are left out, and when the
  // check named none of the picked ones, each picked one is a part of its own. Answered in their
  // own words alone, the check goes by the words and its own reading, and is not offered to ask again.
  const chosen = input.chosen && input.chosen.repos.length > 0 ? input.chosen.repos : null;
  if (report.outcome === "needs_repository" && input.chosen !== undefined && chosen === null) {
    // Asked anyway: the same question again would cost the person another answer and another run.
    log.step("Could not tell the repository, even with the person's answer");
    throw new Stop("blocked", `Claude Code could not tell which repository this ticket needs, even with your answer.\n\n${account}`.trim(), report.outside);
  }
  if (report.outcome === "needs_repository" && chosen === null) {
    // Its question goes to the person with the candidates as options (the control function keeps
    // it as a question left for later); the ticket's next check has the answer.
    const candidates = report.candidates.flatMap((one) => {
      const repo = keyOf(one.repository);
      return repo ? [{ repo, why: log.clean(one.why).replace(/\s+/g, " ").trim().slice(0, MAX_CANDIDATE_WHY) }] : [];
    });
    log.step(`Could not tell the repository: asking between ${candidates.map((one) => one.repo).join(", ") || "all of them"}`);
    return {
      status: "blocked",
      summary: `${CHECK_ASKS}\n\n${account}`.trim(),
      details: [REPO_QUESTION],
      candidates,
      reason: "question",
    };
  }
  if (report.outcome === "not_for_autopilot") {
    throw new Stop(
      "blocked",
      `Claude Code found nothing to change in ${names.join(", ")}.\n\n${account}`,
      report.outside,
    );
  }

  let parts = report.outcome === "plan" ? report.parts : [];
  if (chosen !== null) {
    parts = parts.filter((part) => {
      const key = keyOf(part.repository);
      return key !== undefined && chosen.includes(key);
    });
    if (parts.length === 0) {
      parts = chosen.flatMap((key) => {
        const repo = repos.find((one) => one.key === key);
        return repo ? [{ repository: repo.name, task: `The person picked this repository for the ticket. Do the ticket's work that belongs here.`, askAbout: [] }] : [];
      });
    }
  }

  // The agent wrote these texts, and they go on the ticket and into other runs' prompts.
  // Credentials are taken out here, before the plan leaves the container.
  const plan = readPlan({
    summary: log.clean(report.summary),
    parts: parts.map((part) => ({
      repo: keyOf(part.repository),
      task: log.clean(part.task),
      askAbout: part.askAbout.map((item) => log.clean(item)),
    })),
    outside: report.outside.map((item) => log.clean(item)),
  });
  if (typeof plan === "string") {
    throw new Stop("failed", `Claude Code returned a plan that cannot be used: ${plan}.`);
  }
  log.step(`Picked ${plan.parts.length} repositor${plan.parts.length === 1 ? "y" : "ies"}: ${plan.parts.map((part) => part.repo).join(", ")}`);
  return {
    status: "planned",
    summary: account || `Picked ${plan.parts.length} repositor${plan.parts.length === 1 ? "y" : "ies"}.`,
    plan,
  };
}

/**
 * The branch is pushed by now, and a branch without a pull request blocks the next try on
 * the same ticket. So one failed call does not end it: a failure that may pass is tried again.
 *
 * The control function opens it (POST /runs/pull), in the name of the run's person where it
 * can: asked again, it gives back the one it opened, so an answer lost on the way back costs
 * nothing. A control function from before it did that has no such call: then the worker opens it
 * itself with the App's token, as it always did, and GitHub is asked whether it is there after
 * all when a call fails.
 */
async function openPullRequest(
  ctx: RunnerContext,
  request: PullRequest,
): Promise<{ url: string; number: number }> {
  const waits = [3_000, 10_000];
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const asked = ctx.control.openPull?.bind(ctx.control);
  if (asked) {
    const { title, head, base, body } = request;
    for (let attempt = 0; ; attempt++) {
      try {
        const opened = await asked({ title, head, base, body });
        if (opened === null) break;
        ctx.log.step(`The pull request is in ${opened.as === "person" ? "the name of the person whose run it is" : "Autopilot's own name"}`);
        return { url: opened.url, number: opened.number };
      } catch (error) {
        ctx.log.step(`Opening the pull request failed: ${describe(error)}`);
        const refused = error instanceof HttpError && error.status < 500 && error.status !== 429;
        const wait = waits[attempt];
        if (refused || wait === undefined || ctx.now() + wait >= ctx.deadlineAt) throw error;
        await sleep(wait);
      }
    }
    ctx.log.step("The control function opens no pull requests: the run opens it itself");
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await ctx.openPull(request);
    } catch (error) {
      ctx.log.step(`Opening the pull request failed: ${describe(error)}`);
      const there = await ctx.findPull(request).catch(() => null);
      if (there) {
        ctx.log.step("The pull request is there all the same");
        return there;
      }
      const refused = error instanceof HttpError && error.status < 500 && error.status !== 429;
      const wait = waits[attempt];
      if (refused || wait === undefined || ctx.now() + wait >= ctx.deadlineAt) throw error;
      await sleep(wait);
    }
  }
}

// --- git, as the runner ---------------------------------------------------------------

/** Settings for every git command the runner runs: no hooks, no helpers, no surprises. */
const RUNNER_GIT = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "gc.auto=0",
  "-c",
  "advice.detachedHead=false",
];

/**
 * The GitHub token reaches git through its environment, for one command at a time. It is
 * never in a URL, in a config file or in the arguments, which other users can read.
 */
export function gitAuthEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

function runnerEnv(ctx: RunnerContext): Record<string, string> {
  return {
    PATH: ctx.path,
    HOME: ctx.home,
    LANG: "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

async function git(
  ctx: RunnerContext,
  cwd: string | undefined,
  args: string[],
  options: {
    what: string;
    token?: string;
    input?: Buffer;
    timeoutMs?: number;
    maxBytes?: number;
    keep?: "head" | "tail";
    allow?: readonly number[];
  },
): Promise<ExecResult> {
  const env = options.token
    ? { ...runnerEnv(ctx), ...gitAuthEnv(options.token) }
    : runnerEnv(ctx);
  const run = await ctx.exec("git", [...RUNNER_GIT, ...args], {
    cwd,
    env,
    input: options.input,
    timeoutMs: within(ctx, options.timeoutMs ?? 60_000),
    maxBytes: options.maxBytes,
    keep: options.keep,
  });
  // An exit code the caller reads as an answer (see GitOptions.allow), unless the time ran out.
  if (run.code !== 0 && !(run.code !== null && !run.timedOut && options.allow?.includes(run.code))) {
    ctx.log.output(options.what, run.stderr || run.stdout);
    throw new Error(`${options.what} failed${run.timedOut ? " (out of time)" : ""}.`);
  }
  return run;
}

/**
 * The set-aside files in as few names as say it truthfully, for the agent. A folder stands
 * for its files only when every file the repository tracks in it is set aside: "build/",
 * "node_modules/". Anywhere else the file is named itself.
 *
 * In the first real run (ENG-611) the web repository's one `src/.DS_Store` was shown as
 * `src/`, and the agent reported that `src/` was ignored.
 *
 * `tracked` is every tracked file. Without it no folder can be vouched for, and each file
 * is named itself.
 */
export function asideNames(
  aside: ReadonlySet<string>,
  tracked: Iterable<string> | undefined,
): string[] {
  if (tracked === undefined) return [...aside].sort();
  // The folders that hold a tracked file which is not set aside.
  const mixed = new Set<string>();
  for (const name of tracked) {
    if (aside.has(name)) continue;
    for (let cut = name.indexOf("/"); cut !== -1; cut = name.indexOf("/", cut + 1)) {
      mixed.add(name.slice(0, cut + 1));
    }
  }
  const folders = new Set<string>();
  const files: string[] = [];
  for (const name of aside) {
    // The highest folder that holds nothing else.
    let folder: string | undefined;
    for (let cut = name.indexOf("/"); cut !== -1; cut = name.indexOf("/", cut + 1)) {
      const candidate = name.slice(0, cut + 1);
      if (!mixed.has(candidate)) {
        folder = candidate;
        break;
      }
    }
    if (folder === undefined) files.push(name);
    else folders.add(folder);
  }
  // Folders first: they are what fills `git status` after an install.
  return [...[...folders].sort(), ...files.sort()];
}

// --- the session ----------------------------------------------------------------------

/** The control function's route for a ticket's pictures and files, when it has one. */
function filesPortOf(control: RunnerContext["control"]): FilesPort | null {
  const { ticketFiles } = control;
  if (!ticketFiles) return null;
  return { ticketFiles: (ticket) => ticketFiles.call(control, ticket) };
}

/** The control function's routes for another ticket's card and a read of another repository, when it has both. */
function contextPortOf(control: RunnerContext["control"]): ContextPort | null {
  const { lookUp, readRepository } = control;
  if (!lookUp || !readRepository) return null;
  return {
    lookUp: (key) => lookUp.call(control, key),
    readRepository: (ask) => readRepository.call(control, ask),
  };
}

/** The control function's session routes, when the run's control port has them all. */
function sessionPortOf(control: RunnerContext["control"]): SessionPort | null {
  const { openAsk, closeAsk, parkAsk, answer, messages } = control;
  if (!openAsk || !closeAsk || !answer || !messages) return null;
  return {
    openAsk: (ask) => openAsk.call(control, ask),
    closeAsk: (askId) => closeAsk.call(control, askId),
    // A control function without it withdraws the ask instead: the run stops with its questions as before.
    parkAsk: (askId) => (parkAsk ?? closeAsk).call(control, askId),
    answer: (askId) => answer.call(control, askId),
    messages: (after) => messages.call(control, after),
  };
}

/**
 * Which skill the run uses (chooseSkill, the design's table "Which skill a run uses"), said in
 * the log and on the `run` event with its skill line, which the run page shows under the title.
 * A pick that is not used is said first, and the run goes as if none was picked.
 */
/** The author Claude Code works as: the model and effort the task was started with, or the repository's binding. */
const authorOf = (ctx: RunnerContext, skills: RunSkills): { model: string; effort: string } => ({
  model: ctx.claudeModel ?? skills.bindings.author.model,
  effort: ctx.claudeEffort ?? skills.bindings.author.effort,
});

function pickedSkill(ctx: RunnerContext, skills: RunSkills, given: GivenSkills): SkillUse {
  const staged = { given: given.imported.given.map((one) => one.name), leftOut: given.imported.leftOut };
  const use = skillUseOf(skills, given.repo, given.carried, staged);
  const author = {
    model: ctx.claudeModel ?? skills.bindings.author.model,
    effort: ctx.claudeEffort ?? skills.bindings.author.effort,
  };
  // A picked import that was left out is said once, as the missed pick, not again as left out.
  const leftOut = given.imported.leftOut.filter((one) => one.name !== use.missed?.skill);
  const line = {
    ...skillLineOf(use, skills, author),
    ...(given.imported.given.length > 0 ? { imported: given.imported.given } : {}),
    ...(leftOut.length > 0 ? { importsLeftOut: leftOut } : {}),
  };
  // An imported skill's name is the outside world's word: the log never says it.
  const importNames = new Set([...(skills.imported ?? []), ...(skills.runImports ?? []).map((one) => one.name)]);
  const named = (name: string) => (importNames.has(name) ? "an imported skill" : name);
  if (use.missed) {
    const why = use.missed.why === "off" ? "is switched off for this repository" : use.missed.why === "gone" ? "is not among the skills given to Claude Code" : `is not given (${use.missed.why})`;
    ctx.log.step(`The skill picked for this ticket, ${named(use.missed.skill)}, ${why}: Autopilot decides`);
  }
  ctx.log.step(
    use.why === "repository"
      ? `Claude Code picks the repository's skill that fits${use.fallback ? `, or else ${named(use.fallback)}` : ""}`
      : use.skill === null
        ? "Claude Code uses no skill"
        : `Claude Code loads ${use.owner === "imported" ? "an imported skill" : `the skill ${use.skill}`} first${use.why === "picked" ? ": it was picked when the ticket was sent" : ": the repository's default"}`,
  );
  // A run with no library and no skill of the repository, and none picked, has nothing to say.
  if (use.why !== "none" || use.missed || given.carried.length > 0 || given.imported.given.length + given.imported.leftOut.length > 0) {
    (ctx.events ?? NO_EVENTS).emit({ phase: 0, kind: "run", ...skillLineEvent(line), skillLine: line });
  }
  return use;
}

interface GivenSkills {
  /** The repository's skills given to Claude Code, by name. */
  repo: string[];
  /** Autopilot's skills given to Claude Code, by name: the library's, less those switched off. */
  library: string[];
  /** The library's skills the image carries, switched off or not: chooseSkill tells off from gone by them. */
  carried: string[];
  /** The imported skills given, and those left out with why (stageImported). */
  imported: StagedImports;
}

/**
 * The imported skills the run's input names (RunSkills.runImports), staged beside the others only
 * when this task's Claude Code reaches the API through the relay: the verdict decideSignIn made
 * before anything else ran (claude-access.ts). Without it, no copy is even asked for, and the run's
 * page says each was left out and why. Their names stay out of the log: they are the outside
 * world's words.
 */
async function giveImports(
  ctx: RunnerContext,
  skills: RunSkills,
  staging: string,
  taken: { repo: readonly string[]; library: readonly string[] },
): Promise<StagedImports> {
  const imports = skills.runImports ?? [];
  // Those the control function could not give as the run started: said first, as left out.
  const missing = skills.importsMissing ?? [];
  if (missing.length > 0) ctx.log.step(`${missing.length} imported skill(s) left out as the run started: ${missing.map((one) => one.why).join(", ")}`);
  if (imports.length === 0) return { given: [], leftOut: missing.map((one) => ({ ...one })) };
  const verdict = ctx.claude.throughRelay();
  const handed =
    verdict === null
      ? imports.map((run) => ({ run, value: null }))
      : await Promise.all(imports.map(async (run) => ({ run, value: ctx.control.skillCopy ? await ctx.control.skillCopy(run.copy) : null })));
  const staged = await stageImported(verdict, handed, staging, taken);
  if (verdict === null) ctx.log.step(`${imports.length} imported skill(s) left out: Claude's sign-in is within the agent's reach in this run`);
  else if (staged.leftOut.length > 0) ctx.log.step(`${staged.leftOut.length} imported skill(s) left out: ${staged.leftOut.map((one) => one.why).join(", ")}`);
  return { given: staged.given, leftOut: [...missing.map((one) => ({ ...one })), ...staged.leftOut] };
}

/**
 * Gives Claude Code the repository's skills and Autopilot's own: read from the runner's clone
 * (stageSkills) and the image's library (stageLibrary, placeholders filled, those switched off
 * for the repository left out) into a folder of the runner's, then copied into the agent's
 * ~/.claude/skills by the agent itself. Never into the repository's tree. A run whose skills
 * cannot be given goes on without them.
 */
async function giveSkills(ctx: RunnerContext, trusted: string, skills: RunSkills, test: string | null): Promise<GivenSkills> {
  const { log } = ctx;
  const none: GivenSkills = { repo: [], library: [], carried: [], imported: { given: [], leftOut: [] } };
  const staging = path.join(ctx.workDir, "skills");
  let given: GivenSkills;
  try {
    await mkdir(staging, { mode: 0o755 });
    const staged = await stageSkills(trusted, staging);
    for (const why of staged.leftOut) log.step(`Left out a skill of the repository: ${why}`);
    const library = ctx.skillsDir
      ? await stageLibrary(ctx.skillsDir, staging, { off: skills.off, values: placeholderValues(skills.invariants, test) })
      : { carried: [], names: [], leftOut: [] };
    for (const why of library.leftOut) log.step(`Left out a skill of Autopilot's library: ${why}`);
    const off = library.carried.filter((name) => skills.off.includes(name));
    if (off.length > 0) log.step(`Switched off for this repository: ${off.join(", ")}`);
    const imported = await giveImports(ctx, skills, staging, { repo: staged.names, library: library.carried });
    given = { repo: staged.names, library: library.names, carried: library.carried, imported };
  } catch (error) {
    log.step(`The skills could not be read: ${describe(error)}`);
    return none;
  }
  if (given.repo.length + given.library.length + given.imported.given.length === 0) return given;
  const target = skillsHome(ctx);
  const as = {
    uid: ctx.agent.uid,
    gid: ctx.agent.gid,
    env: { PATH: ctx.path, HOME: ctx.agent.home, LANG: "C.UTF-8" },
    timeoutMs: within(ctx, 60_000),
  };
  const made = await ctx.exec("mkdir", ["-p", "--", target], as);
  const copied = made.code === 0 ? await ctx.exec("cp", ["-R", "--", `${staging}/.`, target], as) : made;
  if (copied.code !== 0) {
    log.output("Copying the skills", copied.stderr || copied.stdout);
    return none;
  }
  if (given.library.length > 0) log.step(`Claude Code may use Autopilot's skills: ${given.library.join(", ")}`);
  if (given.imported.given.length > 0) log.step(`Claude Code may use ${given.imported.given.length} imported skill(s)`);
  const names = given.repo;
  if (names.length > 0) {
    log.step(`Claude Code may use the repository's skills: ${names.join(", ")}`);
    (ctx.events ?? NO_EVENTS).emit({
      kind: "run",
      title: names.length === 1 ? "Claude Code may use 1 skill of the repository" : `Claude Code may use ${names.length} skills of the repository`,
      note: names.join(", "),
    });
  }
  return given;
}

/**
 * The page of facts about the container (facts.ts): its tools, checked as the agent, the run's
 * database, and the repository's suite and root files, read from the runner's own clone. Never
 * throws: a check that fails leaves its part out, and the run goes on.
 */
async function containerFacts(
  ctx: RunnerContext,
  at: { trusted: string; base: string; suite: TestSuite | null; database: TestDatabase | undefined; browser?: "web" | "mobile" },
): Promise<string | undefined> {
  const started = ctx.now();
  try {
    const probed = await probeTools(
      ctx.exec,
      {
        env: { PATH: ctx.path, HOME: ctx.agent.home, LANG: "C.UTF-8", ...(ctx.browser ? { NODE_PATH: `${ctx.browser}/node_modules` } : {}) },
        uid: ctx.agent.uid,
        gid: ctx.agent.gid,
      },
      ctx.toolProbes,
    );
    const listed = await git(ctx, at.trusted, ["ls-tree", "-z", "--name-only", at.base], {
      what: "Listing the repository's root",
      maxBytes: 1_000_000,
      keep: "head",
    }).catch(() => null);
    const page = factsPage({
      ...probed,
      suite: at.suite,
      ...(at.database?.about ? { database: at.database.about } : {}),
      databaseFailed: at.suite?.database !== undefined && at.database === undefined,
      rootNames: listed ? listed.stdout.split("\u0000").filter(Boolean) : [],
      ...(at.browser ? { browser: at.browser } : {}),
    });
    const missing = probed.tools.filter((tool) => tool.version === undefined).length;
    ctx.log.step(`Looked at the container in ${ctx.now() - started} ms: ${probed.tools.length - missing} tools here, ${missing} not`);
    return page;
  } catch (error) {
    ctx.log.step(`The container could not be looked at: ${describe(error)}`);
    return undefined;
  }
}

/** Where the agent's Claude Code finds the repository's skills: its ~/.claude/skills. */
const skillsHome = (ctx: RunnerContext) => path.join(ctx.agent.home, ".claude", "skills");

/**
 * Starts the run's database for a suite that needs one (postgres.ts), and makes Claude Code's:
 * fresh, with the repository's migrations applied as its developers apply them. Returns it for
 * Claude Code's commands: its address, and GOFLAGS, so that their go test gives each package a
 * copy of it of its own, as Autopilot's own runs do (see ownDatabaseFlags). A run whose database
 * cannot be started goes on without one: the tests that need it skip, as they did before there
 * was one.
 */
async function startDatabase(
  ctx: RunnerContext,
  kit: StepKit,
  held: Held,
  agentRepo: string,
  migrations: string,
): Promise<TestDatabase | undefined> {
  const { log } = ctx;
  const events = ctx.events ?? NO_EVENTS;
  if (!ctx.postgres) return undefined;
  checkpoint(ctx, "starting the test database");
  try {
    held.database = await Postgres.start(
      { exec: ctx.exec, log, path: ctx.path, within: (ms) => within(ctx, ms) },
      ctx.postgres,
      path.join(ctx.workDir, "postgres"),
    );
    await held.database.fresh([FIXED_DATABASE, CLAUDE_DATABASE]);
    const url = held.database.url(CLAUDE_DATABASE);
    const migrated = await migrate(kit, held.database, agentRepo, migrations, url, "", 5 * 60_000);
    const goFlags = await ownDatabaseFlags(kit, held.database.psql, ctx.workDir);
    if (goFlags !== undefined) log.step(`Claude Code's go test gives each package a copy of the database: GOFLAGS=${goFlags}`);
    // A fresh copy on demand, for the agent's own scratch tests: see facts.ts.
    const scratch = await writeScratchProgram(ctx.workDir, held.database.psql);
    events.emit({
      kind: "run",
      title: "Started Postgres for the tests",
      meta: `Postgres ${held.database.version}`,
      note: migrated.ok
        ? `A fresh database, with the ${migrated.applied} migrations of ${migrations} applied. Claude Code's commands find it in TEST_DATABASE_URL.`
        : `A fresh database. Its migrations did not all apply: ${migrated.output.split("\n")[0] ?? ""}`,
      ...(migrated.ok ? {} : { bad: true }),
    });
    return {
      url,
      ...(goFlags === undefined ? {} : { goFlags }),
      about: {
        version: held.database.version,
        at: `127.0.0.1:${ctx.postgres.port}`,
        migrations,
        psql: held.database.psql,
        perPackage: goFlags !== undefined,
        ...(scratch === undefined ? {} : { scratch }),
      },
    };
  } catch (error) {
    log.step(`Postgres could not be started for the tests: ${describe(error)}`);
    events.emit({ kind: "run", title: "Could not start Postgres for the tests", note: describe(error), bad: true });
    const started = held.database;
    held.database = null;
    if (started) await started.stop().catch(() => undefined);
    return undefined;
  }
}

// --- small helpers --------------------------------------------------------------------

/** What the runner lends the pipeline's steps: see steps/kit.ts. */
function stepKit(ctx: RunnerContext): StepKit {
  return {
    ctx,
    events: ctx.events ?? NO_EVENTS,
    git: (cwd, args, options) => git(ctx, cwd, args, options),
    within: (ms) => within(ctx, ms),
    checkpoint: (before) => checkpoint(ctx, before),
    handOver: (folder, to) => handOver(ctx, folder, to),
    stopUser: (who) => stopUser(ctx, who),
    stop: (status, summary, details, extra) => new Stop(status, summary, details, undefined, extra?.pullOver, extra?.reason),
    describe,
    sleep: ctx.sleep ?? ((ms) => pause(ms, ctx.stopRequested)),
  };
}

/**
 * Waits for a promise, but once the task has been told to stop (before or while it waits) no
 * later than `reserveMs` before the stop's deadline, and, when `maxMs` is given, never more than
 * that after the stop, or after the wait began if the stop came first. True when the promise
 * settled in time. The caller ends what it gave up.
 */
function beforeStopDeadline(
  ctx: RunnerContext,
  promise: Promise<unknown>,
  reserveMs: number,
  maxMs?: number,
): Promise<boolean> {
  return new Promise<boolean>((done) => {
    let over = false;
    // When this wait first saw the stop.
    let since: number | null = null;
    const finish = (settled: boolean) => {
      if (over) return;
      over = true;
      done(settled);
    };
    promise.then(
      () => finish(true),
      () => finish(true),
    );
    const look = () => {
      if (over) return;
      const deadline = ctx.stopDeadline?.() ?? null;
      if (deadline !== null && ctx.now() >= deadline - reserveMs) return finish(false);
      if (maxMs !== undefined && ctx.stopRequested?.() === true) {
        since ??= ctx.now();
        if (ctx.now() - since >= maxMs) return finish(false);
      }
      setTimeout(look, 200).unref?.();
    };
    look();
  });
}

/**
 * Waits for the steps a promise stands for, through a stop too: a stop ends what they wait on
 * (see stoppable in steps/github.ts, and exec in runWorker), so they end by themselves, and
 * the run's end follows what they say. Only if they still go on when the end of the run needs
 * the time left before the stop's deadline are they given up, and it fails as stopped. What
 * of them goes on after that cannot start a program, and the screen hears nothing of it.
 */
function untilStopped<T>(ctx: RunnerContext, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let over = false;
    promise.then(
      (value) => {
        if (over) return;
        over = true;
        resolve(value);
      },
      (error: unknown) => {
        if (over) return;
        over = true;
        reject(error);
      },
    );
    const look = () => {
      if (over) return;
      const deadline = ctx.stopDeadline?.() ?? null;
      if (deadline !== null && ctx.now() >= deadline - STOP_ENDING_MS) {
        over = true;
        reject(new Stop("failed", "The task was stopped from outside."));
        return;
      }
      setTimeout(look, 200).unref?.();
    };
    look();
  });
}

/** Waits for a promise, but no longer than `ms`. What it does after that is not waited for. */
/** What `promise` gives, or `late` once `ms` have gone by without it. */
function withinDeadline<T, L>(promise: Promise<T>, ms: number, late: L): Promise<T | L> {
  return new Promise<T | L>((done, fail) => {
    const timer = setTimeout(() => done(late), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        done(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        fail(error);
      },
    );
  });
}

function atMost(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    promise.then(
      () => {
        clearTimeout(timer);
        done();
      },
      () => {
        clearTimeout(timer);
        done();
      },
    );
  });
}

/**
 * Waits, and wakes early once the task is told to stop: ECS kills the task about 30 seconds
 * after asking, and the run still has to end its screen and report in that time.
 */
function pause(ms: number, stopRequested?: () => boolean): Promise<void> {
  return new Promise<void>((done) => {
    const started = Date.now();
    const tick = () => {
      const left = ms - (Date.now() - started);
      if (left <= 0 || stopRequested?.()) return done();
      setTimeout(tick, Math.min(left, 500));
    };
    tick();
  });
}

/** No step gets more time than the run has left. */
function within(ctx: RunnerContext, ms: number): number {
  return Math.max(1_000, Math.min(ms, ctx.deadlineAt - ctx.now()));
}

function checkpoint(ctx: RunnerContext, before: string): void {
  if (ctx.stopRequested?.()) {
    throw new Stop("failed", `The task was stopped from outside before ${before}.`);
  }
  if (ctx.now() >= ctx.deadlineAt) {
    throw new Stop("timed_out", `The run reached its time limit before ${before}.`);
  }
}

/** Gives a folder to another user. Done before that user's program starts, never after. */
async function handOver(ctx: RunnerContext, folder: string, to: Identity): Promise<void> {
  if (to.uid === undefined) return;
  const owner = `${to.uid}:${to.gid ?? to.uid}`;
  const run = await ctx.exec("chown", ["-R", owner, folder], {
    env: runnerEnv(ctx),
    timeoutMs: within(ctx, 2 * 60_000),
  });
  if (run.code !== 0) {
    ctx.log.output("chown", run.stderr);
    throw new Error("A working folder could not be handed to its user.");
  }
}

/** Ends every process of a user, so nothing of the agent's is still running or writing. */
async function stopUser(ctx: RunnerContext, who: Identity): Promise<void> {
  if (who.uid === undefined) return;
  try {
    await ctx.exec("pkill", ["-KILL", "-U", String(who.uid)], {
      env: runnerEnv(ctx),
      timeoutMs: 10_000,
    });
  } catch {
    // pkill missing: the container ends with the run anyway.
  }
}

function describe(error: unknown): string {
  if (error instanceof HttpError) {
    return `${error.service} answered ${error.status}: ${error.bodySnippet}`.slice(0, 400);
  }
  if (error instanceof Error) return error.message.slice(0, 400);
  return "Unknown error";
}

/** How a result ends the live run screen: one of four endings, and a line for it. */
export function endOf(
  result: RunResult,
  stopped: boolean,
): { status: "done" | "needs_input" | "failed" | "cancelled"; title: string } {
  // What was done stands: a stop that arrives after the pull request is open keeps it.
  switch (result.status) {
    case "pr_opened":
      return { status: "done", title: stopped ? "Opened a pull request, then was stopped" : "Opened a pull request" };
    case "no_changes":
      return { status: "done", title: "Finished without changing any files" };
    case "planned":
      return { status: "done", title: "Planned the ticket" };
  }
  if (stopped) return { status: "cancelled", title: "The run was stopped" };
  switch (result.status) {
    case "blocked":
      // Not "stopped": that is what a person's Stop says.
      return { status: "needs_input", title: "Ended without pushing anything" };
    case "timed_out":
      return { status: "failed", title: "Stopped at the time limit" };
    default:
      return { status: "failed", title: "Could not finish this run" };
  }
}
