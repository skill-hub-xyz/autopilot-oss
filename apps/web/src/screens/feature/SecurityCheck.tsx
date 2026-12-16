import { isPullSecurityCheck } from "@autopilot/core/screens";
import type { FeatureDetail, PullExplanation, PullSecurityCheck } from "../../api/types";
import { Card } from "../../components/Card";
import { shortName } from "../development/labels";
import { SeverityMark } from "../security/parts";
import "./security-check.css";

/**
 * Security check: what each of the ticket's pull requests brings in, as the scan Autopilot made
 * of its own change before it opened it found it, placed after The fix, explained, to read
 * before the merge. It reads what that card reads (the explanations, which carry each pull
 * request's check, served with the page's own read): it asks for nothing of its own. A pull request with no
 * check has no part here, and with none at all there is no card.
 *
 * Only here: what a change that is not merged brings in is not the repository's standing, so
 * Security's lists do not show it. A leaked secret is only that, with its file.
 */
export function SecurityCheck({ detail }: { detail: FeatureDetail }) {
  if (!detail.repos.some((row) => row.pull)) return null;
  return <SecurityCheckCard pulls={detail.explanations?.pulls ?? []} />;
}

interface Checked {
  entry: PullExplanation;
  check: PullSecurityCheck;
}

function SecurityCheckCard({ pulls }: { pulls: readonly PullExplanation[] }) {
  const checked = pulls.flatMap((entry): Checked[] =>
    isPullSecurityCheck(entry.security) ? [{ entry, check: entry.security }] : [],
  );
  if (checked.length === 0) return null;
  const several = checked.length > 1;
  return (
    <Card title="Security check">
      <div className="sec-check">
        {checked.map(({ entry, check }) => (
          <PullCheck key={`${entry.pull.repo}#${entry.pull.number}`} entry={entry} check={check} named={several} />
        ))}
      </div>
    </Card>
  );
}

const findingsWord = (count: number) => `${count} new finding${count === 1 ? "" : "s"} in this change`;

function PullCheck({ entry, check, named }: { entry: PullExplanation; check: PullSecurityCheck; named: boolean }) {
  const name = `${shortName(entry.pull.repo)} #${entry.pull.number}`;
  return (
    <section className="sec-check__pull" aria-label={named ? `Security check of ${name}` : undefined}>
      {named && <h3 className="sec-check__repo">{name}</h3>}
      {!check.ran ? (
        <p className="sec-check__line">{`The check could not run: ${check.note ?? "it could not be made."}`}</p>
      ) : check.count === 0 ? (
        <p className="sec-check__line sec-check__line--quiet">Nothing new in this change</p>
      ) : (
        <>
          <p className="sec-check__line">{findingsWord(check.count)}</p>
          <ul className="sec-check__rows">
            {check.findings.map((row, index) => (
              <li key={index} className="sec-check__row">
                <SeverityMark severity={row.severity} />
                <span className="sec-check__title">{row.title}</span>
                {row.place !== null && <code className="sec-check__place">{row.place}</code>}
              </li>
            ))}
          </ul>
          {check.more && <p className="caption">{`And ${check.count - check.findings.length} more.`}</p>}
        </>
      )}
      {!check.atHead && <p className="caption">{`From before the latest commit: it looked at ${check.commit.slice(0, 7)}.`}</p>}
    </section>
  );
}
