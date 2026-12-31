import {
  FINDING_LIMITS,
  head,
  pullReviewKey,
  readKeptPullReview,
  redact,
  type CodeClaims,
  type KeptPullReview,
  type RepoTarget,
} from "@autopilot/core";
import { safeReason } from "../errors";
import { json, type HttpResponse } from "../http";
import type { Deps } from "../ports";
import { moveStamp } from "../stamp";
import { keepCodexWord } from "../web/development/codex-word";
import { ownPullOf } from "../web/development/own-pulls";
import { AGAIN, DraftBusy, untilWritten } from "../web/tickets/record";

/**
 * POST /runs/review: a coding run hands in what became of its pull request's code review, once
 * its reviews are settled (the worker's control.ts `reviewed`). It is kept where the ticket's
 * page reads it (`pullReviewKey`, web/development/review-findings.ts), over the one an earlier
 * run kept for the same pull request: the newest run's review is the one that counts.
 *
 * The body is exactly a KeptPullReview. Every text in it was written by an agent (the reviewer,
 * or the author's reasons), so each is cleaned of anything shaped like a credential before it is
 * kept. Nothing is asked of GitHub or Linear beyond what every run call asks. Its verdict, when
 * the worker says it, is kept besides as Codex's word on the pull request (codex-word.ts), with
 * the time it is kept here: a time in the body is not what counts.
 *
 * A run that opens a new pull request is not told its number in its token: any pull request of
 * the repository passes the checks below but one, Autopilot's own record of who opened it
 * (own-pulls.ts). One opened for another ticket is refused; one with no record is kept, and its
 * word counts for no ticket whose runs do not include this run (auto-merge.ts).
 *
 * 200 once kept; 400 when it cannot be read; 403 when it speaks of another repository, another
 * run, a pull request the run does not add to, or another ticket's; 409 with nowhere to keep it;
 * 502 and 503 when the bucket could not be read or written, which the worker tries again.
 */
export async function keepRunReview(claims: CodeClaims, target: RepoTarget, body: unknown, deps: Deps): Promise<HttpResponse> {
  const told = readKeptPullReview(body);
  if (told === null) return json(400, { error: "the review cannot be read" });
  if (told.repo.toLowerCase() !== claims.repo.toLowerCase()) return json(403, { error: "this run works in another repository" });
  if (told.runId !== claims.runId) return json(403, { error: "this review is another run's" });
  // A run that adds to a pull request speaks of that one alone: the launcher checked it.
  if (claims.continues !== undefined && claims.continues !== told.pull) {
    return json(403, { error: "this run adds to another pull request" });
  }
  const objects = deps.ui.development.writes;
  if (!objects) return json(409, { error: REVIEW_NO_BUCKET });

  const kept = cleaned(told);
  const key = pullReviewKey(target, kept.pull);
  const name = `${claims.repo}#${kept.pull}`;
  try {
    // Opened by Autopilot for another ticket: not this run's to review.
    const opened = await ownPullOf(deps, target.owner, target.name, kept.pull, true);
    if (opened !== null && opened.ticket !== claims.issueKey) {
      deps.recent.note(KEEPING, `run ${claims.runId} of ${claims.issueKey} handed in a review of ${name}, ${opened.ticket}'s pull request: refused`);
      return json(403, { error: "this pull request is another ticket's" });
    }
    await untilWritten(deps, async () => {
      const read = await objects.getJsonTagged(key);
      const condition = read === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: read.etag };
      return (await objects.putJsonIf(key, kept, condition)) !== null ? true : AGAIN;
    });
    // Codex's word, as the run's comment marks it: what Merge automatically goes by, stamped here.
    if (kept.verdict !== undefined) {
      await keepCodexWord(deps, objects, { repo: `${target.owner}/${target.name}`, pull: kept.pull, runId: claims.runId, by: "run", sha: kept.sha, verdict: kept.verdict });
    }
  } catch (error) {
    deps.recent.note(KEEPING, `the code review of ${name} was not kept: ${safeReason(error)}`);
    return error instanceof DraftBusy ? json(503, { error: "the code review is busy with another change" }) : json(502, { error: "the code review could not be kept" });
  }
  deps.recent.note(
    KEEPING,
    `${name} at ${kept.sha.slice(0, 7)}, by run ${claims.runId}: ${kept.didNotRun === null ? `${kept.rounds} reviews, ${kept.findings.length} findings` : "no review"}`,
  );
  await moveStamp(deps);
  return json(200, { ok: true });
}

export const REVIEW_NO_BUCKET = "Autopilot has no bucket to keep code reviews in yet";

const KEEPING = "POST /runs/review";

/** Text an agent wrote, with nothing shaped like a credential, and still within its limit. */
const scrub = (text: string, max: number): string => head(redact(text), max);

/** The review with every agent's text cleaned. The limits are readKeptPullReview's own. */
function cleaned(review: KeptPullReview): KeptPullReview {
  return {
    ...review,
    by: scrub(review.by, 80),
    didNotRun: review.didNotRun === null ? null : scrub(review.didNotRun, 500),
    findings: review.findings.map((finding) => ({
      ...finding,
      title: scrub(finding.title, FINDING_LIMITS.title) || "A finding",
      place: scrub(finding.place, FINDING_LIMITS.place),
      why: scrub(finding.why, FINDING_LIMITS.why),
      fix: scrub(finding.fix, FINDING_LIMITS.fix),
      ...(finding.reason === undefined ? {} : { reason: scrub(finding.reason, FINDING_LIMITS.reason) }),
    })),
  };
}
