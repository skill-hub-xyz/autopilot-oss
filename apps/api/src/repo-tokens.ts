import type { Deps } from "./ports";

/** A repository token is reused until five minutes before GitHub expires it. */
const TOKEN_MARGIN_MS = 5 * 60_000;

/**
 * A read-only token for one repository, kept for the web app until shortly before it
 * expires: Home asks GitHub every minute, and a new token each time would double the calls.
 * "pulls" reads pull requests, "read" reads files and commits, "actions" reads workflow runs and
 * their logs, "checks" reads check runs and commit statuses.
 *
 * "review" reads a pull request together with its code: what a pull request's diff needs. A
 * diff is the repository's code, so GitHub refuses it to "pulls" in a private repository
 * (403, "Resource not accessible by integration"), though "pulls" reads the pull request itself.
 *
 * "gates" reads a pull request with its checks: what GitHub's merge rules need of it, in one question.
 */
export async function keptRepoToken(
  deps: Deps,
  owner: string,
  name: string,
  access: "pulls" | "read" | "actions" | "checks" | "review" | "meta" | "gates",
): Promise<string> {
  const key = `${access} ${owner}/${name}`.toLowerCase();
  const kept = deps.webMemory.tokens.get(key);
  if (kept && kept.until > deps.now()) return kept.token;
  const app = await deps.githubApp();
  const installation = await app.repoInstallationId(owner, name);
  if (installation === null) throw new Error(`The GitHub App is not installed on ${name}`);
  const token = await app.createRepoToken(installation, name, access);
  const until = Date.parse(token.expiresAt) - TOKEN_MARGIN_MS;
  if (Number.isFinite(until)) deps.webMemory.tokens.set(key, { token: token.token, until });
  return token.token;
}
