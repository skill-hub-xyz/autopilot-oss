import { repositories, type RepoKey } from "@autopilot/core";
import type { MergedPull } from "@autopilot/connectors/github";
import { safeReason } from "./errors";
import type { Deps } from "./ports";
import { keptRepoToken } from "./repo-tokens";
import { sinceChange } from "./stamp";

/**
 * What Home shows of GitHub before Autopilot has done anything: how many pull requests are
 * open, and what was merged in the last 30 days, across the repositories in Settings. It is read
 * live and reused for a minute. When GitHub cannot be asked, the last answer is shown again
 * with its age, and GitHub is asked again a minute later.
 */

/** How long GitHub's answer is reused. Home's data is never much older than this. */
export const GITHUB_TTL_MS = 60_000;
/** After GitHub failed, it is not asked again for this long: a refusal is not made worse. */
export const GITHUB_RETRY_MS = 60_000;
/** How far back merges are listed. */
export const MERGED_DAYS = 30;
const DAY_MS = 86_400_000;

export interface MergedIn {
  repo: RepoKey;
  owner: string;
  name: string;
  pull: MergedPull;
}

export interface GitHubMirror {
  /** When GitHub answered, in ms. */
  at: number;
  openPulls: number;
  /** More are open than were counted: `openPulls` is a lower bound. */
  pullsMore: boolean;
  /**
   * Of the open ones: how many are drafts, and when the oldest was opened (ISO 8601). Null: a
   * repository's reader did not say.
   */
  openDetail: { drafts: number; oldestAt: string | null } | null;
  /** Newest first. */
  merged: MergedIn[];
  /** More were merged than were read. */
  mergedMore: boolean;
}

export async function readGitHub(deps: Deps): Promise<GitHubMirror | null> {
  const kept = deps.webMemory.github;
  // Not from before something changed: a pull request a run opened, or one a person merged (stamp.ts).
  if (kept && sinceChange(deps, kept.at) && deps.now() - kept.at < GITHUB_TTL_MS) return kept;
  if (deps.now() < (deps.webMemory.githubRetry ?? 0)) return kept ?? null;
  try {
    const since = deps.now() - MERGED_DAYS * DAY_MS;
    const repos = await Promise.all(
      repositories().map(async (target) => {
        const token = await keptRepoToken(deps, target.owner, target.name, "pulls");
        const repo = deps.repo(token, target.owner, target.name);
        const [open, merged] = await Promise.all([repo.openPulls(), repo.mergedPulls(since)]);
        return {
          open,
          mergedMore: merged.more,
          merged: merged.pulls.map((pull) => ({
            repo: target.key,
            owner: target.owner,
            name: target.name,
            pull,
          })),
        };
      }),
    );
    const mirror: GitHubMirror = {
      at: deps.now(),
      openPulls: repos.reduce((sum, repo) => sum + repo.open.count, 0),
      pullsMore: repos.some((repo) => repo.open.more),
      openDetail: openDetailOf(repos.map((repo) => repo.open)),
      merged: repos
        .flatMap((repo) => repo.merged)
        .sort((a, b) => Date.parse(b.pull.mergedAt) - Date.parse(a.pull.mergedAt)),
      mergedMore: repos.some((repo) => repo.mergedMore),
    };
    deps.webMemory.github = mirror;
    deps.webMemory.githubRetry = undefined;
    return mirror;
  } catch (error) {
    deps.webMemory.githubRetry = deps.now() + GITHUB_RETRY_MS;
    deps.recent.note("GET /api/home", `GitHub could not be read: ${safeReason(error)}`);
    return kept ?? null;
  }
}

/** The ticket a pull request names in its branch or title, such as ENG-123. */
export function ticketOf(pull: Pick<MergedPull, "branch" | "title">, teamKey: string): string | null {
  const team = teamKey.replace(/[^A-Za-z0-9]/g, "");
  if (!team) return null;
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9])(${team})-([1-9]\\d{0,6})(?![0-9])`, "i");
  const found = pattern.exec(pull.branch) ?? pattern.exec(pull.title);
  return found ? `${team.toUpperCase()}-${found[2]}` : null;
}

/** The open pull requests' drafts and oldest opening across the repositories. Null when one did not say. */
function openDetailOf(open: readonly { drafts?: number; oldestAt?: string | null }[]): GitHubMirror["openDetail"] {
  if (open.some((one) => one.drafts === undefined || one.oldestAt === undefined)) return null;
  const oldest = open
    .map((one) => one.oldestAt)
    .filter((at): at is string => typeof at === "string")
    .sort()[0];
  return { drafts: open.reduce((sum, one) => sum + (one.drafts ?? 0), 0), oldestAt: oldest ?? null };
}
