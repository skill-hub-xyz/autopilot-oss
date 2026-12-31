import { useMemo, useState } from "react";
import {
  SEVERITY_NAMES,
  fitRequested,
  isOpenFinding,
  tickedAtFirst,
  type RequestedFindings,
  type ShownFinding,
} from "@autopilot/core/screens";
import type { FeatureDetail } from "../../api/types";
import { Card } from "../../components/Card";
import { StatusMark } from "../../components/StatusPill";
import { plural } from "../../lib/format";
import { shortName } from "../development/labels";
import { SEVERITY_TONE } from "../run/ReviewCard";
import { worstFirst } from "./CodeReview";
import { PostForm } from "./parts";
import "./request-changes.css";

/** One open pull request's findings a review left open, as Request changes lists them. */
export interface OpenFindings {
  repo: string;
  pull: number;
  /** "web #14" */
  name: string;
  /** The review read an older commit than the pull request's latest: some may be fixed already. */
  movedOn: boolean;
  /** The worst first, as the Code review card orders them. */
  findings: ShownFinding[];
  /** Each finding's size in the text sent, by id. Null from an older API: nothing is said of fitting. */
  sizes: Record<string, number> | null;
  /** The run whose review the findings are from, sent with the ticks. Null from an older API, which does not ask for it. */
  review: string | null;
}

/**
 * The findings a review left open on the ticket's open pull requests, in the page's order of
 * repositories. None for a pull request with no review, or one whose review did not run.
 */
export function openFindingsOn(detail: Pick<FeatureDetail, "repos">): OpenFindings[] {
  return detail.repos.flatMap((row): OpenFindings[] => {
    const review = row.evidence?.findings ?? null;
    if (row.pull === null || row.pull.state !== "open" || review === null || review.didNotRun !== null) return [];
    const open = worstFirst(review.findings.filter(isOpenFinding));
    if (open.length === 0) return [];
    return [
      {
        repo: row.pull.repo,
        pull: row.pull.number,
        name: `${shortName(row.pull.repo)} #${row.pull.number}`,
        movedOn: row.pull.headSha !== review.sha,
        findings: open,
        sizes: review.sizes ?? null,
        review: review.review ?? null,
      },
    ];
  });
}

const tickKey = (group: Pick<OpenFindings, "repo" | "pull">, id: string) => `${group.repo.toLowerCase()}#${group.pull}:${id}`;

/** What the person changed of the ticks: a finding not here has its first tick (tickedAtFirst). */
export type Ticks = Readonly<Record<string, boolean>>;

const isTicked = (ticks: Ticks, group: OpenFindings, finding: ShownFinding) => ticks[tickKey(group, finding.id)] ?? tickedAtFirst(finding);

/**
 * The findings ticked, by pull request and id, in the list's order, each pull request's with the
 * review they were read from: what the browser sends.
 */
export function tickedFindings(groups: readonly OpenFindings[], ticks: Ticks): RequestedFindings[] {
  return groups.flatMap((group) => {
    const ids = group.findings.filter((finding) => isTicked(ticks, group, finding)).map((finding) => finding.id);
    return ids.length > 0 ? [{ repo: group.repo, pull: group.pull, ...(group.review === null ? {} : { review: group.review }), ids }] : [];
  });
}

/** How many of the ticked findings do not fit in one request beside words this long, as the server fits them. */
export function notFitting(groups: readonly OpenFindings[], ticks: Ticks, words: number): number {
  if (groups.some((group) => group.sizes === null)) return 0;
  const sized = groups.map((group) => ({
    repo: group.repo,
    pull: group.pull,
    findings: group.findings
      .filter((finding) => isTicked(ticks, group, finding))
      .map((finding) => ({ id: finding.id, severity: finding.severity, size: group.sizes?.[finding.id] ?? 0 })),
  }));
  return fitRequested(words, sized.filter((group) => group.findings.length > 0)).left;
}

/**
 * The line under the box, with findings ticked: what goes, and, when not all of them fit in one
 * request, how many stay behind.
 */
export function sendLine(ticked: number, left: number, note: boolean, reopens: boolean): string {
  const going = ticked - left;
  const what =
    going === 0
      ? "Your note goes to the ticket"
      : note
        ? `${plural(going, "finding")} and your note go to the ticket`
        : `${plural(going, "finding")} ${going === 1 ? "goes" : "go"} to the ticket`;
  const first = reopens ? `Linear has the ticket as Done. Sending reopens it, then ${what[0]!.toLowerCase()}${what.slice(1)}` : what;
  const rest =
    left === 0
      ? ""
      : going === 0
        ? " The ticked findings do not fit beside it: shorten it, or send them after."
        : ` ${left === 1 ? "1 more does" : `${left} more do`} not fit in one request: send ${left === 1 ? "it" : "them"} after this.`;
  return `${first}, and Autopilot carries on in the open pull request.${rest}`;
}

/**
 * The ticket page's Request changes: one card, one button. When the review left findings open on
 * the open pull requests, they are listed above the box with a tick each, critical and high
 * ticked to begin with; with one ticked, the box may stay empty. With none listed or ticked, the
 * card is as it always was.
 */
export function RequestChangesCard({
  detail,
  reopens,
  onSend,
  onCancel,
}: {
  detail: Pick<FeatureDetail, "repos">;
  reopens: boolean;
  onSend: (text: string, key: string, findings: RequestedFindings[]) => Promise<void>;
  onCancel: () => void;
}) {
  const groups = useMemo(() => openFindingsOn(detail), [detail]);
  const [ticks, setTicks] = useState<Ticks>({});
  const ticked = tickedFindings(groups, ticks);
  const count = ticked.reduce((sum, group) => sum + group.ids.length, 0);
  const several = groups.length > 1;
  const plainHint = reopens
    ? "Linear has the ticket as Done. Sending reopens it, then puts the changes on it, and Autopilot carries on in the open pull request."
    : "It goes to the ticket in Linear, and Autopilot carries on in the open pull request.";
  return (
    <Card title="Request changes">
      <PostForm
        label={count > 0 ? "Anything else? (optional)" : "What should change?"}
        button={reopens ? "Reopen and send" : "Send to Autopilot"}
        optional={count > 0}
        subject={JSON.stringify(ticked)}
        hint={(text) => (count === 0 ? plainHint : sendLine(count, notFitting(groups, ticks, text.length), text !== "", reopens))}
        onPost={(text, key) => onSend(text, key, ticked)}
        onCancel={onCancel}
        before={(busy) =>
          groups.length === 0 ? null : (
            <section className="changes-findings" aria-label="From the code review">
              <h4 className="changes-findings__title">From the code review</h4>
              {groups.map((group) => (
                <div key={tickKey(group, "")} className="changes-findings__group">
                  {several && <p className="changes-findings__pull">{group.name}</p>}
                  {group.movedOn && <p className="caption">Reviewed before the latest commit: some may be fixed already.</p>}
                  <ul className="changes-findings__list">
                    {group.findings.map((finding) => (
                      <li key={finding.id}>
                        <label className="changes-finding">
                          <input
                            type="checkbox"
                            checked={isTicked(ticks, group, finding)}
                            disabled={busy}
                            onChange={(event) => {
                              const on = event.target.checked;
                              setTicks((now) => ({ ...now, [tickKey(group, finding.id)]: on }));
                            }}
                          />
                          <span className="changes-finding__body">
                            <StatusMark tone={SEVERITY_TONE[finding.severity]} label={SEVERITY_NAMES[finding.severity]} variant="pill" />
                            <span className="changes-finding__title">{finding.title}</span>
                            {finding.place !== "" && <code className="changes-finding__place">{finding.place}</code>}
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          )
        }
      />
    </Card>
  );
}
