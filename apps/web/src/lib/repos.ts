/**
 * The repositories as the pages name them: as Settings, Repositories has them, which the frame's
 * data brings to every page (GET /api/shell). On sample data, the sample's made-up workspace,
 * `example-org`, whose repositories are `backend`, `mobile` and `web` (src/sample/repositories.ts).
 */
import type { RepoKey, ShellRepo } from "../api/types";
import { useShell } from "../shell/useShell";

const NONE: readonly ShellRepo[] = [];

/** The repositories Autopilot works on, in Settings' order. None until the frame's data has come. */
export function useRepos(): readonly ShellRepo[] {
  return useShell().data?.repos ?? NONE;
}

/** A repository's own name, without its owner, in a list. Null for one the list does not have. */
export function repoName(repos: readonly ShellRepo[], repo: string | null): string | null {
  return repos.find((known) => known.key === repo)?.name ?? null;
}

/** repoName, over the repositories Autopilot works on now. */
export function useRepoName(): (repo: string | null) => string | null {
  const repos = useRepos();
  return (repo) => repoName(repos, repo);
}

/**
 * The short names a table has a column for: every repository Settings has, then any other the
 * rows name (one taken out of Settings since), so nothing a row holds goes unshown.
 */
export function columnKeys(repos: readonly ShellRepo[], named: readonly RepoKey[]): RepoKey[] {
  const keys = repos.map((repo) => repo.key);
  for (const key of named) if (!keys.includes(key)) keys.push(key);
  return keys;
}
