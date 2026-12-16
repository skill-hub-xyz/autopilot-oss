import type { SeenRepository } from "@autopilot/core/security";
import { appJwt } from "./github";
import { HttpError, requestJson, requestText, type FetchLike } from "./http";

const API = "https://api.github.com";

const BASE_HEADERS = {
  accept: "application/vnd.github+json",
  "user-agent": "autopilot-control",
};

/** GitHub's largest page. */
const PAGE = 100;
/** How many installations are read, at most. */
const MAX_INSTALLATIONS = 100;

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/** A repository in a list, as GitHub sends it. Only what is read here. */
interface ListedRepository {
  id?: unknown;
  name?: unknown;
  full_name?: unknown;
  owner?: { login?: unknown } | null;
  private?: unknown;
  archived?: unknown;
  disabled?: unknown;
  default_branch?: unknown;
  language?: unknown;
  pushed_at?: unknown;
}

interface ListedInstallation {
  id?: unknown;
  suspended_at?: unknown;
}

/** One repository as Security keeps it, or null when GitHub's entry is not one that can be scanned. */
function seen(raw: ListedRepository, installationId: number): SeenRepository | null {
  const { id, name, full_name: fullName, default_branch: defaultBranch } = raw;
  const owner = raw.owner?.login;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof name !== "string" || typeof owner !== "string") return null;
  if (typeof fullName !== "string" || !REPO_NAME.test(fullName)) return null;
  // An empty repository has no branch to read, and a disabled one cannot be cloned.
  if (typeof defaultBranch !== "string" || defaultBranch === "" || defaultBranch.length > 200 || raw.disabled === true) return null;
  const pushedAt = typeof raw.pushed_at === "string" && !Number.isNaN(Date.parse(raw.pushed_at)) ? raw.pushed_at : null;
  return {
    id,
    owner,
    name,
    fullName,
    defaultBranch,
    private: raw.private === true,
    archived: raw.archived === true,
    installationId,
    language: typeof raw.language === "string" && raw.language !== "" ? raw.language.slice(0, 80) : null,
    pushedAt: pushedAt === null ? null : new Date(pushedAt).toISOString(),
  };
}

/**
 * Where the GitHub App is installed, and every repository it can see there. This is the list
 * Security covers: whatever the App is given, in any organization, with nothing named here.
 *
 * The App reads the list as itself. For each installation it takes a token that may read
 * repositories' names and nothing in them (`metadata: read`), and that token is used for the
 * list alone and then dropped.
 */
export class GitHubInstallations {
  constructor(
    private readonly appId: string,
    private readonly privateKeyPem: string,
    private readonly fetchImpl?: FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  private appHeaders(): Record<string, string> {
    const jwt = appJwt(this.appId, this.privateKeyPem, Math.floor(this.now() / 1000));
    return { ...BASE_HEADERS, authorization: `Bearer ${jwt}` };
  }

  /** The installations that are not suspended, by id. */
  private async installations(): Promise<number[]> {
    const ids: number[] = [];
    for (let page = 1; ids.length < MAX_INSTALLATIONS; page++) {
      const listed = await requestJson<ListedInstallation[]>(
        "GitHub",
        `${API}/app/installations?per_page=${PAGE}&page=${page}`,
        { method: "GET", headers: this.appHeaders() },
        { fetchImpl: this.fetchImpl },
      );
      if (!Array.isArray(listed)) break;
      for (const one of listed) {
        if (typeof one.id === "number" && Number.isSafeInteger(one.id) && one.id > 0 && !one.suspended_at) ids.push(one.id);
      }
      if (listed.length < PAGE) break;
    }
    return ids.slice(0, MAX_INSTALLATIONS);
  }

  /** A token that lists one installation's repositories and reads nothing in them. */
  private async listingToken(installationId: number): Promise<string> {
    const result = await requestJson<{ token: string }>(
      "GitHub",
      `${API}/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: { ...this.appHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ permissions: { metadata: "read" } }),
      },
      { fetchImpl: this.fetchImpl },
    );
    return result.token;
  }

  /**
   * Every repository the App can see, by name, at most `max`. `more` says the App sees more
   * than that. A repository that cannot be scanned (empty, or disabled) is left out.
   */
  async repositories(max = 500): Promise<{ repositories: SeenRepository[]; more: boolean }> {
    const byId = new Map<number, SeenRepository>();
    let more = false;
    for (const installationId of await this.installations()) {
      const token = await this.listingToken(installationId);
      for (let page = 1; ; page++) {
        const listed = await requestJson<{ total_count?: number; repositories?: ListedRepository[] }>(
          "GitHub",
          `${API}/installation/repositories?per_page=${PAGE}&page=${page}`,
          { method: "GET", headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` } },
          { fetchImpl: this.fetchImpl },
        );
        const entries = Array.isArray(listed?.repositories) ? listed.repositories : [];
        for (const raw of entries) {
          const repository = seen(raw, installationId);
          if (repository === null || byId.has(repository.id)) continue;
          if (byId.size >= max) more = true;
          else byId.set(repository.id, repository);
        }
        if (entries.length < PAGE || more) break;
      }
      if (more) break;
    }
    const repositories = [...byId.values()].sort((a, b) => {
      const left = a.fullName.toLowerCase();
      const right = b.fullName.toLowerCase();
      return left < right ? -1 : left > right ? 1 : 0;
    });
    return { repositories, more };
  }
}

/**
 * The commit a branch is at, by its full name. Null when the repository has no such branch, or
 * nothing on it yet. `token` is one that reads the repository's contents.
 */
export async function branchHead(input: {
  token: string;
  owner: string;
  name: string;
  branch: string;
  fetchImpl?: FetchLike;
}): Promise<string | null> {
  const ref = input.branch.split("/").map(encodeURIComponent).join("/");
  try {
    const sha = await requestText(
      "GitHub",
      `${API}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}/commits/heads/${ref}`,
      // Asked for as this, GitHub answers with the commit's name and nothing else.
      { method: "GET", headers: { ...BASE_HEADERS, accept: "application/vnd.github.sha", authorization: `Bearer ${input.token}` } },
      { fetchImpl: input.fetchImpl },
    );
    const text = sha.trim();
    return /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(text) ? text : null;
  } catch (error) {
    // No such branch, an empty repository, or a name that is no branch's.
    if (error instanceof HttpError && [404, 409, 422].includes(error.status)) return null;
    throw error;
  }
}
