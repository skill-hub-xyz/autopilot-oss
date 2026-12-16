import { HttpError, requestJson, type FetchLike } from "@autopilot/connectors/http";
import type { RunnerContext } from "../runner";

const API = "https://api.github.com";
/** The most pages of comments a search reads: 100 each, so 1,000 comments since it began. */
const MAX_COMMENT_PAGES = 10;
const HEADERS = {
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "autopilot-worker",
};

/** One check on a commit, as the run reads it. */
export interface CheckRun {
  id: number;
  name: string;
  /** "queued", "in_progress", "completed", and a few more that mean "not yet". */
  status: string;
  /** Set once it completed: "success", "failure", "timed_out", "cancelled" and so on. */
  conclusion: string | null;
  /** The app that runs it: "github-actions" for a workflow's job. */
  app: string | null;
  /** The check's own short account of itself, when it gives one. */
  summary: string;
}

/** A commit status, the older way a service reports on a commit. */
export interface CommitStatus {
  context: string;
  state: "error" | "failure" | "pending" | "success";
  description: string;
}

/**
 * What a run asks GitHub after its pull request is open, with the run's own repository token:
 * how the checks on its commit stand, what a failed job printed, and where to leave Codex's
 * review. Everything GitHub answers here is data; nothing in it is followed.
 */
export class RunGitHub {
  constructor(
    private readonly token: string,
    private readonly owner: string,
    private readonly name: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private get base(): string {
    return `${API}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.name)}`;
  }

  private headers(): Record<string, string> {
    return { ...HEADERS, authorization: `Bearer ${this.token}` };
  }

  /** A GET, given up after `timeoutMs` (10 seconds when unset). */
  private get<T>(url: string, timeoutMs?: number): Promise<T> {
    return requestJson<T>(
      "GitHub",
      url,
      { method: "GET", headers: this.headers() },
      { fetchImpl: this.fetchImpl, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
    );
  }

  /** The newest run of each check on a commit, up to 100 of them. */
  async checkRuns(sha: string, timeoutMs?: number): Promise<CheckRun[]> {
    const page = await this.get<{ check_runs?: unknown }>(
      `${this.base}/commits/${encodeURIComponent(sha)}/check-runs?filter=latest&per_page=100`,
      timeoutMs,
    );
    const runs = Array.isArray(page?.check_runs) ? (page.check_runs as Record<string, unknown>[]) : [];
    return runs.flatMap((run) => {
      if (typeof run?.id !== "number" || typeof run.name !== "string" || typeof run.status !== "string") {
        return [];
      }
      const app = run.app as { slug?: unknown } | null | undefined;
      const output = run.output as { title?: unknown; summary?: unknown } | null | undefined;
      const summary = [output?.title, output?.summary].filter((part) => typeof part === "string").join("\n");
      return [
        {
          id: run.id,
          name: run.name,
          status: run.status,
          conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
          app: typeof app?.slug === "string" ? app.slug : null,
          summary,
        },
      ];
    });
  }

  /**
   * The newest pull requests of the repository, open or closed, newest first: each one's number
   * and the commit it ends at. Up to `count` (at most 100).
   */
  async recentPulls(count: number, timeoutMs?: number): Promise<{ number: number; head: string }[]> {
    const list = await this.get<unknown>(
      `${this.base}/pulls?state=all&sort=created&direction=desc&per_page=${Math.max(1, Math.min(100, Math.floor(count)))}`,
      timeoutMs,
    );
    return (Array.isArray(list) ? (list as Record<string, unknown>[]) : []).flatMap((pull) => {
      const sha = (pull?.head as { sha?: unknown } | null | undefined)?.sha;
      return typeof pull?.number === "number" && typeof sha === "string" && /^[0-9a-f]{40,64}$/.test(sha)
        ? [{ number: pull.number, head: sha }]
        : [];
    });
  }

  /** The commit statuses on a commit, the newest of each context. */
  async statuses(sha: string, timeoutMs?: number): Promise<CommitStatus[]> {
    const combined = await this.get<{ statuses?: unknown }>(
      `${this.base}/commits/${encodeURIComponent(sha)}/status?per_page=100`,
      timeoutMs,
    );
    const list = Array.isArray(combined?.statuses) ? (combined.statuses as Record<string, unknown>[]) : [];
    const states = ["error", "failure", "pending", "success"] as const;
    return list.flatMap((status) =>
      typeof status?.context === "string" && states.includes(status.state as CommitStatus["state"])
        ? [
            {
              context: status.context,
              state: status.state as CommitStatus["state"],
              description: typeof status.description === "string" ? status.description : "",
            },
          ]
        : [],
    );
  }

  /**
   * What a workflow's job printed, or null when GitHub has no log for it (yet). For a job of
   * GitHub Actions, the check's id is the job's id.
   *
   * GitHub answers with a redirect to a signed address elsewhere. That address is fetched
   * without the token: the token is for GitHub alone.
   */
  async jobLog(jobId: number, maxBytes = 2_000_000): Promise<string | null> {
    const doFetch = this.fetchImpl ?? (fetch as FetchLike);
    const first = await doFetch(`${this.base}/actions/jobs/${jobId}/logs`, {
      method: "GET",
      headers: this.headers(),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    let response = first;
    if (first.status >= 300 && first.status < 400) {
      const location = first.headers.get("location");
      await first.body?.cancel().catch(() => undefined);
      if (!location || !location.startsWith("https://")) return null;
      response = await doFetch(location, { method: "GET", signal: AbortSignal.timeout(30_000) });
    }
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new HttpError("GitHub", response.status, text.replace(/\s+/g, " ").slice(0, 300));
    }
    const text = await response.text();
    // The end is what matters: that is where a job says why it failed.
    return text.length > maxBytes ? text.slice(text.length - maxBytes) : text;
  }

  /**
   * Whether a pull request has this comment, word for word, from this author (a login). Only
   * the comments updated since `since` (ISO 8601) are asked for, page by page.
   */
  async hasComment(pull: number, author: string, body: string, since: string): Promise<boolean> {
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const query = new URLSearchParams({ since, per_page: "100", page: String(page) });
      const comments = await this.get<unknown>(`${this.base}/issues/${pull}/comments?${query.toString()}`);
      if (!Array.isArray(comments)) return false;
      const found = comments.some((comment: { body?: unknown; user?: { login?: unknown } | null } | null) => {
        return comment?.user?.login === author && typeof comment.body === "string" && comment.body.trim() === body.trim();
      });
      if (found) return true;
      if (comments.length < 100) return false;
    }
    return false;
  }

  /** Leaves a comment on a pull request. */
  async comment(pull: number, body: string): Promise<void> {
    await requestJson<unknown>(
      "GitHub",
      `${this.base}/issues/${pull}/comments`,
      {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ body }),
      },
      { fetchImpl: this.fetchImpl, timeoutMs: 20_000 },
    );
  }
}

/**
 * A fetch whose answer is not waited for once `stop` is aborted: the task was told to stop. The
 * request is aborted, and it fails at once, even if what it is made with does not heed the abort.
 * A late answer then goes nowhere.
 */
export function stoppable(fetchImpl: FetchLike, stop: AbortSignal | undefined): FetchLike {
  if (stop === undefined) return fetchImpl;
  return (input, init = {}) => {
    if (stop.aborted) return Promise.reject(stop.reason);
    return new Promise<Response>((resolve, reject) => {
      const stopped = () => reject(stop.reason);
      stop.addEventListener("abort", stopped, { once: true });
      const done = () => stop.removeEventListener("abort", stopped);
      fetchImpl(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, stop]) : stop }).then(
        (response) => {
          done();
          resolve(response);
        },
        (error: unknown) => {
          done();
          reject(error);
        },
      );
    });
  };
}

/**
 * GitHub with the run's own token, asked of the control function when first needed and kept
 * until five minutes before GitHub expires it: the checks are read every few seconds. Once the
 * task is told to stop, no answer from it is waited for (see stoppable).
 */
export function runGitHub(
  ctx: RunnerContext,
  owner: string,
  name: string,
  first?: { token: string; expiresAt: string },
): () => Promise<RunGitHub> {
  const keep = (access: { token: string; expiresAt: string }) => {
    const expires = Date.parse(access.expiresAt) - 5 * 60_000;
    return {
      github: new RunGitHub(access.token, owner, name, stoppable(ctx.fetchGitHub ?? (fetch as FetchLike), ctx.stopSignal)),
      until: Number.isFinite(expires) ? expires : ctx.now() + 10 * 60_000,
    };
  };
  let kept = first ? keep(first) : null;
  return async () => {
    if (kept && kept.until > ctx.now()) return kept.github;
    const access = await ctx.control.token();
    ctx.log.addSecret(access.token);
    kept = keep(access);
    return kept.github;
  };
}
