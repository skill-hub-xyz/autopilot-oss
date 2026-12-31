import {
  FINDING_SEVERITIES,
  fitRequested,
  isOpenFinding,
  pullFindingsOf,
  pullReviewKey,
  readKeptPullReview,
  requestedFindingText,
  requestedParts,
  type FeaturePull,
  type FeatureRepoRow,
  type KeptPullReview,
  type PullFindings,
  type RequestedFindings,
} from "@autopilot/core";
import type { Deps } from "../../ports";

/**
 * A pull request's code review on its ticket's page (FeatureRepoRow.evidence.findings): what the
 * newest coding run that reviewed it kept through POST /runs/review (tasks/run-review.ts).
 *
 * Only read: nothing here asks for a review. One that is missing, cannot be read, or cannot be
 * fetched is none, and the page reads as it did before reviews were kept.
 */
export async function pullFindingsFor(deps: Deps, repo: string, pull: number): Promise<PullFindings | null> {
  try {
    const kept = await keptReviewOf(deps, repo, pull);
    return kept === null ? null : pullFindingsOf(kept);
  } catch {
    return null;
  }
}

/** A pull request's kept code review, or null when there is none it can be. Throws when the bucket cannot be read. */
async function keptReviewOf(deps: Deps, repo: string, pull: number): Promise<KeptPullReview | null> {
  const objects = deps.ui.development.writes;
  const [owner = "", name = ""] = repo.split("/");
  if (!objects || owner === "" || name === "") return null;
  const read = await objects.getJsonTagged(pullReviewKey({ owner, name }, pull));
  const kept = read === null ? null : readKeptPullReview(read.value);
  // A review kept for another pull request is not this one's.
  if (kept === null || kept.repo.toLowerCase() !== repo.toLowerCase() || kept.pull !== pull) return null;
  return kept;
}

/**
 * The text of a request for changes that sends the code review's findings back, written from
 * Autopilot's own record of each review: never from the browser's words. Each finding named must
 * be one the review kept now left open on one of the ticket's open pull requests (`open`), and
 * the page must have read it from that very review: each run numbers its findings from F1, so
 * the same id in a newer run's review is another finding. Anything else, a page that does not
 * say which review it read included, means the page was read before the review changed, and
 * nothing is sent (`stale`). The text
 * comes as the comments it is posted as (requestedParts): one when it fits, more when not, none
 * cut. Only past REQUESTED_PARTS_MAX comments do findings stay behind, the worst going first;
 * `left` counts them.
 * Throws when a review cannot be read.
 */
export async function requestedFromReviews(
  deps: Deps,
  open: readonly FeaturePull[],
  words: string,
  asked: readonly RequestedFindings[],
): Promise<{ parts: string[]; left: number } | { stale: true }> {
  const groups = [];
  for (const each of asked) {
    const pull = open.find((one) => one.state === "open" && one.repo.toLowerCase() === each.repo.toLowerCase() && one.number === each.pull);
    if (!pull) return { stale: true };
    const kept = await keptReviewOf(deps, pull.repo, pull.number);
    if (kept === null || kept.didNotRun !== null || each.review !== kept.runId) return { stale: true };
    const findings = [];
    for (const id of each.ids) {
      const finding = kept.findings.find((one) => one.id === id);
      if (!finding || !isOpenFinding(finding)) return { stale: true };
      const text = requestedFindingText(finding);
      findings.push({ id, severity: finding.severity, size: text.length, text });
    }
    // The worst first, then as the review listed them, whatever order the page sent.
    const order = (id: string) => kept.findings.findIndex((one) => one.id === id);
    findings.sort((a, b) => FINDING_SEVERITIES.indexOf(a.severity) - FINDING_SEVERITIES.indexOf(b.severity) || order(a.id) - order(b.id));
    groups.push({ repo: pull.repo, pull: pull.number, findings });
  }
  const fit = fitRequested(words.length, groups);
  return { parts: requestedParts(words, fit.groups), left: fit.left };
}

/**
 * The page's rows with each pull request's code review. `rows` are the rows as first made, whose
 * pull requests are known; `more` is what is still read for them, side by side with the reviews.
 * A review never fails the page.
 */
export async function withFindings(
  deps: Deps,
  rows: FeatureRepoRow[],
  more: (rows: FeatureRepoRow[]) => Promise<FeatureRepoRow[]>,
): Promise<FeatureRepoRow[]> {
  const keyOf = (row: FeatureRepoRow) => (row.pull ? `${row.pull.repo}#${row.pull.number}`.toLowerCase() : "");
  const [made, found] = await Promise.all([
    more(rows),
    Promise.all(rows.map(async (row) => [keyOf(row), row.pull && row.evidence ? await pullFindingsFor(deps, row.pull.repo, row.pull.number) : null] as const)),
  ]);
  const byPull = new Map(found);
  // Left out when there is none: a pull request no run reviewed reads exactly as before.
  return made.map((row) => {
    const findings = byPull.get(keyOf(row));
    return row.evidence && findings ? { ...row, evidence: { ...row.evidence, findings } } : row;
  });
}
