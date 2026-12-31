import {
  bindingName,
  bindingsRefusal,
  chooseSkill,
  defaultRunSkills,
  fillPlaceholders,
  findingsTable,
  head,
  readReviewAnswer,
  readRunSkills,
  shownFinding,
  suiteCommand,
  fitReviewCard,
  type KeptPullReview,
  type NumberedFinding,
  type ReviewAnswer,
  type ReviewCard,
  type ReviewRole,
  type RoleBinding,
  type RunInput,
  type RunSkills,
} from "@autopilot/core";
import { HttpError } from "@autopilot/connectors/http";
import { reviewMarker, runCodex } from "../codex";
import { probeSandboxOnce } from "../codex-sandbox";
import { readRubric } from "../library";
import { repositoryLine, reviewPrompt, reviewVerdict, type ReviewNote, type ReviewOutcome } from "../prompt";
import type { OpenPull } from "./branch";
import type { RunGitHub } from "./github";
import { oneLine, type StepKit } from "./kit";
import { makeReviewCopy, removeReviewCopy, type ReviewCopy } from "./review-copy";
import { invariantsNotGiven, readInvariants, type GivenInvariants } from "./review-invariants";
import { reviewRounds, type FixPlace, type Rounds } from "./review-fixes";

/**
 * Kept for the report at the end. A review inside a coding run has no clock of its own: it gets
 * what the run has left less this, which is no limit in a real run, and silence ends a hung one
 * (CODEX_QUIET_MS). A review asked for on its own is a task with its own clock (modes/review.ts).
 */
const FINISH_MS = 60_000;
/** The waits before each new try at leaving the review on the pull request. */
const POST_WAITS = [5_000, 15_000, 30_000];
/** Kept after the last try at leaving the review, for the report. */
const REPORT_MS = 30_000;

/**
 * What the pull request says about the review while it is still to come. The review is made
 * after the checks, on the change as it ends up, and its section is left below as a comment.
 */
export const REVIEW_LATER: ReviewNote = {
  ran: true,
  text: "Codex reviews this pull request once its checks have run, and leaves its review below as a comment.",
};

/* ------------------------------------------------------------------ who reviews */

/** The reviewer of a role, as the run's settings bind it, and the rubric it judges with. */
export interface Reviewer {
  role: ReviewRole;
  binding: RoleBinding;
  /** As people say it: "Codex · High effort". */
  by: string;
  /** The library skill whose rubric it uses. */
  rubric: string;
  /** Why it may not review (bindingsRefusal), or null. */
  refused: string | null;
  skills: RunSkills;
}

/**
 * Who reviews for a role. The run's settings came with its input (RunInput.skills; the defaults
 * for an input from before). The author is the model this run's Claude Code works with: the
 * ticket's pick, or the setting. The rubric is the run's skill's when it is a library skill,
 * otherwise the default library skill's (core's chooseSkill).
 */
export function reviewerOf(kit: StepKit, input: RunInput, role: ReviewRole): Reviewer {
  const { ctx } = kit;
  const skills = readRunSkills(input.skills) ?? defaultRunSkills(null);
  const binding = skills.bindings[role];
  const author = {
    model: ctx.claudeModel ?? skills.bindings.author.model,
    effort: ctx.claudeEffort ?? skills.bindings.author.effort,
  };
  const refused = bindingsRefusal({ ...skills.bindings, author }, skills.sameKindAllowed);
  return { role, binding, by: bindingName(binding), rubric: chooseSkill(skills, []).rubric, refused, skills };
}

/** One look by the reviewer: what it was asked, and where. */
export interface Asking {
  input: RunInput;
  reviewer: Reviewer;
  reviewDir: string;
  /** The runner's own clone, which holds the commit. */
  trusted: string;
  /** The commit whose tree the reviewer reads. */
  commit: string;
  /** The most the look may take: what the run has left. Infinity: no limit. */
  timeMs: number;
  /**
   * The prompt, given the rubric with its placeholders filled, the line on the repository, and,
   * when no copy is given, the invariants file's text or why it could not be given (null: none
   * is set, or the reviewer reads it in its copy).
   */
  prompt(rubric: string, repository: string, invariants: GivenInvariants | null): string;
}

/**
 * The repository as a reviewer had it: "off" when the repository's settings do not give the
 * reviewers a copy (the ordinary case: the change alone, with nothing missing), else the copy
 * made, or why it could not be.
 */
export type GivenCopy = "off" | ReviewCopy;

/** The note on a review whose invariants file could not be given, or null. */
export const invariantsNote = (given: GivenInvariants | null): string | null => (given !== null && "why" in given ? invariantsNotGiven(given.why) : null);

/** Why the reviewer read without the repository it was meant to have; null when off, or given. */
export const copyFailed = (copy: GivenCopy): string | null => (copy === "off" || copy.given ? null : copy.why);

export type Looked =
  | { ran: true; answer: ReviewAnswer; copy: GivenCopy; invariants: GivenInvariants | null }
  | { ran: false; reason: string };

/**
 * One review by the role's reviewer: its binding checked (the judge is never the author), its
 * rubric read from the image and filled, the commit's tree copied for it only when the
 * repository's settings say the reviewers read it (steps/review-copy.ts), then Codex, as its own user, in its own folder, read-only, holding only its key. Its answer is
 * cleaned of the run's credentials and read strictly (core's readReviewAnswer). A reviewer that
 * cannot run says why: then there is no review, and nobody reviews in its place.
 */
export async function askReviewer(kit: StepKit, at: Asking): Promise<Looked> {
  const { ctx } = kit;
  const { reviewer } = at;
  if (reviewer.refused !== null) return { ran: false, reason: reviewer.refused };
  if (at.timeMs < 30_000) return { ran: false, reason: "There was no time left for it." };
  if (ctx.stopRequested?.() === true) return { ran: false, reason: "The run is being stopped." };
  const written = ctx.skillsDir === undefined ? null : await readRubric(ctx.skillsDir, reviewer.rubric, reviewer.role).catch(() => null);
  if (written === null) return { ran: false, reason: `The rubric of Autopilot's skill ${reviewer.rubric} could not be read.` };
  const suite = ctx.testSuite?.(at.input.repo.name) ?? null;
  const rubric = fillPlaceholders(written, { invariants: reviewer.skills.invariants, test: suite ? suiteCommand(suite) : null });

  const started = ctx.now();
  await kit.handOver(at.reviewDir, ctx.reviewer);
  // Off unless the repository's settings say true: the whole tree would leave for the model.
  // Made after the hand-over: the reviewer's user is given none of it, and can only read it.
  const copy: GivenCopy =
    reviewer.skills.reviewersReadRepository === true
      ? await makeReviewCopy(kit, { trusted: at.trusted, commit: at.commit, reviewDir: at.reviewDir })
      : "off";
  // Without the copy (off, or it could not be made), the file the owner named for the reviews is
  // given as text, from the same commit: a reviewer never goes without both.
  const path = reviewer.skills.invariants;
  const given = copy !== "off" && copy.given;
  const invariants = !given && path !== null ? await readInvariants(kit, { trusted: at.trusted, commit: at.commit, path }) : null;
  let review: ReviewNote;
  try {
    // Once per task, before Codex first works with its tools: a measurement that changes nothing.
    if (ctx.codexKey) {
      await probeSandboxOnce({
        exec: ctx.exec,
        command: ctx.codexCommand,
        cwd: at.reviewDir,
        home: ctx.reviewer.home,
        path: ctx.path,
        uid: ctx.reviewer.uid,
        gid: ctx.reviewer.gid,
        log: ctx.log,
        timeoutMs: ctx.sandboxProbeMs,
      });
    }
    review = await runCodex(ctx.exec, {
      command: ctx.codexCommand,
      apiKey: ctx.codexKey,
      cwd: at.reviewDir,
      home: ctx.reviewer.home,
      path: ctx.path,
      uid: ctx.reviewer.uid,
      gid: ctx.reviewer.gid,
      prompt: at.prompt(
        rubric,
        repositoryLine(copy === "off" ? "off" : copy.given ? { given: true, commit: at.commit } : copy, reviewer.role === "planReviewer" ? "plan" : "change"),
        invariants,
      ),
      timeoutMs: Math.max(1_000, at.timeMs - (ctx.now() - started)),
      ...(ctx.quietMs === undefined ? {} : { quietMs: ctx.quietMs }),
      ...(reviewer.binding.model === "default" ? (ctx.codexModel ? { model: ctx.codexModel } : {}) : { model: reviewer.binding.model }),
      effort: reviewer.binding.effort,
      log: ctx.log,
      ...(ctx.usage ? { usage: { tally: ctx.usage, step: reviewer.role === "planReviewer" ? ("plan_review" as const) : ("code_review" as const) } } : {}),
    });
  } finally {
    await kit.stopUser(ctx.reviewer);
    if (copy !== "off") await removeReviewCopy(kit, at.reviewDir);
  }
  if (!review.ran) return review;
  // Codex read with its own key in reach, and what it read can ask it to print the key.
  return { ran: true, answer: readReviewAnswer(ctx.log.clean(review.text)), copy, invariants };
}

/** A review's card, for the run page: the worst findings first, cut to fit an event. */
export function cardOf(reviewer: Reviewer, role: "plan" | "code", round: number, findings: readonly NumberedFinding[], more: number): ReviewCard {
  return fitReviewCard({ role, by: reviewer.by, rubric: reviewer.rubric, round, findings: findings.map(shownFinding), more });
}

/** What the reviewer said besides its block, short, for the run page. Empty when it said nothing. */
export const proseOf = (answer: ReviewAnswer): string => head(answer.prose.trim(), 1_200);

/** The words for a review that was to read the repository and could not: never said when off. */
export const diffAloneWords = (why: string): string => `Codex read the diff alone: the repository could not be given to it (${oneLine(why, 200)}).`;

/* ------------------------------------------------------------------ the code review */

export interface CodeReviewPlace extends FixPlace {
  reviewDir: string;
  /** The whole change since the base, as last committed. */
  patch: Buffer;
  /** The commit the pull request ends at, as pushed: what Codex reads. */
  commit: string;
  pull: OpenPull;
  github(): Promise<RunGitHub>;
}

export interface CodeReview {
  rounds: Rounds;
  /** The commit the pull request ends at after the review's rounds of fixes. */
  head: string;
  /** Why the review could not be left on the pull request. Unset once it is there. */
  notLeft?: string;
}

/**
 * The code review: the whole change, once the checks have run, judged by the code reviewer with
 * the skill's rubric; its critical and high findings go back to the author at most twice, each
 * fix tested and reviewed again (steps/review-fixes.ts). Then the review's section is left on
 * the pull request as a comment, and kept for the ticket's page. Nothing in it blocks: the pull
 * request is open, and Merge stays the gate.
 */
export async function reviewPullRequest(kit: StepKit, at: CodeReviewPlace): Promise<CodeReview> {
  const { ctx, events } = kit;
  const { log } = ctx;
  kit.checkpoint("the code review");
  const reviewer = reviewerOf(kit, at.input, "codeReviewer");
  const rounds = await reviewRounds(kit, {
    ...at,
    reviewer,
    reviewMs: () => ctx.deadlineAt - ctx.now() - FINISH_MS,
    look: (round, commit, patch, earlier) =>
      askReviewer(kit, {
        input: at.input,
        reviewer,
        reviewDir: at.reviewDir,
        trusted: at.trusted,
        commit,
        timeMs: ctx.deadlineAt - ctx.now() - FINISH_MS,
        prompt: (rubric, repository, invariants) => reviewPrompt(at.input, patch.toString("utf8"), { rubric, repository, invariants, earlier, round }),
      }),
  });
  // A stop while Codex or Claude Code worked killed them: what they said is not a review.
  kit.checkpoint("leaving the review");

  const body = reviewSectionComment(rounds, at.input.runId, (text, max) => log.cleanTail(text, max));
  // Kept first, as Autopilot's own record of Codex's word, then left on the pull request: its
  // comment is never ahead of the record. A review kept whose comment is not left never lets
  // Autopilot merge by itself (the comment must say the same).
  await keepReview(kit, at, rounds);
  const notLeft = await leaveReview(kit, at, body);
  if (notLeft === undefined) {
    log.step(`Left the code review on pull request #${at.pull.number}`);
    return { rounds, head: rounds.head };
  }
  // The verdict still reaches the ticket, in the run's last note, which says the comment is
  // not on the pull request.
  events.emit({
    phase: 5,
    kind: "note",
    title: "Could not post Codex's review on the pull request",
    note: head(notLeft, 500),
    bad: true,
    doing: "",
  });
  return { rounds, head: rounds.head, notLeft };
}

/** How the code review went, by its last review that ran. */
export function outcomeOf(rounds: Rounds): ReviewOutcome {
  return rounds.last === null ? { ran: false, reason: rounds.didNotRun ?? "It did not run." } : { ran: true, verdict: rounds.last.verdict };
}

/**
 * The pull request's Review section, as a comment: who reviewed with which rubric, the table of
 * findings and what became of each (core's findingsTable), then the last review's verdict line
 * in its one exact form, and the hidden mark with the commit it read. Every text in it came from
 * an agent: credentials out, no mention, nothing that could pass for the mark or a verdict line.
 */
export function reviewSectionComment(rounds: Rounds, runId: string, clean: (text: string, maxChars: number) => string): string {
  const quiet = (text: string, max: number) =>
    clean(text, max)
      .replace(/@(?=[A-Za-z0-9])/g, "@​")
      .replace(/<!--/g, "<​!--")
      .replace(/-->/g, "--​>")
      .replace(/^(\s*)(verdict\s*:)/gim, "$1​$2")
      .replace(/^([ \t]*)(?=#|[-*_=][-*_= \t]*$)/gm, "$1​")
      .trim();
  const outcome = outcomeOf(rounds);
  const verdict = outcome.ran ? (outcome.verdict === "approve" ? "approve" : outcome.verdict === "request_changes" ? "request-changes" : "none") : "none";
  const mark = reviewMarker(verdict, runId, rounds.last?.commit);
  if (!outcome.ran) {
    return ["## Review", "**Codex** did not review this pull request.", "", `Did not run: ${quiet(outcome.reason, 500)}`, mark].join("\n");
  }
  const lead =
    verdict === "approve"
      ? "**Codex** reviewed this pull request: **approve**."
      : verdict === "request-changes"
        ? "**Codex** reviewed this pull request: **request changes**."
        : "**Codex** reviewed this pull request and gave no verdict.";
  const reviews = rounds.ran === 1 ? "1 review" : `${rounds.ran} reviews`;
  const unread = rounds.last?.unread ? [`The last review's answer could not be read (${quiet(rounds.last.unread, 200)}), so it gave no verdict.`] : [];
  const alone = rounds.diffAlone !== null ? [quiet(diffAloneWords(rounds.diffAlone), 400)] : [];
  const stopped = rounds.stoppedWhy !== null ? [quiet(rounds.stoppedWhy, 400)] : [];
  const findings = findingsTable(rounds.settled);
  return [
    "## Review",
    lead,
    "",
    `${quiet(rounds.by, 80)}, with ${rounds.rubric}'s rubric, ${reviews}.`,
    ...alone,
    ...stopped,
    "",
    findings,
    ...(unread.length > 0 ? ["", ...unread] : []),
    "",
    ...(verdict === "approve" ? ["Verdict: approve"] : verdict === "request-changes" ? ["Verdict: request changes"] : []),
    "<sub>Critical and high findings go back to Claude Code, at most twice. The review informs and does not block a person's merge.</sub>",
    mark,
  ].join("\n");
}

/**
 * Posts the review, trying again while the run has time: GitHub fails for a moment now and
 * then. An answer that got lost can hide a comment that was made, so before each new try the
 * run looks for its comment among the pull request's newest, written as its own GitHub App,
 * and never posts it twice. Undefined once the comment is there; otherwise why it is not.
 */
async function leaveReview(kit: StepKit, at: CodeReviewPlace, body: string): Promise<string | undefined> {
  const { ctx } = kit;
  const since = new Date(ctx.now() - 10 * 60_000).toISOString();
  for (let tries = 0; ; tries++) {
    try {
      const github = await at.github();
      if (tries > 0 && (await github.hasComment(at.pull.number, at.input.author.name, body, since))) {
        return undefined;
      }
      await github.comment(at.pull.number, body);
      return undefined;
    } catch (error) {
      const why = kit.describe(error);
      ctx.log.step(`Codex's review could not be left on the pull request: ${why}`);
      // GitHub said no, and would say it again: a locked conversation, a pull request gone.
      const refused =
        error instanceof HttpError && error.status >= 400 && error.status < 500 && ![403, 408, 429].includes(error.status);
      const wait = POST_WAITS[tries];
      if (refused || wait === undefined || ctx.now() + wait + REPORT_MS >= ctx.deadlineAt) return why;
      await kit.sleep(wait);
    }
  }
}

/**
 * Keeps the pull request's review for its ticket's page (POST /runs/review), over the one before.
 * Never throws: without it, the page shows no Code review card, and the pull request still has
 * the comment.
 */
async function keepReview(kit: StepKit, at: CodeReviewPlace, rounds: Rounds): Promise<void> {
  const { ctx } = kit;
  const send = ctx.control.reviewed;
  if (!send) return;
  const kept: KeptPullReview = {
    v: 1,
    repo: `${at.input.repo.owner}/${at.input.repo.name}`,
    pull: at.pull.number,
    runId: at.input.runId,
    sha: rounds.last?.commit ?? rounds.head,
    at: new Date(ctx.now()).toISOString(),
    by: rounds.by,
    rubric: rounds.rubric,
    rounds: rounds.ran,
    didNotRun: rounds.ran === 0 ? head(rounds.didNotRun ?? "It did not run.", 500) : null,
    findings: rounds.settled,
    // As the comment's mark says it, from the same last review: the API keeps it as Codex's word.
    verdict: rounds.last === null ? "did_not_run" : rounds.last.verdict,
  };
  try {
    await send(kept);
    ctx.log.step(`The code review is kept for pull request #${at.pull.number}`);
  } catch (error) {
    ctx.log.step(`The code review was not kept: ${kit.describe(error)}`);
  }
}

/**
 * How the code review ends the run's account on the ticket. The Codex check's line comes last:
 * the control function reads it there. Before it, when the review is not on the pull request,
 * a line that says so.
 */
export function reviewLines(outcome: CodeReview): string {
  const verdict = reviewVerdict(outcomeOf(outcome.rounds), outcome.notLeft === undefined);
  return outcome.notLeft === undefined
    ? verdict
    : `Codex's review comment could not be posted on the pull request: ${oneLine(outcome.notLeft, 200)}\n\n${verdict}`;
}
