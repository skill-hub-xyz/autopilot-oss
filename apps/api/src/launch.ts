import { createHash } from "node:crypto";
import {
  CHECK_CLAUDE,
  MAX_ROUNDS,
  repositories,
  isTicketBranch,
  repoFullName,
  roundBranch,
  signRunToken,
  signTaskToken,
  RUN_ID,
  type ClaudeChoice,
  type CodeClaims,
  type RunClaims,
  type PlanClaims,
  type PlanScope,
  type RepoTarget,
  type RunSkills,
  type TaskClaims,
  type TaskClaimsKind,
} from "@autopilot/core";
import { LaunchConflict, type TaskState } from "@autopilot/connectors/aws";
import type { StopOutcome } from "@autopilot/connectors/worker-tasks";
import type { LinearIssue } from "@autopilot/connectors/linear";
import { keepRunStart } from "./run-record";
import { keepLaunchCount, launchCountOf } from "./launch-count";
import { keepBusiest } from "./insights-days";
import { openRun } from "./usage-rollup";
import { claudeEnvironment, sentOf, runChoiceFor, runSettingsOf, settingsForRun, type RunStart } from "./claude-choice";
import { resumableRun, savedOn } from "./resume";
import { safeReason } from "./errors";
import { namesAnImport } from "./skill-imports";
import * as say from "./messages";
import { readNotes } from "./messages";
import type { Deps, GitHubAppPort, RepoPort } from "./ports";
import { BRANCH_LINE, REPO_LINE } from "./web/runs/notes";
import { sayItStopped } from "./watch";
import { closeParked, reopenParked, type ClosedParked, type SessionObjects } from "./web/runs/sessions";
import { releasePostLease, takePostLease, type PostLease } from "./web/development/posts";
import { runLimit } from "./web/settings/runs-at-once";
import { withinWait } from "./web/settings/connector-config";
import { runOwnerOf } from "./web/team/mine";
import { ownPullOf } from "./web/development/own-pulls";
import { chooseClaudeToken, tokenEnvironment } from "./web/team/claude-token";
import { holdForToken, type HeldStart, type TokenWait } from "./held";

/**
 * How long a coding or planning run's token lasts. Neither kind of run has a time limit: it goes
 * on until its work is done, Claude needs the person, or the person stops it (docs/sessions.md).
 * The token still ends, so one that leaks does not work for ever: 14 days is far longer than a
 * run goes on in one container. Claude's plan limits pause a run long before, and a paused run
 * is carried on by a new run with a token of its own.
 */
export const RUN_TOKEN_TTL_SECONDS = 14 * 24 * 60 * 60;
export const CODE_RUN_TOKEN_TTL_SECONDS = RUN_TOKEN_TTL_SECONDS;

/**
 * How often ECS is asked for one task. Each time after the first follows a run that was
 * found dead and was given its ending, so more than two is a ticket on which two runs in a
 * row died without a word.
 */
export const MAX_LAUNCH_ATTEMPTS = 3;

/** For how long the requests that find a token held by nothing alive go on under one token. */
export const SHARED_RETRY_MS = 10 * 60_000;

/**
 * The most a launch waits on what is kept of a run's start (its own record, its place in the
 * daily sums, the most runs at once) before the ticket is told the run started. By then ECS has
 * started the task, so the ticket must be told within the function's minute: a write that fails is
 * tried three times, seconds apart (try-again.ts), and the bucket's client sets no time limit on a
 * request, so one request that never answers would hold the launch to the minute's end. The keeping
 * takes well under a second in the ordinary case. Past the limit it goes on by itself and the
 * ticket is told: a start that is kept late, or never, is one whose write failed, which the run's
 * end, its row and the sums already take (a record begun at its end, a run never opened).
 */
export const START_KEEPING_MS = 10_000;

export type StartOutcome =
  | { outcome: "started"; runId: string; taskArn: string }
  | { outcome: "ignored" | "rejected" | "failed"; reason: string };

/** What every launch needs to know: the ticket, the run, and where its worker calls back. */
export interface Launching {
  deps: Deps;
  issue: LinearIssue;
  /**
   * Autopilot's comments on the ticket, oldest first, from its newest start over on (sinceStartOver
   * in messages.ts): what every choice about the run reads. Nothing is launched without them.
   */
  said: readonly string[];
  /**
   * Every one of them, a start over's earlier ones too: what ECS's token, the tasks in the way and
   * the count of the ticket's start overs read (startOversIn). Never left out: a launch that knew
   * only `said` would count no start over, and so be stood down, without a word, on every ticket
   * that was ever started over.
   */
  all: readonly string[];
  runId: string;
  baseUrl: string;
  /** When the request that leads to this run arrived, in milliseconds. The token's expiry counts from here. */
  issuedAt: number;
  /** Writes on the ticket. A comment that cannot be posted must not hide the outcome it describes. */
  comment(body: string): Promise<void>;
  /**
   * Looked at just before ECS is asked for the task: why the run must not start after all, such
   * as the ticket taken off Autopilot while this was under way; null when it may. Nothing is
   * said on the ticket for it. Left out where nothing has to be looked at again.
   */
  stillWanted?: () => Promise<string | null>;
  /**
   * A held ticket that was let go (held.ts): called when every slot is taken, or its person has no
   * Claude token yet ("token", with whose). True when it is back on hold, waiting its turn: then
   * nothing is said on the ticket.
   */
  waitTurn?: (turn: "busy" | "paused" | "token", token?: TokenWait) => Promise<boolean>;
  /**
   * How the ticket starts again once it is let go, should it have to wait for its person's Claude
   * token (held.ts): its start job's, or its plan part's. Left out: it is not held, and the ticket
   * says what to do.
   */
  holdAs?: HeldStart;
}

/** Which part of a plan a coding run does, and of how many. */
export interface PlanPlace {
  scope: PlanScope;
  of: number;
}

const rejected = async (at: Launching, reason: string, body: string): Promise<StartOutcome> => {
  await at.comment(body);
  return { outcome: "rejected", reason };
};

/**
 * What stands in the way of a new task for this ticket: a run of its own that is still
 * going, or as many runs as are allowed at once. Null when nothing does.
 *
 * A task whose run has already given its result is on its way out and counts for neither.
 * That matters between two parts of a plan: the next part starts while the task of the part
 * before is still shutting down.
 */
async function inTheWay(
  at: Launching,
  announce: (taskArn: string, found?: true) => Promise<StartOutcome>,
  wrap: (body: string) => string,
): Promise<StartOutcome | null> {
  const { deps, issue, runId } = at;
  const said = at.all ?? at.said;
  // How many times the ticket was started over, as this launch read it: only a ticket started over
  // has a run of an earlier beginning to look for.
  const read = say.startOversIn(said);
  const countOf = (run: string) => (read > 0 ? launchCountOf(deps, { runId: run, issueId: issue.id }) : Promise.resolve(null));
  let leaving = 0;
  let inProgress = false;
  for (const taskArn of await deps.launcher.findForIssue(issue.identifier)) {
    const state = await deps.launcher.describe(taskArn).catch(() => null);
    // This very run's task, with nothing on the ticket: an earlier pass started it and died before
    // it could say so. Finish what it began, by what that pass read of the ticket.
    if (state?.runId === runId) return await unlessStartedOver(at, (await countOf(runId)) ?? read, taskArn, () => announce(taskArn, true));
    const other = state?.runId;
    if (other && said.some((body) => say.saysEnded(body, other))) leaving++;
    // A run whose launch read the ticket before its newest start over is over for the ticket: its
    // launch stops its task, and its worker is refused every call. It is on its way out. Still
    // listed, its stop may have failed: it is asked again, and this launch goes on all the same.
    else if (other && ((await countOf(other)) ?? read) < read) {
      leaving++;
      await standDownAgain(at, taskArn, other);
    } else inProgress = true;
  }
  // A later pass of a run whose launch read the ticket before its newest start over (the first pass
  // kept what it read, launch-count.ts): over before it began. Nothing is done, and nothing is said.
  const kept = await countOf(runId);
  if (kept !== null && kept < read) {
    deps.recent.note("launch", `run ${runId}: ${issue.identifier} was started over since its launch first read it: not started, nothing said`);
    return { outcome: "ignored", reason: "the ticket was started over since this run's launch read it" };
  }
  if (inProgress) {
    return await rejected(
      at,
      "a run for this ticket is in progress",
      wrap(say.alreadyRunningComment(runId)),
    );
  }
  const running = Math.max(0, (await deps.launcher.countRunning()) - leaving);
  const limit = await runLimit(deps, "launch");
  if (limit !== null && running >= limit) {
    if (at.waitTurn && (await at.waitTurn("busy"))) return { outcome: "rejected", reason: "at the concurrency limit: held again" };
    return await rejected(at, "at the concurrency limit", wrap(say.busyComment(runId, running, limit)));
  }
  return null;
}

/** Hands the new task to the watcher. What is said on the ticket differs by kind of run. */
async function watch(at: Launching, taskArn: string): Promise<void> {
  const { deps, runId, issue } = at;
  await deps
    .enqueue({ kind: "watch", runId, issueId: issue.id, taskArn, pass: 1, baseUrl: at.baseUrl })
    .catch((error) => deps.recent.note("watch", `not handed over: ${safeReason(error)}`));
}

const taskIdOf = (taskArn: string) => taskArn.split("/").pop() ?? taskArn;

/**
 * A run's start, once its task is started: made with the lease on the ticket's posts held
 * (web/development/posts.ts), the one a start over is written under. The ticket is looked at
 * again first. Started over more times than `read`, what the run's launch read (its token says
 * the same), the run began before that start over and is over before it began: its task is
 * stopped, nothing of its start is kept, no start note is written and no watch asked for, and the
 * launch answers as one that was not wanted. Otherwise `then`, the keeping and the start note,
 * with the lease still held: no start over comes between the look and the note, so the note lands
 * before the start over, or not at all.
 *
 * The lease is waited for as a post waits for it, about six seconds, and is held a moment in the
 * ordinary case. Still held by another post then, or not to be had, or the ticket not to be read
 * again, the run starts and is said as before: a launch is not made to fail for it. Its token's
 * count still has its worker refused once the ticket was started over.
 */
async function unlessStartedOver(
  at: Launching,
  read: number,
  taskArn: string,
  then: () => Promise<StartOutcome>,
): Promise<StartOutcome> {
  const { deps, issue, runId } = at;
  const writes = deps.ui.development.writes;
  let lease: PostLease | null = null;
  if (writes) {
    lease = await takePostLease(deps, writes, issue.identifier).catch((error: unknown) => {
      deps.recent.note("launch", `the lease on ${issue.identifier}'s posts could not be taken for run ${runId}'s start: ${safeReason(error)}`);
      return null;
    });
    if (!lease) deps.recent.note("launch", `run ${runId}'s start was looked at and said without the lease on ${issue.identifier}'s posts`);
  }
  try {
    const now = await (async () => (await deps.linear()).commentBodies(issue.id))().catch((error: unknown) => {
      deps.recent.note("launch", `${issue.identifier} could not be looked at again before run ${runId}'s start note: ${safeReason(error)}`);
      return null;
    });
    if (now !== null && say.startOversIn(now) > read) return await standDown(at, taskArn);
    return await then();
  } finally {
    if (lease && writes) await releasePostLease(deps, writes, lease);
  }
}

/** How often a stand-down asks for its task's stop when the asking throws, and how long apart. */
export const STAND_DOWN_TRIES = 3;
export const STAND_DOWN_WAIT_MS = 250;

/** What ECS is told of a task stood down, or asked again to stop: it shows it beside the task. */
const startedOverReason = (issue: LinearIssue) => `${issue.identifier} was started over as the run started: stopped by Autopilot`;

/** What a stop answered, for a note. */
const stopWords = (stop: StopOutcome) => (stop.kind === "refused" ? `refused: ${stop.why}` : stop.kind);

const STOOD_DOWN: StartOutcome = { outcome: "ignored", reason: "the ticket was started over as the run started" };

/**
 * A run whose ticket was started over as it started: its task is stopped, and nothing is said on
 * the ticket. A stop that throws is asked again, STAND_DOWN_WAIT_MS later, STAND_DOWN_TRIES times
 * in all: the lease on the ticket's posts is held meanwhile, so no longer. An answer, a refusal
 * too, is not asked again. Once every try threw, the task is the next launch's to ask again
 * (inTheWay): nothing else stops it, and its worker, refused every call, hears of it only when it
 * next calls, which a worker deep in Claude Code's work may not do for as long as its run takes.
 */
async function standDown(at: Launching, taskArn: string): Promise<StartOutcome> {
  const { deps, issue, runId } = at;
  const what = `run ${runId}: ${issue.identifier} was started over as the run started`;
  let failed: unknown;
  for (let tried = 1; tried <= STAND_DOWN_TRIES; tried++) {
    if (tried > 1) await deps.sleep(STAND_DOWN_WAIT_MS);
    try {
      const stop = await deps.ui.runs.tasks.stopRun(taskIdOf(taskArn), runId, startedOverReason(issue));
      const asked = tried > 1 ? `, asked ${tried} times` : "";
      deps.recent.note("launch", `${what}, so its task was stopped (${stopWords(stop)}${asked}) and nothing was said on the ticket`);
      return STOOD_DOWN;
    } catch (error) {
      failed = error;
    }
  }
  deps.recent.note(
    "launch",
    `${what}, and its task could not be stopped in ${STAND_DOWN_TRIES} tries: ${safeReason(failed)}. Its worker is refused every call, the ticket's next launch asks for its stop again, and nothing was said on the ticket`,
  );
  return STOOD_DOWN;
}

/**
 * A live task of a run whose launch read the ticket before its newest start over, and whose end
 * the ticket does not have: its launch stood it down, and the stop may have failed. It is asked to
 * stop again, once, best effort: the launch that finds it goes on whatever the answer, and never
 * fails for it.
 */
async function standDownAgain(at: Launching, taskArn: string, other: string): Promise<void> {
  const { deps, issue, runId } = at;
  const what = `run ${other}: ${issue.identifier} was started over since its launch read it, and its task still runs`;
  try {
    const stop = await deps.ui.runs.tasks.stopRun(taskIdOf(taskArn), other, startedOverReason(issue));
    deps.recent.note("launch", `${what}: asked to stop again (${stopWords(stop)})`);
  } catch (error) {
    deps.recent.note("launch", `${what}: it could not be asked to stop again (${safeReason(error)}), and run ${runId} goes on`);
  }
}

/**
 * What ECS is given to tell one launch from another. ECS starts one task for a token, hands
 * the same task back when the very same request comes again, and refuses a different
 * request under the same token.
 *
 * The token names the ticket and the last run that ended on it: one task for a ticket
 * between two endings. The checks before a launch read the ticket and ECS, and a task that
 * was started a second ago may show in neither yet. So two requests could both pass them: a
 * label added twice in one second, or a label added in the moment a plan goes from one part
 * to the next. Under one token ECS takes the first and refuses the other.
 *
 * Only an ending makes the token a new one, and a start over. A note that a run started does
 * not, and neither does one that a request was turned away: while the task is alive, each would
 * open the ticket to a second task.
 */
function launchToken(issueId: string, said: readonly string[], startOvers = 0): string {
  const ended = say.lastEndedRun(said);
  const state = ended ? `${ended} ended` : "no run has ended";
  // A start over makes it a new one too: a launch of the new beginning is never held for the task of
  // one that read the ticket before it, which stops its task (unlessStartedOver). A ticket never
  // started over has the token it always had.
  const over = startOvers > 0 ? `\n${startOvers} start overs` : "";
  return createHash("sha256").update(`launch\n${issueId}\n${state}${over}`).digest("hex");
}

/**
 * The token to go on under when ECS holds a token and nothing alive stands behind it, and
 * the ticket's notes give no other. It is made from the token that was refused and the ten
 * minutes the request came in. So every request of those ten minutes that meets the same
 * refusal goes on under the same token, and ECS still starts one task for all of them. The
 * next ten minutes have a token of their own: a ticket cannot stay shut.
 */
function sharedRetryToken(refused: string, issuedAt: number): string {
  const window = Math.floor(issuedAt / SHARED_RETRY_MS);
  return createHash("sha256").update(`held by nothing alive\n${refused}\n${window}`).digest("hex");
}

/**
 * Asks ECS for the task and says on the ticket that the run has started.
 *
 * When ECS holds another request under the token, what it holds decides:
 *
 * - This very run's task, asked for a second time in other words: it is announced.
 * - A task that has not stopped: that request has the ticket, and nothing is started here.
 *   A task ECS cannot describe counts as this. It may be seconds old.
 * - Tasks that have all stopped: a run ended and the ticket was never told, so the token is
 *   still the dead run's. The ticket is told now, which is an ending, and ECS is asked again
 *   under the token that follows from it.
 * - No task at all, or stopped tasks whose ending moves the ticket nowhere new: nothing of
 *   this ticket is alive under the token. ECS is asked again under the shared retry token.
 */
async function startTask(
  at: Launching,
  environment: Record<string, string>,
  announce: (taskArn: string, found?: true) => Promise<StartOutcome>,
  wrap: (body: string) => string,
  run: { kind: "code" | "plan"; repos: readonly string[]; claude: ClaudeChoice; claims: RunClaims },
): Promise<StartOutcome> {
  const { deps, issue, runId } = at;
  const unwanted = at.stillWanted ? await at.stillWanted() : null;
  if (unwanted !== null) return { outcome: "ignored", reason: unwanted };
  // Whose run it is (Team, step 2), and so whose Claude token it uses (Team, step 3): theirs, the
  // shared one, or none yet, and then it waits. Throws when that cannot be read: a run does not
  // spend another person's plan on a guess.
  const owner = await runOwnerOf(deps, issue.assignee);
  const token = await chooseClaudeToken(deps, owner);
  if (token.use === "none") return await waitForToken(at, { person: token.person, login: token.login }, wrap);
  const closed = await closeEarlierAsk(at);
  // ECS gave a task, or this run's own was found: from here on the ask stays closed.
  let launched = false;
  const startOvers = run.claims.startOvers ?? say.startOversIn(at.all ?? at.said);
  const announced = async (taskArn: string, found?: true) => {
    launched = true;
    // Looked at again under the lease first: a run whose ticket was started over as it started keeps nothing.
    return await unlessStartedOver(at, startOvers, taskArn, () => keptThenSaid(taskArn, found));
  };
  const keptThenSaid = async (taskArn: string, found?: true) => {
    // The run's own record begins (run-record.ts), and it is open in the daily sums until it
    // hands in its result (usage-rollup.ts). None of it ever throws. Who sent it is taken first:
    // a Send beyond the hour goes to one run only (sentOf).
    const keeping = (async () => {
      const sent = await sentOf(deps, issue.identifier, runId);
      await keepRunStart(deps, runId, {
        ticket: issue.identifier,
        title: issue.title,
        kind: run.kind,
        repos: run.repos,
        model: run.claude.model,
        effort: run.claude.effort,
        sentBy: sent?.by ?? null,
        sentAt: sent?.at ?? null,
        // Whose run it is: the ticket's assignee as it starts, and the person linked to them (Team, step 2).
        owner,
        // Who created the ticket: whose it is when nobody has it and nobody sent it (core's whose.ts).
        ...(issue.creator !== undefined ? { creator: issue.creator } : {}),
        // Whose Claude plan it uses (Team, step 3): its worker hands it in again with its result.
        plan: token.plan,
      }, token.use === "own" ? token.kind : undefined);
      await openRun(deps, runId, { key: issue.identifier, title: issue.title, repo: run.kind === "plan" ? null : (run.repos[0] ?? null) }, token.plan);
      // Insights' most runs at once, counted as Runs at once counts them (insights-days.ts).
      if (found === undefined) await keepBusiest(deps);
    })().catch((error: unknown) => deps.recent.note("launch", `what is kept of run ${runId}'s start was not kept: ${safeReason(error)}`));
    // Kept first, so a pass that dies before it tells the ticket is done again whole; but never
    // for longer than START_KEEPING_MS: the rest goes on by itself.
    if ((await withinWait(keeping, START_KEEPING_MS)) === "late") {
      deps.recent.note("launch", `what is kept of run ${runId}'s start was not kept within ${START_KEEPING_MS / 1000} s: the ticket is told now, and it goes on`);
    }
    return await announce(taskArn, found);
  };
  // A run on its person's own token has the person in its run token: with it, and only with it,
  // its worker asks for that token as it starts (claude-token.ts). The task is told whose plan,
  // never a value.
  const claims: RunClaims = { ...run.claims, ...(token.use === "own" ? { person: token.plan.person } : {}) };
  const runToken = signRunToken(claims, (await deps.secrets()).runTokenKey);
  try {
    return await launchUnder(at, { ...environment, AUTOPILOT_RUN_TOKEN: runToken, ...tokenEnvironment(token) }, announced, wrap, startOvers);
  } catch (error) {
    // Nothing was started (ECS failed, or held the ticket for runs that stopped): the ask is put
    // back as it was, answerable. A request turned away for another's task is no throw: that
    // task is the ticket's next run, and the ask stays closed.
    if (!launched && closed) await reopenParked(closed.sessions, closed.runId, closed.closed);
    throw error;
  }
}

/**
 * The run's person has no Claude token of their own, and the shared one is not theirs: nothing
 * starts. A held ticket let go goes back on hold, waiting for the token; any other is held for it
 * (held.ts), which the ticket says once; it starts by itself once the token is there. Only when it
 * cannot be held does the ticket say what to do.
 */
async function waitForToken(at: Launching, token: TokenWait, wrap: (body: string) => string): Promise<StartOutcome> {
  if (at.waitTurn && (await at.waitTurn("token", token))) return { outcome: "rejected", reason: "waits for a Claude token: held again" };
  if (at.holdAs) {
    const held = await holdForToken(at.deps, at.issue, at.holdAs, token, "launch");
    if (held !== null) return { outcome: "rejected", reason: held };
  }
  return await rejected(at, "needs a Claude token", wrap(say.needsTokenComment(at.runId, token.login)));
}

async function launchUnder(
  at: Launching,
  environment: Record<string, string>,
  announce: (taskArn: string, found?: true) => Promise<StartOutcome>,
  wrap: (body: string) => string,
  startOvers: number,
): Promise<StartOutcome> {
  const { deps, issue, runId } = at;
  const tried = new Set<string>();
  let token = launchToken(issue.id, at.all ?? at.said, startOvers);
  for (let attempt = 1; ; attempt++) {
    tried.add(token);
    const got = await deps.launcher
      .launch({ issueKey: issue.identifier, clientToken: token, environment })
      .catch((error: unknown) => {
        if (error instanceof LaunchConflict) return error;
        throw error;
      });
    if (typeof got === "string") return await announce(got);

    const holders: { arn: string; state: TaskState | null }[] = [];
    for (const arn of got.taskArns) {
      holders.push({ arn, state: await deps.launcher.describe(arn).catch(() => null) });
    }
    const own = holders.find((holder) => holder.state?.runId === runId);
    // Started by an earlier pass, maybe on what it settled then: its start note is that pass's.
    if (own) return await announce(own.arn, true);
    const allStopped = holders.every((holder) => holder.state?.lastStatus === "STOPPED");
    if (!allStopped) {
      return await rejected(
        at,
        "another request for this ticket came first",
        wrap(say.alreadyRunningComment(runId)),
      );
    }
    if (attempt >= MAX_LAUNCH_ATTEMPTS) {
      throw new Error(
        "ECS still holds this ticket for runs that have stopped. It lets go within the hour.",
      );
    }

    // If the ticket cannot be told, this throws and nothing is started: the ending belongs
    // on the ticket before anything follows it.
    let next = token;
    if (holders.length > 0) {
      for (const { state } of holders) {
        if (state?.runId) await sayItStopped({ runId: state.runId, issueId: issue.id }, state, deps);
      }
      next = launchToken(issue.id, await (await deps.linear()).commentBodies(issue.id), startOvers);
    }
    token = tried.has(next) ? sharedRetryToken(token, at.issuedAt) : next;
  }
}

/**
 * Closes the question the ticket's newest run left for later, if it did and nobody has answered
 * it, before the next run's task starts: from then on an answer to it could only meet this run's
 * questions, and its page refuses it (sessions.ts). Until the new run's start is on the ticket,
 * nothing else says so. One write over the open question: an answer taken first stays, and goes
 * on as it does today. Only once that run has ended: one still going has the ticket's task, and
 * ECS starts no other. Never fails the start: the answer route's own check stands behind it.
 * What it closed, when it did: a start that then starts nothing puts it back (startTask).
 */
async function closeEarlierAsk(at: Launching): Promise<{ sessions: SessionObjects; runId: string; closed: ClosedParked } | null> {
  const sessions = at.deps.ui.runs.sessions ?? null;
  // Every note: a run before a start over still holds the question it left.
  const notes = readNotes(at.all ?? at.said);
  const earlier = notes.findLast((note) => note?.state === "started")?.runId;
  if (!sessions || earlier === undefined || earlier === at.runId || !RUN_ID.test(earlier)) return null;
  // A run still going (pausing, say) keeps its question: ECS starts no second task for the ticket.
  if (!notes.some((note) => note?.state === "ended" && note.runId === earlier)) return null;
  const closed = await closeParked(sessions, earlier, at.deps.now());
  return closed ? { sessions, runId: earlier, closed } : null;
}

/**
 * The pull request a run may add to, or null when it may not: the pull request must be open,
 * opened by this App, and have its changes on `branch` in `repo` itself. With it, the commit its
 * branch is at, when GitHub says.
 */
async function ownOpenPull(
  deps: Deps,
  github: RepoPort,
  app: GitHubAppPort,
  number: number,
  repo: string,
  branch: string,
): Promise<{ number: number; url: string; sha: string | null } | null> {
  const pull = await github.pull(number);
  if (pull?.state !== "open" || pull.head?.ref !== branch) return null;
  if (pull.head.repo?.toLowerCase() !== repo.toLowerCase()) return null;
  const adds = { number: pull.number, url: pull.url, sha: pull.head.sha ?? null };
  const { slug } = await app.describe();
  if (pull.author === `${slug}[bot]`) return adds;
  // Opened in the name of the person whose run it was: Autopilot's own by its record (own-pulls.ts).
  const [owner = "", name = ""] = repo.split("/");
  return (await ownPullOf(deps, owner, name, pull.number, true)) ? adds : null;
}

/**
 * The ticket's branch in a repository, by its notes: the one its newest run there worked on,
 * when that is one of the ticket's own; otherwise `first`, the name the ticket's first round
 * has. A ticket sent again after its pull request was merged works on a new branch (see
 * branchToUse), and its later runs carry on there.
 */
export function ticketBranch(said: readonly string[], repo: string, issueKey: string, first: string): string {
  const notes = readNotes(said);
  for (let at = notes.length - 1; at >= 0; at--) {
    if (notes[at]?.state !== "started") continue;
    const body = said[at]!;
    if (REPO_LINE.exec(body)?.[1] !== repo) continue;
    const branch = BRANCH_LINE.exec(body)?.[1];
    if (isTicketBranch(branch, issueKey)) return branch;
  }
  return first;
}

/**
 * Where a run that may not use the ticket's branch as it is goes instead, or why it may not
 * start. The branch exists, and the run neither adds to its open pull request nor builds on work
 * saved there:
 *
 * - Its pull requests are all merged or closed: that round of the ticket is over, and the ticket
 *   was sent again. The run starts from the default branch on the next free name (roundBranch),
 *   and opens a pull request of its own. Autopilot never pushes over a branch or deletes one.
 * - It has no pull request at all: a run left it without opening one (it stopped, or the pull
 *   request could not be opened), and no note says Claude's work was saved there for the next
 *   run (savedOn). Nothing on it was reviewed or is wanted by a session, so it is left as it is,
 *   and the run starts afresh on the next free name, as above.
 * - It has an open pull request the run may not add to (a person's, or one the notes do not
 *   name): the run does not start, as before, and the ticket says which branch is in the way.
 */
async function branchToUse(
  github: RepoPort,
  pullsOf: () => Promise<RepoPort>,
  branch: string,
  first: string,
): Promise<{ branch: string } | { inTheWay: string }> {
  const pulls = await (await pullsOf()).pullsOnBranch(branch);
  if (pulls.some((pull) => pull.state === "open")) return { inTheWay: branch };
  for (let round = 2; round <= MAX_ROUNDS; round++) {
    const next = roundBranch(first, round);
    if (!(await github.branchExists(next))) return { branch: next };
  }
  return { inTheWay: branch };
}

/**
 * Starts a coding run on one repository.
 *
 * `first` is the ticket's branch name from its key and title. The run works on the ticket's
 * branch in the repository (ticketBranch): that name, or the newer one a later round of the
 * ticket moved to.
 *
 * `continues` names the open pull request the run should add to, when its ticket was labelled
 * again while Autopilot's pull request for it was open. It is checked here: the pull request
 * must be open, opened by Autopilot's App, and have its changes on the branch in this repository,
 * not a fork. Only then does the run's token say so, and the run works on that branch and
 * pushes to it, never with force. Its start note names the pull request and the commit its
 * branch was at, so the run is stopped if that pull request is merged or closed meanwhile
 * (tick.ts), and the ticket's page can tell whether it pushed anything.
 *
 * A branch whose pull requests are all over, or that has none, is not in the way: the run moves
 * to a new branch (branchToUse).
 */
export async function launchCodeRun(
  at: Launching,
  target: RepoTarget,
  first: string,
  plan?: PlanPlace,
  continues?: number,
): Promise<StartOutcome> {
  const { deps, issue, runId } = at;
  const repo = repoFullName(target);
  const part = plan ? { part: plan.scope.part + 1, of: plan.of } : undefined;
  const wrap = (body: string) => (part ? say.forPart(body, { ...part, repo }) : body);
  let branch = ticketBranch(at.said, repo, issue.identifier, first);
  // The ticket's run before this one stopped with Claude's questions: this one picks its
  // session up (resume.ts). Settled once the branch is.
  let resumes: string | undefined;

  // Read once the task is started, or by a later pass that finds it started: the same pick.
  let claude: ClaudeChoice | undefined;
  // The skills the run goes by, once settled: its note never names an imported skill picked.
  let skills: RunSkills | undefined;
  let addsTo: { url: string; sha: string | null } | undefined;
  // Where the task was started, as kept with the run's settings by the pass that started it.
  let started: RunStart | undefined;
  /**
   * A later pass that finds this run's task started, before it has settled anything itself: what
   * the first pass settled is read back from the run's settings, kept before it asked ECS. A run
   * whose first pass kept none (a function from before, or a bucket that would not keep them)
   * that may add to a pull request asks GitHub again, as that pass did. The pull request's head
   * may have moved since, by the run's own pushes, so the note then names no commit: the page
   * takes that as "it may have pushed", never as "nothing pushed".
   */
  const recall = async (): Promise<void> => {
    const kept = await runSettingsOf(deps, { runId, issueId: issue.id, repo });
    if (kept) claude ??= kept.claude;
    if (kept) skills ??= kept.skills;
    started ??= kept?.start;
    if (started || continues === undefined) return;
    try {
      const app = await deps.githubApp();
      const installationId = await app.repoInstallationId(target.owner, target.name);
      if (installationId === null) return;
      const reader = await app.createRepoToken(installationId, target.name, "review");
      const adds = await ownOpenPull(deps, deps.repo(reader.token, target.owner, target.name), app, continues, repo, branch);
      if (adds === null) return;
      addsTo = { url: adds.url, sha: null };
      resumes = resumableRun(at.said, repo, branch, adds.number) ?? undefined;
    } catch (error) {
      deps.recent.note("launch", `the pull request run ${runId} adds to could not be read again: ${safeReason(error)}`);
    }
  };
  const announce = async (taskArn: string, found?: true): Promise<StartOutcome> => {
    if (found) await recall();
    if (started) ({ branch, resumes, addsTo } = started);
    await watch(at, taskArn);
    claude ??= (await runSettingsOf(deps, { runId, issueId: issue.id, repo }))?.claude ?? (await runChoiceFor(deps, issue.identifier, repo, resumes));
    const skillImported = claude.skill !== undefined && (await namesAnImport(deps, claude.skill, skills, "launch"));
    await at.comment(say.startedComment({ repo, branch, runId, taskId: taskIdOf(taskArn), part, claude, skillImported, resumes, addsTo }));
    return { outcome: "started", runId, taskArn };
  };

  const blocked = await inTheWay(at, announce, wrap);
  if (blocked) return blocked;

  const app = await deps.githubApp();
  const installationId = await app.repoInstallationId(target.owner, target.name);
  if (installationId === null) {
    return await rejected(
      at,
      "the GitHub App is not installed",
      wrap(say.notInstalledComment(runId, repo)),
    );
  }

  // Autopilot never force-pushes, so a branch left by an earlier run would stop this one
  // at the very end. Say so now instead. The one branch a run may find is that of the open
  // pull request it continues, and only when that pull request is Autopilot's own.
  const reader = await app.createRepoToken(installationId, target.name, continues ? "review" : "read");
  const github = deps.repo(reader.token, target.owner, target.name);
  const exists = await github.branchExists(branch);
  const adds = exists && continues ? await ownOpenPull(deps, github, app, continues, repo, branch) : null;
  // A branch an earlier run of the ticket saved Claude's work to is not in the way: this run
  // builds on it (resume.ts).
  const saved = exists && adds === null ? savedOn(at.said, repo, branch) : null;
  let moved = false;
  if (exists && adds === null && saved === null) {
    // A token that reads pull requests, when the one above does not.
    const pullsOf = async () =>
      continues ? github : deps.repo((await app.createRepoToken(installationId, target.name, "pulls")).token, target.owner, target.name);
    const use = await branchToUse(github, pullsOf, branch, first);
    if ("inTheWay" in use) {
      return await rejected(at, "the branch exists", wrap(say.branchExistsComment(runId, use.inTheWay)));
    }
    branch = use.branch;
    moved = true;
  }
  // A session is picked up only on the branch it worked on: a run on a new branch starts afresh.
  // One that ended in a pull request goes on only in a run that adds to that pull request.
  resumes = moved ? undefined : (resumableRun(at.said, repo, branch, adds?.number) ?? undefined);
  if (adds !== null) addsTo = { url: adds.url, sha: adds.sha };

  // What the launch read of the ticket's start overs, kept with the run before its task is asked
  // for: a later pass goes by the first's (launch-count.ts). Kept before the settings below, so a
  // later pass never goes by a count read after the start it goes by.
  const startOvers = await keepLaunchCount(deps, { runId, issueId: issue.id }, say.startOversIn(at.all ?? at.said));
  // Read once, and kept with the run: its input goes by the same (settingsForRun). Kept once: a
  // pass that finds another pass of this run kept them first goes by that one's start for all it
  // does next, the task's token and its start note, so whichever launch ECS takes, the task, its
  // input and the note agree.
  const settings = await settingsForRun(deps, { runId, issueId: issue.id, ticketKey: issue.identifier, repo }, resumes, {
    branch,
    ...(resumes ? { resumes } : {}),
    ...(addsTo ? { addsTo } : {}),
  });
  claude = settings.claude;
  skills = settings.skills;
  let continuing = adds?.number;
  let savedAt = saved;
  if (settings.start) {
    const kept = settings.start;
    started = kept;
    if (kept.branch !== branch || (kept.addsTo === undefined) !== (adds === null)) {
      savedAt = kept.addsTo ? null : savedOn(at.said, repo, kept.branch);
    }
    ({ branch, resumes, addsTo } = kept);
    continuing = addsTo ? Number(/\/pull\/(\d+)$/.exec(addsTo.url)![1]) : undefined;
  }

  const claims: CodeClaims = {
    v: 1,
    runId,
    issueId: issue.id,
    issueKey: issue.identifier,
    repo,
    branch,
    exp: Math.floor(at.issuedAt / 1000) + CODE_RUN_TOKEN_TTL_SECONDS,
    startOvers,
    ...(plan ? { plan: plan.scope } : {}),
    ...(continuing !== undefined ? { continues: continuing } : {}),
    ...(resumes ? { resumes } : {}),
    ...(savedAt !== null ? { saved: savedAt } : {}),
  };
  return await startTask(
    at,
    {
      AUTOPILOT_RUN_ID: runId,
      AUTOPILOT_CONTROL_URL: at.baseUrl,
      ...claudeEnvironment(claude),
    },
    announce,
    wrap,
    { kind: "code", repos: [repo], claude, claims },
  );
}

/**
 * Starts a repository check (a "plan" run): a quick look over every repository that says which
 * of them the ticket needs, then each gets a normal coding run. Its token names no repository:
 * what it may read is decided when its worker asks for its input, and it is every repository
 * Autopilot works on, read only. It runs on CHECK_CLAUDE whatever the ticket's pick: the pick
 * rules the coding runs.
 */
export async function launchPlanRun(at: Launching): Promise<StartOutcome> {
  const { deps, issue, runId } = at;
  const repos = repositories().map(repoFullName);

  const claude: ClaudeChoice = { ...CHECK_CLAUDE };
  const announce = async (taskArn: string): Promise<StartOutcome> => {
    await watch(at, taskArn);
    await at.comment(say.planStartedComment({ runId, taskId: taskIdOf(taskArn), repos, claude }));
    return { outcome: "started", runId, taskArn };
  };

  const blocked = await inTheWay(at, announce, (body) => body);
  if (blocked) return blocked;

  // A plan may name any of the repositories, so the App has to be on all of them.
  const app = await deps.githubApp();
  for (const target of repositories()) {
    if ((await app.repoInstallationId(target.owner, target.name)) === null) {
      return await rejected(
        at,
        "the GitHub App is not installed",
        say.notInstalledComment(runId, repoFullName(target)),
      );
    }
  }

  const claims: PlanClaims = {
    v: 1,
    kind: "plan",
    runId,
    issueId: issue.id,
    issueKey: issue.identifier,
    exp: Math.floor(at.issuedAt / 1000) + RUN_TOKEN_TTL_SECONDS,
    // As a coding run's: what its launch read of the ticket's start overs, kept first.
    startOvers: await keepLaunchCount(deps, { runId, issueId: issue.id }, say.startOversIn(at.all ?? at.said)),
  };
  return await startTask(
    at,
    {
      AUTOPILOT_RUN_ID: runId,
      AUTOPILOT_CONTROL_URL: at.baseUrl,
      ...claudeEnvironment(claude),
    },
    announce,
    (body) => body,
    { kind: "plan", repos, claude, claims },
  );
}

/**
 * How long each task that belongs to no ticket may take, in minutes. The worker stops itself
 * then; its token outlives it by half an hour, so its result can still be reported.
 */
export const TASK_MINUTES: Readonly<Record<TaskClaimsKind, number>> = {
  draft: 10,
  review: 15,
  explain: 10,
  // Merging, resolving, then the repository's build and tests.
  conflicts: 45,
  "mcp-test": 5,
  // Security's two: a clone and every scanner over it, and the whole of the vulnerability data.
  scan: 30,
  advisories: 60,
  "connector-test": 5,
  // Codex reads one skill: twelve minutes at most, and the page waits fifteen.
  "skill-reading": 14,
  // One small Claude Code call: the page waits at most ten minutes for it (READ_LOST_MS).
  "plan-read": 5,
  // A few checks and a few bytes uploaded: the card waits ten minutes (CHECK_LOST_MS).
  "runner-check": 5,
  // One small Claude Code call on the model to add: the page reads it as failed after twelve (CHECK_LOST_MS).
  "model-check": 5,
  // Claude Code reads a few tickets and the code, and answers which waits for which: the Queue
  // reads a check that has not reported after twenty as failed (batches.ts, checkGiveUpMs).
  "queue-order": 15,
};

/** A task's claims before they have an expiry: each kind on its own. */
export type WithoutExpiry<T> = T extends unknown ? Omit<T, "exp"> : never;

export type TaskOutcome =
  | { outcome: "started"; runId: string; taskArn: string }
  | { outcome: "busy"; running: number; limit: number };

/**
 * Starts a task that belongs to no ticket: a draft, a review, an explanation of a fix, a fix of
 * a pull request's merge conflicts or a tool test, each on a person's click, and Security's scan
 * of a repository and its gathering of the vulnerability data, on a click or on the schedule.
 * It takes an agent slot like any run, so it waits its turn the same way: at the limit nothing
 * starts, and whoever asked is told.
 *
 * `runId` is the task's id and must be new: ECS keeps one task per id, so a click that is
 * sent twice still starts one task, and the second answer names it too. A screen should not
 * send again after "started": by then the task holds a slot, and the second call may hear
 * "busy". Two clicks at the same moment for different tasks can both pass the slot check;
 * ECS then runs one over the limit, as it can for runs.
 */
export async function launchTask(input: {
  deps: Deps;
  /** Every claim but the expiry, which is worked out here. */
  claims: WithoutExpiry<TaskClaims>;
  /** Where the worker calls back: the function's own address. */
  baseUrl: string;
  /** The model and effort its Claude Code uses, when the person picked. Left out: the worker's default. */
  claude?: Pick<ClaudeChoice, "model" | "effort">;
  /** More of the task's settings: whose Claude token it uses (team/claude-token.ts). Names, never values. */
  environment?: Record<string, string>;
}): Promise<TaskOutcome> {
  const { deps } = input;
  const minutes = TASK_MINUTES[input.claims.kind];
  const running = await deps.launcher.countRunning();
  const limit = await runLimit(deps, "task");
  if (limit !== null && running >= limit) return { outcome: "busy", running, limit };

  const claims = {
    ...input.claims,
    exp: Math.floor(deps.now() / 1000) + (minutes + 30) * 60,
  } as TaskClaims;
  const secrets = await deps.secrets();
  const got = await deps.launcher
    .launch({
      task: claims.kind,
      clientToken: createHash("sha256").update(`task\n${claims.kind}\n${claims.runId}`).digest("hex"),
      environment: {
        AUTOPILOT_RUN_ID: claims.runId,
        AUTOPILOT_TASK_KIND: claims.kind,
        AUTOPILOT_RUN_TOKEN: signTaskToken(claims, secrets.runTokenKey),
        AUTOPILOT_CONTROL_URL: input.baseUrl,
        AUTOPILOT_DEADLINE_MINUTES: String(minutes),
        ...(input.claude ? claudeEnvironment(input.claude) : {}),
        ...input.environment,
      },
    })
    .catch((error: unknown) => {
      // The token names this kind and id alone, so what holds it is this very task, asked
      // for a moment earlier: its token's expiry differs, and nothing else.
      if (error instanceof LaunchConflict) return error;
      throw error;
    });
  if (got instanceof LaunchConflict) {
    deps.recent.note("task", `the ${claims.kind} task ${claims.runId} was started already`);
    return { outcome: "started", runId: claims.runId, taskArn: got.taskArns[0] ?? "" };
  }
  deps.recent.note("task", `started a ${claims.kind} task, ${claims.runId}`);
  // Insights' most runs at once: it counts every task, as Runs at once does. Never throws, and
  // never holds the answer longer than a ticket's run waits on what is kept of its start.
  if ((await withinWait(keepBusiest(deps), START_KEEPING_MS)) === "late") {
    deps.recent.note("task", `the runs at once were not counted within ${START_KEEPING_MS / 1000} s for ${claims.runId}: it goes on`);
  }
  return { outcome: "started", runId: claims.runId, taskArn: got };
}
