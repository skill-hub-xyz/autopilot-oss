import {
  planIdOf,
  currentRunSkills,
  CLAUDE_TOKEN_ROUTE,
  COMMIT_SHA,
  HISTORY_LIMITS,
  MAX_REQUESTED,
  MAX_REQUESTED_CHARS,
  REQUESTED_WIDE,
  type RequestedTakes,
  repositories,
  RUN_STATUSES,
  WORKER_END_REASONS,
  endReasonOf,
  isEndReason,
  readRunSteps,
  head,
  isPlanClaims,
  isRecord,
  readLimitWaits,
  readPlan,
  readSignInSeen,
  readClaudePlan,
  readLimitReading,
  billingOf,
  readUsage,
  redact,
  repoByKey,
  repoAskOf,
  repoChoiceOf,
  readPendingAsk,
  MAX_CANDIDATE_WHY,
  MAX_REPOSITORIES,
  RUN_ID,
  type RepoCandidate,
  type RepoChoice,
  repoFullName,
  tail,
  verifyRunToken,
  verifyTaskToken,
  type CodeClaims,
  type GitHubAccess,
  type OtherPart,
  type PartOfPlan,
  type Plan,
  type PlanClaims,
  type PlanInput,
  type PlanRecord,
  type RepoTarget,
  type RunClaims,
  type RunInput,
  type RunResult,
  type RunStatus,
} from "@autopilot/core";
import { refusedByLinear } from "@autopilot/connectors/linear";
import type { LinearComment } from "@autopilot/connectors/linear";
import { baseFailures } from "./base-failures";
import { readChain, type Chain } from "./chain";
import { choiceFor, runSettingsOf } from "./claude-choice";
import { safeReason } from "./errors";
import { REFUSAL_SLOT } from "./own-notes";
import { keepUsage } from "./usage-rollup";
import { keepLiveReading, keepReadings } from "./plan-limit";
import { keepRunEnd, type EndFacts } from "./run-record";
import { keepSeen } from "./usage-status";
import { askGitHub, pullKey, questionsIn, readPullLink } from "./home";
import { bearerToken, json, publicBaseUrl, type HttpRequest, type HttpResponse } from "./http";
import {
  NOTE_MARKER,
  againLine,
  answerInTicketLine,
  pickRepoLine,
  goneOnSince,
  isCut,
  mentionsRun,
  planComment,
  planShortComment,
  pullOverComment,
  readNote,
  readNotes,
  restOfPlanLine,
  resultComment,
  saysEnded,
  saysReported,
  saysStartsAgain,
  sinceStartOver,
  startedComment,
  startedOverSince,
  withSignInWithinReach,
  withUsage,
} from "./messages";
import type { Deps, GitHubAppPort, NextJob } from "./ports";
import { againOf, causeOf, startAgain, taskStateOf, ticketIsOver, wasStartedAgain } from "./restart";
import { addToLedger, historyFor } from "./history";
import { keepSession, keptRecordOf, pickUpFor, whyNotPickedUp } from "./resume";
import { handleTaskRoute, type SecurityTaskRoute } from "./tasks";
import { keepRunExplanation } from "./tasks/run-explanation";
import { keepRunReview } from "./tasks/run-review";
import { runSkillsFor } from "./skill-settings";
import { keptCopyValue } from "./skill-imports";
import { alertOnce, alertStop } from "./web/alerts/moments";
import { releasePostLease, takePostLease } from "./web/development/posts";
import { continuesRequest } from "./web/development/features";
import { handlePullCheck } from "./web/security/pull-check";
import { contactOf, questionsAlert } from "./web/alerts/push";
import { screenshotUploads } from "./web/runs/screenshots";
import { SESSION_ROUTES, openPending, readParkedAnswer, sessionCall } from "./web/runs/sessions";
import { archiveUpload, transcriptUpload } from "./web/runs/upload";
import { toolsForRepo } from "./web/settings/provide";
import { runOwnToken, taskOwnToken } from "./web/team/claude-token";
import { openRunPull } from "./run-pull";
import { linkedTickets, otherRepositories, repositoryRead, ticketLookup } from "./run-context";
import { ticketFilesRoute } from "./ticket-files";

/** The 403 of a lookup and of a read for anything but a coding run. */
const LOOKS_UP = "only a coding run looks up other tickets";
const READS_OTHERS = "only a coding run reads other repositories";
const FETCHES_FILES = "only a coding run is given a ticket's files";

/** The body as JSON; null when it is not: the route's refusal then says what it takes, in words. */
function bodyOrNull(request: HttpRequest): unknown {
  try {
    return JSON.parse(request.rawBody.toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

/** How much of another part's change a coding run is shown. */
export const MAX_OTHER_DIFF_CHARS = 60_000;

/**
 * The calls a worker makes. Each carries the run token, which names one ticket and what the
 * run may touch there: one repository and one branch for a coding run, nothing to write to for
 * a planning run. A worker can reach nothing else through these routes.
 *
 * A run is over once its ticket says so. From then on its token opens nothing: no input, no
 * GitHub token, no second result. Whoever else holds the token (ECS shows it to anyone who
 * may describe the task) holds nothing after that. The one exception is a coding run's
 * session (web/runs/sessions.ts): it looks for answers and messages every few seconds, far
 * more often than Linear could be asked, so those looks, and withdrawing an ask, read the run's
 * own records without asking the ticket. Opening an ask asks it, as every other call does.
 *
 * One thing is still taken when the ticket says only that the run's task was found stopped:
 * the worker's own result, once. Whoever looked at the task may have looked a moment early.
 * That holds until another run starts on the ticket. A result that comes after that is late:
 * the ticket has been planned, or worked on, again.
 *
 * A run that began before the ticket's newest start over (named before it, or launched from a
 * reading of the ticket before it, by its token's count) is over for the ticket, whatever else
 * the ticket says of it: every call is refused, and a result it hands in is kept with the run (its
 * record, what it used) and written nowhere on the ticket. The look that decides it and the
 * result's writes hold the lease on the ticket's posts, under which a start over is written.
 */
export async function handleRunRoute(request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  const secrets = await deps.secrets();
  const token = bearerToken(request);
  const nowSeconds = Math.floor(deps.now() / 1000);
  // A task that belongs to no ticket (a draft, a review, an explanation, a tool test) has
  // handlers of its own.
  const task = verifyTaskToken(token, secrets.runTokenKey, nowSeconds);
  const session = SESSION_ROUTES.has(request.path);
  if (task && token) {
    if (request.path === "/runs/limit") return await liveReading(task.runId, null, request, deps);
    if (session) return json(403, { error: "only a coding run has a session" });
    if (request.path === "/runs/screenshots") return json(403, { error: "only a coding run takes screenshots" });
    if (request.path === "/runs/resume") return json(403, { error: "only a coding run has a session" });
    if (request.path === "/runs/archive") return json(403, { error: "only a coding run saves to the shared disk" });
    if (request.path === "/runs/explanation") return json(403, { error: "only a coding run explains its own fix" });
    if (request.path === "/runs/review") return json(403, { error: "only a coding run reviews its pull request" });
    if (request.path === "/runs/base-failures") return json(403, { error: "only a coding run tests its change" });
    if (request.path === "/runs/skill-copy") return json(403, { error: "only a coding run is given imported skills" });
    if (request.path === "/runs/ticket") return json(403, { error: LOOKS_UP });
    if (request.path === "/runs/repository") return json(403, { error: READS_OTHERS });
    if (request.path === "/runs/files") return json(403, { error: FETCHES_FILES });
    // A test of a person's own Claude token, while it is the one they started (claude-token.ts).
    if (request.path === CLAUDE_TOKEN_ROUTE) return await taskOwnToken(deps, task);
    return await handleTaskRoute(request.path as SecurityTaskRoute, task, token, request, deps);
  }
  const claims = verifyRunToken(token, secrets.runTokenKey, nowSeconds);
  if (!claims) return json(401, { error: "invalid or expired run token" });

  const target = isPlanClaims(claims)
    ? null
    : repositories().find((t) => repoFullName(t) === claims.repo);
  if (target === undefined) return json(403, { error: "unknown repository" });
  // As a session's looks: a reading is the plan's state, harmless and bounded, and comes as often
  // as Claude Code sends one, so the ticket is not asked whether the run has ended.
  if (request.path === "/runs/limit") return await liveReading(claims.runId, claims.issueKey, request, deps);

  if (session) {
    if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run has a session" });
    // See above: only opening an ask asks the ticket whether the run has ended.
    if (request.path !== "/runs/ask") return await sessionCallOf(request, claims, deps);
  }

  const linear = await deps.linear();
  const said = await linear.commentBodies(claims.issueId);
  const reported = said.some((body) => saysReported(body, claims.runId));
  // A run that began before the ticket's newest start over is over for the ticket, whatever the
  // ticket says of it: a result it hands in is kept with the run, and nothing else is taken. So is
  // one whose launch read the ticket before it, by the count its token carries, wherever its notes fell.
  const startedOver = startedOverSince(said, runsTiedTo(claims), claims.startOvers);
  if (startedOver) {
    if (request.path !== "/runs/result") return json(409, { error: "this run has ended" });
    // Sent again, one the ticket had before: it went through, and what followed it is the past's.
    if (reported) return json(200, { ok: true, repeated: true });
  } else if (reported || said.some((body) => saysEnded(body, claims.runId))) {
    if (request.path !== "/runs/result") return json(409, { error: "this run has ended" });
    if (reported) {
      // A worker that asks twice because the first answer was lost is told it went through.
      // The first time may have stopped right after writing on the ticket, so what follows a
      // result is done again here. It is safe to do twice.
      await handOn(claims, said, request, deps);
      return json(200, { ok: true, repeated: true });
    }
    if (goneOnSince(said, claims.runId)) return json(409, { error: "this run has ended" });
  }

  switch (request.path) {
    // The run's person's own Claude token, asked for once as the worker starts: only the person
    // its signed token names, and only while the run has not ended (above). Never noted.
    case CLAUDE_TOKEN_ROUTE:
      return await runOwnToken(deps, claims.person, claims.runId);
    case "/runs/input": {
      const issue = await linear.getIssue(claims.issueId);
      if (!issue) return json(404, { error: "the ticket no longer exists" });
      const ticket: RunInput["issue"] = {
        id: issue.id,
        key: claims.issueKey,
        title: issue.title,
        description: issue.description,
        url: issue.url,
      };
      // A ticket started over is told nothing from before that: its check, plan and history are made anew.
      const fresh = sinceStartOver(said);
      if (isPlanClaims(claims) || !target) return await planInput(claims, ticket, fresh, deps);

      let plan: PartOfPlan | undefined;
      if (claims.plan) {
        const chain = readChain(said, secrets.runTokenKey, claims.issueId, claims.plan.runId);
        const mine = chain?.record.plan.parts[claims.plan.part];
        if (!chain || !mine || repoByKey(mine.repo) !== target) {
          return json(409, { error: "the plan no longer gives this run its part" });
        }
        plan = await partOfPlan(chain, claims.plan.part, deps);
      }

      const granted = await repoToken(target.owner, target.name, deps);
      if (!granted) return json(409, { error: "the GitHub App is not installed" });
      const info = await deps.repo(granted.access.token, target.owner, target.name).info();
      const { slug } = await granted.app.describe();
      const tools = await toolsForRepo(deps, repoFullName(target));
      const pickUp = await pickUpFor(claims, deps);
      // The settings read once as the run started, and kept with it (claude-choice.ts). A run
      // started before they were kept: the repository's settings for skills and the ticket's
      // pick (skill-settings.ts), or, picking a session up, the skills that session's run went by,
      // as a new start takes them (an earlier model is the one that took its place).
      const own = await runSettingsOf(deps, claims);
      const skills =
        own?.skills ??
        (pickUp.skills ? currentRunSkills(pickUp.skills) : await runSkillsFor(deps, repoFullName(target), (await choiceFor(deps, claims.issueKey)).skill));
      const settingsOf = own?.of ?? (pickUp.skills && claims.resumes ? claims.resumes : undefined);
      // Why the run before is not gone on from, when it is a coding run's that left something:
      // the run's page says so as it starts afresh.
      const notPicked = claims.resumes ? undefined : whyNotPickedUp(before(fresh, claims.runId), claims.repo, claims.branch, claims.continues);
      // The ticket's history, whether the run goes on from a session or starts afresh: from its
      // newest start over on, when a person started it over.
      const history = await historyFor(
        deps.ui.runs.sessions ?? null,
        {
          ticket: claims.issueKey,
          runId: claims.runId,
          title: issue.title,
          description: issue.description,
          said: fresh,
          now: deps.now(),
          ...(fresh.length < said.length ? { since: runsNamed(fresh) } : {}),
        },
        deps,
      );
      // A run that adds to its pull request is told what people asked of it since: the
      // launcher checked that pull request before it signed the run's token.
      const continued =
        claims.continues === undefined
          ? {}
          : {
              continues: claims.continues,
              requested: requestedChanges(await linear.comments(claims.issueId), target, claims.continues, requestedTakesOf(request.rawBody)),
            };
      // What the run may find out beyond its repository (run-context.ts): the tickets linked to its
      // own, and the other repositories it may read. A list that cannot be read is left out.
      const linked = await linkedTickets(deps, claims);
      const others = otherRepositories(target);
      const input: RunInput = {
        runId: claims.runId,
        issue: ticket,
        repo: {
          owner: target.owner,
          name: target.name,
          cloneUrl: info.cloneUrl,
          defaultBranch: info.defaultBranch,
        },
        branch: claims.branch,
        ...continued,
        github: granted.access,
        author: await deps.botIdentity(slug, granted.access.token),
        ...(plan ? { plan } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        // The pull request links to the ticket's page in the web app, where the run's screenshots show.
        ...(deps.env.web.state === "on" ? { runPage: `${deps.env.web.config.origin}/run/${claims.issueKey}` } : {}),
        ...pickUp,
        ...(notPicked ? { afresh: notPicked } : {}),
        ...(claims.saved ? { saved: claims.saved } : {}),
        ...(history ? { history } : {}),
        skills,
        ...(settingsOf ? { settingsOf } : {}),
        ...(own?.picked ? { authorPicked: true as const } : {}),
        ...(linked ? { linked } : {}),
        ...(others.length > 0 ? { others } : {}),
      };
      return json(200, input);
    }

    // Another ticket's card, and a read of another repository (run-context.ts): a coding run's, while it goes.
    case "/runs/ticket":
      if (isPlanClaims(claims) || !target) return json(403, { error: LOOKS_UP });
      return await ticketLookup(claims, bodyOrNull(request), deps);
    case "/runs/repository":
      if (isPlanClaims(claims) || !target) return json(403, { error: READS_OTHERS });
      return await repositoryRead(claims, target, bodyOrNull(request), deps);
    // A ticket's pictures and files, signed for the runner to download (ticket-files.ts): a coding run's.
    case "/runs/files":
      if (isPlanClaims(claims) || !target) return json(403, { error: FETCHES_FILES });
      return await ticketFilesRoute(claims, bodyOrNull(request), deps);

    case "/runs/token": {
      // A planning run pushes nothing, so there is no token for it to fetch.
      if (isPlanClaims(claims) || !target) return json(403, { error: "a planning run does not push" });
      const granted = await repoToken(target.owner, target.name, deps);
      if (!granted) return json(409, { error: "the GitHub App is not installed" });
      return json(200, granted.access);
    }

    case "/runs/pull":
      // The run's pull request, opened in the name of the run's person where Autopilot can (run-pull.ts).
      if (isPlanClaims(claims) || !target) return json(403, { error: "a planning run opens no pull request" });
      return await openRunPull(claims, target, request, deps);

    case "/runs/result": {
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      const result = parseRunResult(body, claims);
      if (typeof result === "string") return json(400, { error: result });

      // A worker told to stop before it had a pull request does not know who told it. ECS
      // does: a stop AWS made, and not a person, starts the run again by itself (restart.ts). So
      // does a self-hosted install's own stop, as it is stopped or upgraded.
      const cause = isCut(result) ? causeOf(await taskStateOf(said, claims.runId, deps)) : null;
      const byAws = cause === "aws" || cause === "install";
      /** Who the stop's line names: AWS, or the install itself. */
      const stoppedBy = cause === "install" ? ("install" as const) : byAws;
      let comes = byAws
        ? againOf(cause!, claims.runId, said, claims.issueId, publicBaseUrl(request, deps.publicBaseUrl) !== null)
        : "no";
      // Nothing starts by itself on a ticket that is over in Linear, and the note does not say so.
      if (comes === "again" && (await ticketIsOver(deps, claims.issueId))) comes = "no";
      const again = byAws ? againLine(comes) : "";

      let comment: string;
      let late: string | null = null;
      /** A run that changed nothing is not a stop when its ticket goes on: a part of its plan comes next, or a pull request waits. */
      let goesOn = false;
      if (isPlanClaims(claims)) {
        comment = result.plan
          ? planComment(planRecord(claims, result, [token]), secrets.runTokenKey, [token])
          : resultComment(
              claims,
              result,
              [token],
              byAws
                ? again
                : result.status === "blocked"
                  ? (result.candidates ?? []).length > 0
                    ? pickRepoLine
                    : answerInTicketLine
                  : undefined,
              stoppedBy,
            );
      } else {
        const chain = claims.plan
          ? readChain(said, secrets.runTokenKey, claims.issueId, claims.plan.runId)
          : null;
        // Written just before the result, as the result is: see below.
        if (chain) late = lateStartNote(claims, chain, said);
        goesOn =
          (claims.plan !== undefined && chain !== null && claims.plan.part + 1 < chain.parts.length) ||
          claims.continues !== undefined ||
          readNotes(sinceStartOver(said)).some((note) => note?.kind === "pr_opened");
        const after =
          claims.plan && chain
            ? restOfPlanLine(
                { part: claims.plan.part + 1, of: chain.parts.length },
                result.status === "pr_opened" || result.status === "no_changes",
              )
            : "";
        // Out of time, or Claude Code ended early, with Claude's session kept: the ticket says
        // so, and its next run picks the session up (resumableRun in resume.ts).
        const record = !isCut(result) ? await keptRecordOf(claims, deps) : null;
        // Stopped for printing nothing for half an hour, as a hung command leaves it: the run
        // starts again by itself, once, from where it stopped. A second stall is left for a
        // person, who tries again from the run's page.
        const nudge =
          record?.stop === "quiet"
            ? againLine(
                wasStartedAgain(claims.runId, said, claims.issueId)
                  ? "once_already"
                  : publicBaseUrl(request, deps.publicBaseUrl) !== null
                    ? "again"
                    : "no",
              )
            : "";
        comment = result.pullOver
          ? await pullOverEnding(claims, deps)
          : resultComment(
              claims,
              result,
              [token],
              [after, again, nudge].filter(Boolean).join("\n\n") || undefined,
              stoppedBy,
              // The bucket could not keep the session: the run's last save on the shared disk holds it.
              record !== null ? true : result.sharedKept === true ? "shared" : false,
            );
      }
      // What the run left for the ticket's next run is kept with the ticket, however it ended.
      if (!startedOver && !isPlanClaims(claims) && result.notes !== undefined) {
        await addToLedger(
          deps.ui.runs.sessions ?? null,
          claims.issueKey,
          { kind: "notes", runId: claims.runId, at: new Date(deps.now()).toISOString(), text: redact(result.notes, [token]) },
          deps,
        );
      }
      // What the run used, in Autopilot's own lines before the run's last line: the run and
      // ticket pages read it back (web/runs/notes.ts). Added up for Runners too, once per run.
      comment = withUsage(comment, result.usage ?? []);
      // When the relay was not used, the run's page says so, from this line (web/runs/notes.ts).
      comment = withSignInWithinReach(comment, result.claudeRelay, [token]);
      // Into the daily sums with its cuts and its waits, before its readings are kept: its share
      // of the weekly window is told from the readings kept before its own.
      // Each to the Claude plan the run used (Team, step 4): a person's own, or the shared one.
      await keepUsage(deps, claims.runId, result.usage ?? [], {
        ticket: claims.issueKey,
        repo: isPlanClaims(claims) ? null : claims.repo,
        waits: result.waits ?? [],
        plan: result.claudePlan ?? null,
      });
      // The plan's limit as its sessions read it: Runners' meters and the Send sheet show the latest.
      // Those it sent as it worked are not added twice. A run on its person's own Claude plan read
      // theirs: kept with that plan, never the shared one's.
      await keepReadings(deps, claims.runId, result.usage ?? [], { ticket: claims.issueKey, plan: planIdOf(result.claudePlan) });
      // How its Claude Code and Codex signed in, as its worker saw them: the Usage page says it.
      await keepSeen(deps, result.signIn ?? {}, result.claudePlan);
      // The run's record: its end, what it used, its waits and readings, and for Insights how it
      // ended, its pull request and its steps (run-record.ts).
      await keepRunEnd(deps, claims.runId, result.usage ?? [], result.waits ?? [], endFactsOf(claims, result, comment, deps.now()));
      // A repository check that could not tell the repository: its one question is kept as a
      // question left for later, as a session's is, so the ticket's page and Home show it with
      // the repositories as choices, and the answer starts the check again (sessions.ts).
      if (!startedOver && isPlanClaims(claims) && result.status === "blocked" && (result.candidates ?? []).length > 0) {
        await keepRepoAsk(claims, result.candidates!, deps);
      }
      // A plan's comment is the longest Autopilot writes, and Linear does not say how long a
      // comment may be. If Linear refuses it, Linear is given a short note in its place, with
      // what the run used. Autopilot's own record keeps the whole plan, which goes ahead: the
      // short note says what was picked and that the plan is on the ticket's page (own-notes.ts).
      // Without a record, the run and ticket pages count from this last note, nothing is started,
      // as the short note says, and a failure that may pass is left to the worker, which asks again.
      const short = !result.plan
        ? undefined
        : withUsage(
            deps.ownNotes && isPlanClaims(claims)
              ? planShortComment(planRecord(claims, result, [token]), REFUSAL_SLOT)
              : resultComment(
                  claims,
                  { status: "failed", summary: `The plan was made, but Linear did not take the comment that holds it, so nothing was started.\n\n${REFUSAL_SLOT}` },
                  [token],
                ),
            result.usage ?? [],
          );
      // The ticket is looked at again and written to with the lease on its posts held, as a start
      // over is written (features.ts): none can come between this look and these writes. A run
      // from before the newest start over has its result kept above, with the run, and nothing on
      // the ticket. Busy for longer than the wait, the worker is told to send it again.
      const keptWithRun = () => {
        deps.recent.note("POST /runs/result", `run ${claims.runId} handed in its result after ${claims.issueKey} was started over: kept with the run, not on the ticket`);
        return json(409, { error: "this run has ended" });
      };
      if (startedOver) return keptWithRun();
      const wrote = await underPostLease(deps, claims.issueKey, async (): Promise<{ answer: HttpResponse } | { said: readonly string[] }> => {
        const now = deps.ui.development.writes ? await linear.commentBodies(claims.issueId) : said;
        if (startedOverSince(now, runsTiedTo(claims), claims.startOvers)) return { answer: keptWithRun() };
        if (late) await linear.createComment(claims.issueId, late);
        try {
          await linear.createComment(claims.issueId, comment, short !== undefined ? { short } : undefined);
        } catch (error) {
          if (deps.ownNotes || short === undefined || !refusedByLinear(error)) throw error;
          await linear.createComment(claims.issueId, short.replace(REFUSAL_SLOT, safeReason(error)));
          return { answer: json(200, { ok: true, kept: false }) };
        }
        return { said: now };
      });
      if (wrote === null) return json(503, { error: "another post to this ticket is on its way: send the result again" });
      if ("answer" in wrote) return wrote.answer;
      // A run that stopped to ask waits on a person: every browser that takes alerts is told,
      // once, and tried again when it does not go out (alertOnce). A session that paused with its
      // question open told them when Claude asked.
      if (result.status === "blocked" && result.paused !== true) {
        const asked = questionsIn(comment);
        if (asked.length > 0) await alertOnce(deps, questionsAlert(claims.runId, claims.issueKey, asked), contactOf(request, deps));
      }
      // A run that stopped without asking, for good, waits on a person too: they are told, once.
      await alertStop(deps, { ticketKey: claims.issueKey, comment, goesOn }, contactOf(request, deps));
      // The ticket has the result now. If the next part cannot be handed on, the worker is
      // told so and asks again: see above.
      await handOn(claims, [...wrote.said, ...(late ? [late] : []), comment], request, deps);
      return json(200, { ok: true });
    }

    case "/runs/upload":
      return await transcriptUpload(claims, deps);

    case "/runs/resume": {
      if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run has a session" });
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      return await keepSession(claims, body, deps);
    }

    case "/runs/archive": {
      if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run saves to the shared disk" });
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      return await archiveUpload(claims, body, deps);
    }

    case "/runs/base-failures": {
      // A coding run asks what its repository's tests did on its base commit, or keeps what it found.
      if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run tests its change" });
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      return await baseFailures(claims, body, deps);
    }

    case "/runs/skill-copy": {
      // A copy of an imported skill, by its key, only to a run whose input names that key.
      if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run is given imported skills" });
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      return await handSkillCopy(claims, body, deps);
    }

    case "/runs/explanation": {
      if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run explains its own fix" });
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      return await keepRunExplanation(claims, target, body, deps);
    }

    case "/runs/review": {
      // Once its code reviews are settled, a coding run keeps them for its ticket's page.
      if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run reviews its pull request" });
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      return await keepRunReview(claims, target, body, deps);
    }

    case "/runs/security": {
      // Before it opens its pull request, a coding run asks what its change would bring in.
      if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run checks its pull request" });
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      return await handlePullCheck({ claims, body, deps });
    }

    case "/runs/screenshots": {
      if (isPlanClaims(claims) || !target) return json(403, { error: "only a coding run takes screenshots" });
      let body: unknown;
      try {
        body = JSON.parse(request.rawBody.toString("utf8"));
      } catch {
        return json(400, { error: "the body is not JSON" });
      }
      return await screenshotUploads(claims, body, deps);
    }

    case "/runs/ask":
      if (isPlanClaims(claims)) return json(403, { error: "only a coding run has a session" });
      return await sessionCallOf(request, claims, deps);

    default:
      return json(404, { error: "not found" });
  }
}

/** One of a coding run's session calls: see web/runs/sessions.ts. */
async function sessionCallOf(request: HttpRequest, claims: CodeClaims, deps: Deps): Promise<HttpResponse> {
  let body: unknown;
  if (request.method === "POST") {
    try {
      body = JSON.parse(request.rawBody.toString("utf8"));
    } catch {
      return json(400, { error: "the body is not JSON" });
    }
  }
  return await sessionCall(
    request.path,
    request.query,
    body,
    { runId: claims.runId, issueKey: claims.issueKey, repo: claims.repo },
    deps,
    contactOf(request, deps),
  );
}

/**
 * Which part of a plan a run did is known from the note written when the run started. If
 * that note never reached the ticket, the run's result would belong to no part: the plan
 * would stop there, and the label would start the part over against its own branch. So the
 * note is written late, before the result is, and only then: a note written while the run
 * is going could land after the result.
 *
 * `chain` is the ticket's newest plan, and the run's own. A run of a plan that has been
 * replaced gets no such note: after the newer plan it would read as a part of that one.
 *
 * Returns the note when one is to be written; the result's route writes it, just before the result.
 */
function lateStartNote(claims: CodeClaims, chain: Chain, said: readonly string[]): string | null {
  if (!claims.plan) return null;
  const noted = said.some((body) => {
    const note = readNote(body);
    return note?.kind === "part_started" && note.runId === claims.runId;
  });
  if (noted) return null;
  return startedComment({
    repo: claims.repo,
    branch: claims.branch,
    runId: claims.runId,
    part: { part: claims.plan.part + 1, of: chain.parts.length },
  });
}

/**
 * The runs a run's token ties it to: its own, the plan it does a part of, and the run whose
 * session it picks up. When any of them began before the ticket's newest start over, so did this
 * one: after a start over nothing is carried on from before it (sinceStartOver in messages.ts).
 */
function runsTiedTo(claims: RunClaims): string[] {
  if (isPlanClaims(claims)) return [claims.runId];
  return [claims.runId, ...(claims.plan ? [claims.plan.runId] : []), ...(claims.resumes ? [claims.resumes] : [])];
}

/**
 * `work`, with the lease on the ticket's posts held (web/development/posts.ts). Null when another
 * holds it for longer than the wait. Without a bucket there is no lease, and no start over either.
 */
async function underPostLease<T>(deps: Deps, ticketKey: string, work: () => Promise<T>): Promise<T | null> {
  const writes = deps.ui.development.writes;
  if (!writes) return await work();
  const lease = await takePostLease(deps, writes, ticketKey);
  if (!lease) return null;
  try {
    return await work();
  } finally {
    await releasePostLease(deps, writes, lease);
  }
}

/**
 * What people asked of the open pull request a run adds to: the ticket's comments (`comments`,
 * oldest first, whoever wrote them) after Autopilot's newest note that names that pull request,
 * saying it opened it or added to it. Only the key's own account writes Autopilot's notes, so
 * only its comments can be that note: a person's copy of one moves nothing. After it, every
 * comment counts but one that begins like Autopilot's notes: a person's own comment in Linear,
 * and the web app's Request changes, which it posts with Autopilot's key. The newest
 * MAX_REQUESTED of them, each cut to what the worker takes of one (`takes`, requestedTakesOf).
 * A worker that takes more than MAX_REQUESTED texts is also given, where the oldest of those is
 * a later part of a request for changes posted as several, the parts before it back to the
 * request's first, as the thread joins them (continuesRequest): a request is never cut in its
 * middle, and its first part holds the person's words and the worst findings. At most
 * `takes.texts` in all. They are untrusted: the worker shows them to the agent as data.
 */
export function requestedChanges(
  comments: readonly LinearComment[],
  target: RepoTarget,
  pull: number,
  takes: Readonly<RequestedTakes> = EVERY_WORKER,
): string[] {
  let from = -1;
  for (let i = comments.length - 1; i >= 0 && from < 0; i--) {
    const comment = comments[i]!;
    if (!comment.mine) continue;
    const note = readNote(comment.body);
    if (note?.kind !== "pr_opened") continue;
    const link = readPullLink(note.prUrl);
    if (link && link.owner === target.owner && link.name === target.name && link.number === pull) from = i;
  }
  if (from < 0) return [];
  const asked = comments
    .slice(from + 1)
    .map((comment) => ({ ...comment, body: comment.body.trim() }))
    .filter((comment) => comment.body !== "" && !comment.body.startsWith(NOTE_MARKER));
  let start = Math.max(0, asked.length - MAX_REQUESTED);
  while (start > 0 && asked.length - start < takes.texts && continuesRequest(asked[start]!, asked[start - 1]!)) start--;
  return asked.slice(start).map((comment) => head(comment.body, takes.chars));
}

/** What every worker takes of what people asked: a worker from before workers said what they take is given no more. */
const EVERY_WORKER: Readonly<RequestedTakes> = { texts: MAX_REQUESTED, chars: MAX_REQUESTED_CHARS };

/**
 * What the worker takes of what people asked, as it said in the body of its POST /runs/input
 * ({ requested: { texts, chars } }): the wider shape (REQUESTED_WIDE) when it said at least that
 * much, and never more, whatever it said. A body that is missing (a worker from before workers
 * said), does not read, or says less: what every worker takes, exactly as before.
 */
export function requestedTakesOf(body: Buffer): Readonly<RequestedTakes> {
  let said: unknown;
  try {
    said = JSON.parse(body.toString("utf8"));
  } catch {
    return EVERY_WORKER;
  }
  const takes = isRecord(said) ? said.requested : undefined;
  const wide =
    isRecord(takes) &&
    typeof takes.texts === "number" &&
    typeof takes.chars === "number" &&
    takes.texts >= REQUESTED_WIDE.texts &&
    takes.chars >= REQUESTED_WIDE.chars;
  return wide ? REQUESTED_WIDE : EVERY_WORKER;
}

/**
 * The record of a plan is kept as it is and handed to other runs, so anything shaped like a
 * credential is taken out of it here, once more: the worker has done so already.
 */
function withoutCredentials(plan: Plan, secrets: readonly (string | undefined)[]): Plan {
  return {
    summary: redact(plan.summary, secrets),
    parts: plan.parts.map((part) => ({
      repo: part.repo,
      task: redact(part.task, secrets),
      ...(part.askAbout ? { askAbout: part.askAbout.map((item) => redact(item, secrets)) } : {}),
    })),
    outside: plan.outside.map((item) => redact(item, secrets)),
  };
}

const planRecord = (
  claims: PlanClaims,
  result: RunResult,
  secrets: readonly (string | undefined)[],
): PlanRecord => ({
  v: 1,
  issueId: claims.issueId,
  runId: claims.runId,
  plan: withoutCredentials(result.plan!, secrets),
});

/**
 * The end of a run whose worker found, before it pushed, that the pull request it adds to was
 * merged or closed on GitHub: the same note the tick writes when it stops such a run (pull-over.ts).
 * Which of the two, and who merged it, is GitHub's to say; when it cannot be asked, the note says
 * "merged or closed".
 */
async function pullOverEnding(claims: CodeClaims, deps: Deps): Promise<string> {
  const url = `https://github.com/${claims.repo}/pull/${claims.continues}`;
  const ask = readPullLink(url);
  const pull = ask ? await askGitHub([ask], deps).then((got) => got.get(pullKey(ask)) ?? null).catch(() => null) : null;
  const state = pull?.state === "merged" || pull?.state === "closed" ? pull.state : null;
  return pullOverComment(claims.runId, { url: ask?.url ?? url, state, by: state === "merged" ? (pull?.mergedBy ?? null) : null });
}

/**
 * After a run's result is on the ticket: start what comes next in its plan, if anything
 * does. A plan starts its first part. A part that got its pull request, or needed none,
 * starts the part after it. Anything else ends there: the ticket says why, and a person
 * decides.
 *
 * The job is handed to this function itself. It may be handed over twice: the part's run
 * has a fixed id, and the job stops when it finds that id on the ticket.
 */
async function handOn(
  claims: RunClaims,
  said: readonly string[],
  request: HttpRequest,
  deps: Deps,
): Promise<void> {
  // Read in order, so that the worker's own result is found and not a note that its task
  // was found stopped.
  const notes = readNotes(said);
  const at = notes.findIndex((note) => note?.runId === claims.runId && note.state === "ended");
  const ended = notes[at];
  if (!ended) return;

  // AWS stopped the run before it had a pull request, or Claude Code went quiet: it starts
  // again by itself, when its note says so (restart.ts). The job is named after this run, so
  // doing it twice is safe.
  if (saysStartsAgain(said[at] ?? "")) {
    const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
    if (!baseUrl) throw new Error("This function cannot tell its own address");
    await startAgain(deps, { issueId: claims.issueId, runId: claims.runId, baseUrl });
    return;
  }
  if (ended.kind === "interrupted") return;

  let next: Pick<NextJob, "planRunId" | "chain" | "part"> | null = null;
  if (isPlanClaims(claims)) {
    if (ended.kind === "planned") next = { planRunId: claims.runId, chain: claims.runId, part: 0 };
  } else if (claims.plan && (ended.kind === "pr_opened" || ended.kind === "no_changes")) {
    const { runTokenKey } = await deps.secrets();
    const chain = readChain(said, runTokenKey, claims.issueId, claims.plan.runId);
    if (chain && claims.plan.part + 1 < chain.parts.length) {
      next = { planRunId: claims.plan.runId, chain: claims.plan.chain, part: claims.plan.part + 1 };
    }
  }
  if (!next) return;

  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) throw new Error("This function cannot tell its own address");
  try {
    await deps.enqueue({
      kind: "next",
      issueId: claims.issueId,
      ...next,
      baseUrl,
      receivedAt: deps.now(),
    });
    deps.recent.note("next part", `handed on: part ${next.part + 1} of plan ${next.planRunId}`);
  } catch (error) {
    deps.recent.note("next part", `not handed on: ${safeReason(error)}`);
    throw error;
  }
}

/**
 * What a planning run reads with: one token for every repository Autopilot works on, which
 * can read their code and write to none of them, and where each is cloned from. A sentence
 * instead when the GitHub App is not set up for it.
 *
 * The self-check asks for the same thing, so a setup that cannot plan shows at a deploy and
 * not at the first ticket.
 */
export async function planAccess(
  deps: Deps,
): Promise<{ github: GitHubAccess; repos: PlanInput["repos"] } | string> {
  const app = await deps.githubApp();
  let installationId: number | null = null;
  for (const target of repositories()) {
    const id = await app.repoInstallationId(target.owner, target.name);
    if (id === null) return `the GitHub App is not installed on ${target.name}`;
    // One token covers one installation. The repositories are one organisation's.
    if (installationId !== null && id !== installationId) {
      return "the repositories are not in one installation of the GitHub App";
    }
    installationId = id;
  }
  if (installationId === null) return "the GitHub App is not installed";

  const github = await app.createRepoToken(
    installationId,
    repositories().map((target) => target.name),
    "read",
  );
  const repos: PlanInput["repos"] = [];
  for (const target of repositories()) {
    const info = await deps.repo(github.token, target.owner, target.name).info();
    repos.push({
      key: target.key,
      owner: target.owner,
      name: target.name,
      what: target.what,
      cloneUrl: info.cloneUrl,
      defaultBranch: info.defaultBranch,
    });
  }
  return { github, repos };
}

/** What a planning run gets: the ticket, and what it reads the repositories with. */
/** The runs the notes name: those a ticket started over has had since. */
function runsNamed(said: readonly string[]): Set<string> {
  return new Set(readNotes(said).flatMap((note) => (note ? [note.runId] : [])));
}

async function planInput(
  claims: RunClaims,
  ticket: RunInput["issue"],
  said: readonly string[],
  deps: Deps,
): Promise<HttpResponse> {
  const access = await planAccess(deps);
  if (typeof access === "string") return json(409, { error: access });
  const chosen = await repoChoiceFor(claims, said, deps);
  const input: PlanInput = { kind: "plan", runId: claims.runId, issue: ticket, ...access, ...(chosen ? { chosen } : {}) };
  return json(200, input);
}

/**
 * Keeps the check's question as its run's question left for later (core's repoAskOf), the way a
 * session's is kept: the ticket's page shows it with AskCard, Home under Needs you, and the
 * answer starts the ticket's next run (answerParked in sessions.ts). Best effort: without it the
 * ticket still shows the question as text, answered there as any run's questions are. A question
 * that would not read as its readers read it is not kept: kept, every page would pass over it.
 */
async function keepRepoAsk(claims: RunClaims, candidates: readonly RepoCandidate[], deps: Deps): Promise<void> {
  const sessions = deps.ui.runs.sessions ?? null;
  const ask = repoAskOf({ runId: claims.runId, ticket: claims.issueKey, candidates, nowMs: deps.now() });
  if (!sessions || ask === null) return;
  if (readPendingAsk(structuredClone(ask)) === null) {
    deps.recent.note("POST /runs/result", `the repository question of run ${claims.runId} does not read as a question, so it was not kept`);
    return;
  }
  try {
    await openPending(sessions, claims.runId, ask);
    deps.recent.note("POST /runs/result", `run ${claims.runId} asks which repository ${claims.issueKey} needs`);
  } catch (error) {
    deps.recent.note("POST /runs/result", `the repository question of run ${claims.runId} was not kept: ${safeReason(error)}`);
  }
}

/**
 * The person's answer to the check before this one, when it asked which repository and the
 * answer was given in Autopilot: the check this run makes then goes by it. The check before is
 * the ticket's newest run that ended before this one; only one that asked counts. None when
 * there is none, or it cannot be read: the description still holds the answer (postToTicket).
 */
async function repoChoiceFor(claims: RunClaims, said: readonly string[], deps: Deps): Promise<RepoChoice | undefined> {
  const sessions = deps.ui.runs.sessions ?? null;
  if (!sessions) return undefined;
  const earlier = readNotes(before(said, claims.runId)).findLast((note) => note?.state === "ended");
  if (!earlier || earlier.kind !== "no_plan" || !RUN_ID.test(earlier.runId)) return undefined;
  try {
    const taken = await readParkedAnswer(sessions, earlier.runId);
    return (taken && taken.ask.ticket === claims.issueKey ? repoChoiceOf(taken.ask, taken.record) : null) ?? undefined;
  } catch (error) {
    deps.recent.note("plan input", `the answer to run ${earlier.runId}'s question was not read: ${safeReason(error)}`);
    return undefined;
  }
}

/**
 * A coding run's part of the plan, and the other parts for reference. A part that already
 * has its pull request comes with what that pull request changes, so this run can build on
 * the real thing: the route that was added, the field as it was named.
 *
 * The other parts are context, nothing more. One that cannot be read is left out, and the
 * run goes on without it.
 */
async function partOfPlan(chain: Chain, index: number, deps: Deps): Promise<PartOfPlan> {
  const { plan } = chain.record;
  const others: OtherPart[] = [];
  for (const [at, part] of plan.parts.entries()) {
    if (at === index) continue;
    const target = repoByKey(part.repo);
    if (!target) continue;
    const other: OtherPart = { part: at + 1, repo: repoFullName(target), task: part.task };
    const ask = readPullLink(chain.parts[at]?.prUrl);
    if (ask && ask.name === target.name) {
      other.pullUrl = ask.url;
      try {
        const granted = await repoToken(target.owner, target.name, deps, "review");
        const diff = granted
          ? await deps.repo(granted.access.token, target.owner, target.name).pullDiff(ask.number)
          : null;
        if (diff) {
          other.diff = diff.slice(0, MAX_OTHER_DIFF_CHARS);
          if (diff.length > MAX_OTHER_DIFF_CHARS) other.diffCut = true;
        }
      } catch (error) {
        deps.recent.note("plan input", `the change of part ${at + 1} was not read: ${safeReason(error)}`);
      }
    }
    others.push(other);
  }
  const askAbout = plan.parts[index]!.askAbout ?? [];
  return {
    part: index + 1,
    of: plan.parts.length,
    task: plan.parts[index]!.task,
    ...(askAbout.length > 0 ? { askAbout } : {}),
    others,
    outside: plan.outside,
  };
}

async function repoToken(
  owner: string,
  name: string,
  deps: Deps,
  access: "write" | "review" = "write",
): Promise<{ app: GitHubAppPort; access: GitHubAccess } | null> {
  const app = await deps.githubApp();
  const installationId = await app.repoInstallationId(owner, name);
  if (installationId === null) return null;
  return { app, access: await app.createRepoToken(installationId, name, access) };
}

/** What each kind of run may report. A planning run opens no pull request, a coding run makes no plan. */
const PLAN_STATUSES: readonly RunStatus[] = ["planned", "blocked", "failed", "timed_out"];
const CODE_STATUSES: readonly RunStatus[] = RUN_STATUSES.filter((status) => status !== "planned");

/** Returns the result, or a sentence saying what is wrong with it. */
export function parseRunResult(body: unknown, claims: RunClaims): RunResult | string {
  if (!isRecord(body)) return "the result must be an object";
  const allowed = isPlanClaims(claims) ? PLAN_STATUSES : CODE_STATUSES;
  if (!allowed.includes(body.status as RunStatus)) return "unknown status";
  if (typeof body.summary !== "string" || body.summary.trim() === "") return "summary is missing";

  const result: RunResult = {
    status: body.status as RunStatus,
    summary: tail(body.summary, 6000),
  };

  if (result.status === "pr_opened") {
    // Only a pull request in the run's own repository may be posted as the result.
    // GitHub writes names in its own letter case, so the comparison ignores case.
    const prefix = `https://github.com/${(claims as CodeClaims).repo}/pull/`.toLowerCase();
    const url = body.prUrl;
    if (typeof url !== "string" || !url.toLowerCase().startsWith(prefix)) {
      return "prUrl is not in the run's repository";
    }
    if (!/^[1-9][0-9]*$/.test(url.slice(prefix.length))) return "prUrl is not a pull request";
    result.prUrl = url;
    result.prNumber = Number(url.slice(prefix.length));
  }

  if (result.status === "planned") {
    const plan = readPlan(body.plan);
    if (typeof plan === "string") return plan;
    result.plan = plan;
  }
  // A repository check that could not tell the repository: the ones it may be. Only repositories
  // Autopilot works on, each once; anything else is left out, and the result still counts.
  if (isPlanClaims(claims) && result.status === "blocked" && Array.isArray(body.candidates)) {
    const candidates: RepoCandidate[] = [];
    for (const one of body.candidates.slice(0, MAX_REPOSITORIES)) {
      const target = isRecord(one) ? repoByKey(one.repo) : undefined;
      if (!target || candidates.some((seen) => seen.repo === target.key)) continue;
      const why = typeof (one as Record<string, unknown>).why === "string" ? ((one as Record<string, unknown>).why as string) : "";
      candidates.push({ repo: target.key, why: why.replace(/\s+/g, " ").trim().slice(0, MAX_CANDIDATE_WHY) });
    }
    if (candidates.length > 0) result.candidates = candidates;
  }

  if (body.details !== undefined) {
    if (!Array.isArray(body.details) || body.details.some((d) => typeof d !== "string")) {
      return "details must be a list of strings";
    }
    result.details = (body.details as string[]).slice(0, 50).map((d) => d.slice(0, 500));
  }
  if (body.logTail !== undefined) {
    if (typeof body.logTail !== "string") return "logTail must be text";
    result.logTail = tail(body.logTail, 8000);
  }
  if (body.stopped !== undefined) {
    if (typeof body.stopped !== "boolean") return "stopped must be true or false";
    if (body.stopped) result.stopped = true;
  }
  // A coding run that stopped with Claude's questions: whether its ask stays open. One that stopped
  // with them, at its time limit, or because Claude Code ended early: the commit its work was
  // saved to. Taken only as they should be: anything else is left out, and the result still counts.
  if (!isPlanClaims(claims)) {
    if (result.status === "blocked" && body.paused === true) result.paused = true;
    // Only a run that adds to a pull request can find it merged or closed.
    if (result.status === "blocked" && body.pullOver === true && claims.continues !== undefined) result.pullOver = true;
    const keeps = result.status === "blocked" || result.status === "timed_out" || result.status === "failed";
    if (keeps && typeof body.saved === "string" && COMMIT_SHA.test(body.saved)) result.saved = body.saved;
    // Also a run that ended done, when the bucket did not take its session: its worker left its folder on the shared disk.
    const done = result.status === "pr_opened" || result.status === "no_changes";
    if ((keeps || done) && body.sharedKept === true) result.sharedKept = true;
    // What Claude left for the ticket's next run: kept with the ticket, never posted on it.
    if (typeof body.notes === "string" && body.notes.trim() !== "") result.notes = body.notes.trim().slice(0, HISTORY_LIMITS.notes);
  }
  // What Claude Code and Codex used. Only shown: a record that does not read is left out, never the result.
  const usage = readUsage(body.usage);
  if (usage !== undefined && usage.length > 0) result.usage = usage;
  // Whether its Claude Code used the relay that keeps Claude's sign-in out of its commands' reach.
  // Taken only as it should be: anything else is left out, and the result still counts.
  const relay = body.claudeRelay;
  if (isRecord(relay) && typeof relay.used === "boolean") {
    const why = typeof relay.why === "string" ? relay.why.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    result.claudeRelay = relay.used ? { used: true } : { used: false, ...(why ? { why } : {}) };
  }
  const waits = readLimitWaits(body.waits);
  if (waits !== undefined && waits.length > 0) result.waits = waits;
  const signIn = readSignInSeen(body.signIn);
  if (Object.keys(signIn).length > 0) result.signIn = signIn;
  // Whose Claude plan it used (Team, step 3). Only kept: anything else is left out, never the result.
  const claudePlan = readClaudePlan(body.claudePlan);
  if (claudePlan !== null) result.claudePlan = claudePlan;
  // For Insights: the run's steps, and why it ended when the worker knows. Only kept: a list that
  // does not read is left out, never the result.
  const steps = readRunSteps(body.steps);
  if (steps !== undefined && steps.length > 0) result.steps = steps;
  if (typeof body.stepsCut === "number" && Number.isInteger(body.stepsCut) && body.stepsCut > 0) result.stepsCut = Math.min(body.stepsCut, 1_000_000);
  if (isEndReason(body.reason) && WORKER_END_REASONS.includes(body.reason)) result.reason = body.reason;
  return result;
}

/**
 * What a run's record keeps for Insights from its result: the kind of the note its ticket is given
 * and why it ended; the pull request it opened, with when (its steps say; else now), or added to;
 * its steps as the worker folded them.
 */
export function endFactsOf(claims: RunClaims, result: RunResult, comment: string, nowMs: number): EndFacts {
  const note = readNote(comment)?.kind ?? null;
  const addsTo = !isPlanClaims(claims) && claims.continues !== undefined;
  const openedAt = result.steps?.find((step) => step.k === "pr_opened")?.from ?? null;
  return {
    ending: { note, reason: endReasonOf(result) },
    ...(result.prUrl ? { pr: { url: result.prUrl, openedAt: addsTo ? null : (openedAt ?? nowMs), added: addsTo } } : {}),
    ...(result.steps ? { steps: result.steps, stepsCut: result.stepsCut ?? 0 } : {}),
    // How its Claude Code signed in, as its worker saw it, in place of what was known at its start.
    ...(result.signIn?.anthropic ? { billing: billingOf(result.signIn.anthropic.kind) } : {}),
    // Whose Claude plan it used, as its worker handed it in (Team, step 3).
    ...(result.claudePlan ? { plan: result.claudePlan } : {}),
  };
}

/** The ticket's notes from before a run's own first note: what was so when it was launched. */
function before(said: readonly string[], runId: string): string[] {
  const at = said.findIndex((body) => mentionsRun(body, runId));
  return at < 0 ? [...said] : said.slice(0, at);
}

/**
 * POST /runs/skill-copy: the kept copy of an imported skill, for a coding run whose skills name
 * it: those kept as the run started (claude-choice.ts), or, for a run started before they were
 * kept, the repository's now. A copy the run was not given is refused, whoever asks. The worker
 * checks the copy against its key again, and every path, size and count, before it stages it.
 */
async function handSkillCopy(claims: CodeClaims, body: unknown, deps: Deps): Promise<HttpResponse> {
  const copy = isRecord(body) ? body.copy : undefined;
  if (typeof copy !== "string" || !/^[0-9a-f]{64}$/.test(copy)) return json(400, { error: "no copy is named" });
  const own = await runSettingsOf(deps, claims);
  const skills = own?.skills ?? (await runSkillsFor(deps, claims.repo, undefined));
  if (!(skills.runImports ?? []).some((one) => one.copy === copy)) {
    deps.recent.note("POST /runs/skill-copy", `run ${claims.runId} asked for a copy it was not given`);
    return json(403, { error: "this run was not given that skill" });
  }
  try {
    const value = await keptCopyValue(deps, copy);
    if (value === null) return json(404, { error: "the copy is not kept, or does not match its key" });
    return json(200, { copy: value });
  } catch (error) {
    deps.recent.note("POST /runs/skill-copy", `a copy could not be read: ${safeReason(error)}`);
    return json(502, { error: "the copy could not be read" });
  }
}

/** A reading taken later than this past now is not one: the worker's clock and this one differ by seconds. */
const READING_AHEAD_MS = 5 * 60_000;

/**
 * POST /runs/limit: `{ reading, signIn? }`, a reading of the plan a run or task took as it worked,
 * sent as it changed (the worker's usage.ts), with how its agents signed in as it saw them. Kept
 * at once for the meters and the Usage page; its result's readings later are not added twice.
 */
async function liveReading(runId: string, ticket: string | null, request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  let body: unknown;
  try {
    body = JSON.parse(request.rawBody.toString("utf8"));
  } catch {
    return json(400, { error: "the body is not JSON" });
  }
  const reading = isRecord(body) ? readLimitReading(body.reading) : null;
  if (reading === null || reading.at > deps.now() + READING_AHEAD_MS) return json(400, { error: "no reading" });
  // A reading of a person's own plan is kept with that plan, never the shared one's (Team, step 4).
  const plan = isRecord(body) ? readClaudePlan(body.claudePlan) : null;
  await keepLiveReading(deps, runId, reading, ticket, planIdOf(plan));
  await keepSeen(deps, readSignInSeen(isRecord(body) ? body.signIn : undefined), plan);
  return json(200, { ok: true });
}
