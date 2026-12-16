import { HttpError, requestJson, type FetchLike } from "@autopilot/connectors/http";
import type { PortBase } from "../../ports";

/** What a review needs of a pull request beyond how it stands: its own words. */
export interface PullText {
  title: string;
  body: string;
  draft: boolean;
  /** The branch it would merge into. */
  base: string;
  /** Its head commit. Left out when GitHub did not say. */
  headSha?: string;
}

/** A comment on a pull request: who wrote it, and what it says. */
export interface PullComment {
  /** The author's login: "<app slug>[bot]" for a GitHub App. */
  author: string;
  body: string;
}

/**
 * Ask Codex: what this area needs from outside that Deps does not already give. A pull
 * request's title and description, and its comments, which GitHubRepo neither reads nor
 * writes. Each call takes a repository token its caller made. Change the
 * interface and the factory together, here. Tests replace the whole port.
 */
export interface ReviewPort {
  /** Null when the repository has no pull request with that number. */
  pullText(token: string, owner: string, name: string, number: number): Promise<PullText | null>;
  /**
   * A pull request's comments updated since `since` (ISO 8601), with their authors: GitHub is
   * asked for those alone, page by page, up to 1,000.
   */
  recentComments(token: string, owner: string, name: string, number: number, since: string): Promise<PullComment[]>;
  comment(token: string, owner: string, name: string, number: number, body: string): Promise<void>;
}

const API = "https://api.github.com";
const headers = (token: string) => ({
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "autopilot",
  authorization: `Bearer ${token}`,
});
const repoUrl = (owner: string, name: string) =>
  `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
/** The most pages of comments recentComments reads, 100 comments each. */
const MAX_COMMENT_PAGES = 10;

export function reviewPort(_base: PortBase, fetchImpl?: FetchLike): ReviewPort {
  return {
    async pullText(token, owner, name, number) {
      try {
        const pull = await requestJson<{ title?: unknown; body?: unknown; draft?: unknown; base?: { ref?: unknown }; head?: { sha?: unknown } }>(
          "GitHub",
          `${repoUrl(owner, name)}/pulls/${number}`,
          { method: "GET", headers: headers(token) },
          { fetchImpl },
        );
        return {
          title: typeof pull.title === "string" ? pull.title : "",
          body: typeof pull.body === "string" ? pull.body : "",
          draft: pull.draft === true,
          base: typeof pull.base?.ref === "string" ? pull.base.ref : "",
          ...(typeof pull.head?.sha === "string" ? { headSha: pull.head.sha } : {}),
        };
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    },
    async recentComments(token, owner, name, number, since) {
      const found: PullComment[] = [];
      for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
        const query = new URLSearchParams({ since, per_page: "100", page: String(page) });
        const comments = await requestJson<unknown>(
          "GitHub",
          `${repoUrl(owner, name)}/issues/${number}/comments?${query.toString()}`,
          { method: "GET", headers: headers(token) },
          { fetchImpl },
        );
        if (!Array.isArray(comments)) break;
        for (const comment of comments as ({ body?: unknown; user?: { login?: unknown } | null } | null)[]) {
          if (typeof comment?.body === "string" && typeof comment.user?.login === "string") {
            found.push({ author: comment.user.login, body: comment.body });
          }
        }
        if (comments.length < 100) break;
      }
      return found;
    },
    async comment(token, owner, name, number, body) {
      await requestJson<unknown>(
        "GitHub",
        `${repoUrl(owner, name)}/issues/${number}/comments`,
        { method: "POST", headers: { ...headers(token), "content-type": "application/json" }, body: JSON.stringify({ body }) },
        { fetchImpl, timeoutMs: 20_000 },
      );
    },
  };
}
