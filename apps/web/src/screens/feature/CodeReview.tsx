import { FINDING_SEVERITIES, type PullFindings, type ShownFinding } from "@autopilot/core/screens";
import type { FeatureDetail } from "../../api/types";
import { StatusMark } from "../../components/StatusPill";
import { FindingRows } from "../run/ReviewCard";
import { pullKey } from "./conflicts";
import "./code-review.css";

/** "Codex · High effort, with ap-feature's rubric, 2 reviews". */
export function reviewedByLine(findings: Pick<PullFindings, "by" | "rubric" | "rounds">): string {
  return `${findings.by}, with ${findings.rubric}'s rubric, ${findings.rounds === 1 ? "1 review" : `${findings.rounds} reviews`}`;
}

/** The worst first, then in the order they came, as the pull request lists them. */
export const worstFirst = (findings: readonly ShownFinding[]): ShownFinding[] =>
  findings
    .map((finding, i) => ({ finding, i }))
    .sort((a, b) => FINDING_SEVERITIES.indexOf(a.finding.severity) - FINDING_SEVERITIES.indexOf(b.finding.severity) || a.i - b.i)
    .map(({ finding }) => finding);

/**
 * A pull request's code review on the ticket page, in its evidence after Codex's word: who
 * reviewed with which rubric, each finding with what became of it, and whether the pull request
 * has moved on since. Nothing at all for a pull request no run reviewed.
 */
export function CodeReview({ row }: { row: FeatureDetail["repos"][number] }) {
  const findings = row.evidence?.findings ?? null;
  if (findings === null) return null;
  const movedOn = row.pull !== null && row.pull.headSha !== findings.sha;
  return (
    <div className="evidence__part code-review">
      <h4 className="evidence__title">Code review</h4>
      {findings.didNotRun !== null ? (
        <>
          <StatusMark tone="neutral" label="No review" />
          <p className="caption">{findings.didNotRun}</p>
        </>
      ) : (
        <>
          <p className="caption">{reviewedByLine(findings)}</p>
          {movedOn && (
            <p className="evidence__behind">
              <StatusMark tone="attention" label="Before the latest commit" />
              <span className="caption">The pull request has moved on since this review.</span>
            </p>
          )}
          <FindingRows findings={worstFirst(findings.findings)} more={0} />
        </>
      )}
    </div>
  );
}

/** The critical and high findings still open on the pull requests a Merge press merges: what its confirm counts. */
export function openFindingsOf(detail: Pick<FeatureDetail, "repos">, merges: readonly { repo: string; number: number }[]): number {
  const merged = new Set(merges.map(pullKey));
  return detail.repos.reduce((sum, row) => (row.pull && merged.has(pullKey(row.pull)) ? sum + (row.evidence?.findings?.open ?? 0) : sum), 0);
}
