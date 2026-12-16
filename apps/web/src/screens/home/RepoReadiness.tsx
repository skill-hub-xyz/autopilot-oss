import type { RepoCheck, RepoReadiness as Repo } from "../../api/types";
import { Card } from "../../components/Card";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo, plural } from "../../lib/format";
import type { Tone } from "../../lib/labels";
import { checkLabel } from "../../lib/labels";

/** The oldest time the checks were made, as an ISO string. */
function oldest(repos: readonly Repo[]): string | null {
  let found: string | null = null;
  for (const repo of repos) {
    if (repo.checkedAt && (found === null || Date.parse(repo.checkedAt) < Date.parse(found))) {
      found = repo.checkedAt;
    }
  }
  return found;
}

/** Ready, so many gaps, or not known: a repository too big to read whole leaves checks open. */
function standing(checks: readonly RepoCheck[] | null): { tone: Tone; label: string } {
  if (checks === null) return { tone: "neutral", label: "Could not be read" };
  const gaps = checks.filter((check) => check.ok === false).length;
  if (gaps > 0) return { tone: "attention", label: plural(gaps, "gap") };
  if (checks.some((check) => check.ok === null)) return { tone: "neutral", label: "Not fully known" };
  return { tone: "success", label: "Ready" };
}

/** What was found, gaps first: "No PR checks · merge deploys to production". */
function lineOf(checks: readonly RepoCheck[]): string {
  const gaps = checks.filter((check) => check.ok !== true);
  const shown = gaps.length > 0 ? gaps : checks.filter((check) => check.key === "pr_checks");
  return shown.map((check) => (check.ok === null ? `${checkLabel(check.key)}: not known` : check.detail)).join(" · ");
}

/** The repository's own name, without its owner. */
const nameOf = (repo: Repo) => repo.name.split("/").pop() ?? repo.name;

/**
 * Each repository's readiness for Autopilot, by rules on its files: pull request checks, tests,
 * a deploy, and notes for agents. A gap is named, so it can be fixed.
 */
export function RepoReadiness({ repos, now }: { repos: Repo[]; now: number }) {
  const checkedAt = oldest(repos);
  const ago = checkedAt === null ? "" : formatAgo(checkedAt, now);
  return (
    <Card
      title="Repo readiness"
      end={
        ago !== "" && (
          <p className="caption">
            Checked <time dateTime={checkedAt ?? undefined}>{ago}</time>
          </p>
        )
      }
    >
      <ul className="side-list" role="list">
        {repos.map((repo) => {
          const now = standing(repo.checks);
          const line = repo.checks === null ? "" : lineOf(repo.checks);
          return (
            <li key={repo.repo} className="side-list__item">
              <p className="side-list__head">
                <span className="side-list__name">{nameOf(repo)}</span>
                <StatusMark tone={now.tone} label={now.label} />
              </p>
              {line !== "" && <p className="caption">{line}</p>}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
