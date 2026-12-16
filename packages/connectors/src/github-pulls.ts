import { HttpError, requestJson, type FetchLike } from "./http";

/**
 * What the web app's Development, Feature detail and Home read of GitHub's pull requests,
 * checks and commits, and the merge a person asks for there.
 *
 * Every call carries a token made for its repository and for its kind of call alone: pull
 * requests are read with one that reads pull requests, checks and commit statuses with one
 * that reads those, commits with one that reads contents. A merge brings a token of its own,
 * made for that merge. None of them can touch Actions or settings.
 */

const API = "https://api.github.com";
const HEADERS = { accept: "application/vnd.github+json", "user-agent": "autopilot-control" };

/** The kinds of token the reads take: as the control function's kept tokens name them. */
export type TokenKind = "pulls" | "checks" | "read";

/** Gives a token for one kind of call to the repository a reader is for. */
export type RepoTokens = (kind: TokenKind) => Promise<string>;

/** GitHub's word for a set of checks, cut to four. */
export type ChecksWord = "passed" | "failed" | "running" | "none";

export interface PullAuthor {
  /** Without "[bot]". */
  login: string;
  bot: boolean;
}

export interface PullReview {
  author: PullAuthor | null;
  state: "approved" | "changes" | "commented" | "dismissed" | "pending";
}

export interface PullComment {
  author: PullAuthor | null;
  body: string;
  /** ISO 8601 */
  at: string;
  url: string | null;
}

/** A pull request as a list gives it: without its checks, which take a token of their own. */
export interface ListedPull {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  author: PullAuthor | null;
  branch: string;
  /** The branch it merges into. Left out when GitHub did not say. */
  base?: string;
  headSha: string;
  /** ISO 8601 */
  createdAt: string;
  updatedAt: string;
  /** What its author wrote at its top. Autopilot's own say what was done and what was not. */
  body: string;
  /** The newest review of each reviewer. */
  reviews: PullReview[];
  /** How many reviews were asked for and not given yet. */
  reviewsAsked: number;
  /** The newest comments, oldest first. */
  comments: PullComment[];
}

/** One pull request in full, still without its checks. */
export interface PullInfo extends ListedPull {
  state: "open" | "merged" | "closed";
  /** ISO 8601 */
  mergedAt: string | null;
  closedAt: string | null;
  mergedBy: string | null;
  /** Null while GitHub has not worked it out. */
  mergeable: boolean | null;
  files: number | null;
  additions: number | null;
  deletions: number | null;
}

export interface CheckEntry {
  /**
   * What tells this check apart from every other, its name aside: GitHub's own id of the check
   * run ("run:<id>") or of the commit status ("status:<id>"). Two workflows may each have a job
   * of the same name, and a check run again is a new one. Left out when GitHub gave no id.
   */
  id?: string;
  name: string;
  state: ChecksWord;
  url: string | null;
}

/** Every check run and commit status on one commit. */
export interface CheckSet {
  /** "failed" when any failed, else "running" when any has not finished, else "passed" when any ran, else "none". */
  word: ChecksWord;
  list: CheckEntry[];
  /** False when GitHub has more than it gave: then the word cannot be relied on for a merge. */
  complete: boolean;
}

/**
 * GitHub Actions' check suites on one commit: one for each of its workflow runs. A suite is
 * completed only once every job of its run is, including jobs not queued yet: a check run that
 * passed before the next job of its workflow was queued does not complete it.
 */
export interface SuiteSet {
  /** How many have not finished. */
  running: number;
  /** How many finished without passing. */
  failed: number;
  /** False when GitHub has more suites on the commit than it gave. */
  complete: boolean;
}

/** An open pull request with its checks. */
export interface OpenPull extends ListedPull {
  checks: ChecksWord;
}

/** One pull request in full, with its checks. */
export interface PullDetail extends PullInfo {
  checks: ChecksWord;
  checkList: CheckEntry[];
  checksComplete: boolean;
}

export interface CommitEntry {
  sha: string;
  /** The first line of the message. */
  title: string;
  /** The GitHub login when GitHub knows the account, else the name the commit carries. */
  author: string | null;
  /** ISO 8601 */
  at: string;
  url: string;
}

export type MergeOutcome =
  | { merged: true; sha: string }
  | {
      merged: false;
      /**
       * "moved": the branch has a newer head than the one named. "not_mergeable": it conflicts,
       * or a rule of the repository stops it. "refused": GitHub said no for another reason.
       */
      why: "moved" | "not_mergeable" | "not_found" | "refused";
      /** GitHub's own words, cut short. */
      message: string;
    };

/** What reads a repository's pull requests, checks and commits. GitHubPulls is one; tests pass fakes. */
export interface PullsReader {
  /** The open pull requests, the most recently changed first. `more`: not all were read. */
  openPulls(): Promise<{ pulls: ListedPull[]; more: boolean }>;
  /** Null when the repository has no pull request with that number. */
  pull(number: number): Promise<PullInfo | null>;
  /** Every check run and commit status on a commit. */
  checks(sha: string): Promise<CheckSet>;
  /** GitHub Actions' check suites on a commit: whether its workflow runs have all finished. */
  suites(sha: string): Promise<SuiteSet>;
  /** The newest commits of the default branch. */
  commits(howMany: number): Promise<CommitEntry[]>;
  /** A commit by its sha or the start of it. Null when there is none. */
  commit(sha: string): Promise<CommitEntry | null>;
}

export interface PullsMerger {
  /** Merges with a merge commit, as the team does, if the head is still `sha`. */
  merge(number: number, sha: string): Promise<MergeOutcome>;
}

/** How many open pull requests are read, the most recently changed first. */
export const OPEN_PULLS = 50;

/** GitHub's largest page. */
const PAGE = 100;

const PULL_FIELDS = `
  number title url isDraft createdAt updatedAt headRefName headRefOid baseRefName body
  author { __typename login }
  reviewRequests(first: 1) { totalCount }
  latestReviews(first: 20) { nodes { state author { __typename login } } }
  comments(last: 20) { nodes { author { __typename login } body createdAt url } }`;

const OPEN_QUERY = `query AutopilotOpenPulls($owner: String!, $name: String!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: $first, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      nodes { ${PULL_FIELDS} }
    }
  }
}`;

const PULL_QUERY = `query AutopilotPull($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${PULL_FIELDS}
      state mergedAt closedAt mergeable changedFiles additions deletions
      mergedBy { login }
    }
  }
}`;

type Raw = Record<string, unknown>;

const isRaw = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const nodes = (value: unknown): Raw[] =>
  isRaw(value) && Array.isArray(value.nodes) ? value.nodes.filter(isRaw) : [];
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter(isRaw) : []);
const https = (value: unknown): string | null => {
  const url = textOrNull(value);
  return url !== null && url.startsWith("https://") ? url : null;
};
const part = (words: string) => encodeURIComponent(words);
const SHA = /^[0-9a-f]{40}$/i;

function authorOf(value: unknown): PullAuthor | null {
  if (!isRaw(value) || typeof value.login !== "string" || value.login === "") return null;
  const bot = value.__typename === "Bot" || value.login.endsWith("[bot]");
  return { login: value.login.replace(/\[bot\]$/, ""), bot };
}

const REVIEW_STATES: Record<string, PullReview["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
  PENDING: "pending",
};

/** The fields a listed pull request and a full one share. Null when it is not a pull request. */
function listedPullOf(raw: Raw): ListedPull | null {
  if (typeof raw.number !== "number" || typeof raw.url !== "string") return null;
  return {
    number: raw.number,
    title: text(raw.title),
    url: raw.url,
    draft: raw.isDraft === true,
    author: authorOf(raw.author),
    branch: text(raw.headRefName),
    ...(text(raw.baseRefName) === "" ? {} : { base: text(raw.baseRefName) }),
    headSha: text(raw.headRefOid),
    createdAt: text(raw.createdAt),
    updatedAt: text(raw.updatedAt),
    body: text(raw.body),
    reviews: nodes(raw.latestReviews).flatMap((review) => {
      const state = REVIEW_STATES[text(review.state)];
      return state ? [{ author: authorOf(review.author), state }] : [];
    }),
    reviewsAsked: isRaw(raw.reviewRequests) ? (count(raw.reviewRequests.totalCount) ?? 0) : 0,
    comments: nodes(raw.comments).map((comment) => ({
      author: authorOf(comment.author),
      body: text(comment.body),
      at: text(comment.createdAt),
      url: https(comment.url),
    })),
  };
}

function pullInfoOf(raw: Raw): PullInfo | null {
  const listed = listedPullOf(raw);
  if (!listed) return null;
  return {
    ...listed,
    state: raw.state === "MERGED" ? "merged" : raw.state === "OPEN" ? "open" : "closed",
    mergedAt: textOrNull(raw.mergedAt),
    closedAt: textOrNull(raw.closedAt),
    mergedBy: isRaw(raw.mergedBy) ? textOrNull(raw.mergedBy.login) : null,
    mergeable: raw.mergeable === "MERGEABLE" ? true : raw.mergeable === "CONFLICTING" ? false : null,
    files: count(raw.changedFiles),
    additions: count(raw.additions),
    deletions: count(raw.deletions),
  };
}

/** Conclusions that count as passed: GitHub draws them green or grey, never red. */
const PASSED = ["success", "neutral", "skipped"];

/** GitHub Actions' app, as a check suite names it. */
const ACTIONS = "github-actions";

function checkRunOf(raw: Raw): CheckEntry | null {
  const name = text(raw.name);
  if (!name) return null;
  const state: ChecksWord =
    raw.status !== "completed" ? "running" : PASSED.includes(text(raw.conclusion)) ? "passed" : "failed";
  return { ...idOf("run", raw.id), name, state, url: https(raw.html_url) ?? https(raw.details_url) };
}

function statusOf(raw: Raw): CheckEntry | null {
  const name = text(raw.context);
  if (!name) return null;
  const state: ChecksWord =
    raw.state === "success" ? "passed" : raw.state === "pending" ? "running" : "failed";
  return { ...idOf("status", raw.id), name, state, url: https(raw.target_url) };
}

/** A check's id as CheckEntry keeps it, from GitHub's number for it; nothing when it gave none. */
function idOf(source: "run" | "status", id: unknown): { id?: string } {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? { id: `${source}:${id}` } : {};
}

/** One word for a set of checks: the worst of them. */
export function wordOf(entries: readonly CheckEntry[]): ChecksWord {
  if (entries.some((entry) => entry.state === "failed")) return "failed";
  if (entries.some((entry) => entry.state === "running")) return "running";
  return entries.length > 0 ? "passed" : "none";
}

interface RestCommit {
  sha?: unknown;
  html_url?: unknown;
  commit?: { message?: unknown; author?: { name?: unknown; date?: unknown } | null; committer?: { date?: unknown } | null } | null;
  author?: { login?: unknown } | null;
}

function commitOf(raw: RestCommit): CommitEntry | null {
  if (typeof raw.sha !== "string" || typeof raw.html_url !== "string") return null;
  return {
    sha: raw.sha,
    title: text(raw.commit?.message).split("\n", 1)[0]!.trim(),
    author: textOrNull(raw.author?.login) ?? textOrNull(raw.commit?.author?.name),
    at: text(raw.commit?.committer?.date) || text(raw.commit?.author?.date),
    url: raw.html_url,
  };
}

/** GitHub's own words from an answer's body, as far as the cut-short body holds them. */
function messageOf(error: HttpError): string {
  const said = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(error.bodySnippet)?.[1];
  return (said ?? `GitHub answered ${error.status}`).replace(/\\"/g, '"').slice(0, 200);
}

/** One repository, read with the tokens it is given: each kind of call with its own. */
export class GitHubPulls implements PullsReader {
  constructor(
    private readonly tokens: RepoTokens,
    private readonly owner: string,
    private readonly name: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private get base(): string {
    return `${API}/repos/${part(this.owner)}/${part(this.name)}`;
  }

  private async headers(kind: TokenKind): Promise<Record<string, string>> {
    return { ...HEADERS, authorization: `Bearer ${await this.tokens(kind)}` };
  }

  private async rest<T>(kind: TokenKind, path: string): Promise<T> {
    return requestJson<T>("GitHub", `${this.base}${path}`, { method: "GET", headers: await this.headers(kind) }, { fetchImpl: this.fetchImpl });
  }

  /**
   * One GraphQL question about pull requests. One that is not there comes back as null with an
   * error of type NOT_FOUND: that is an answer, not a failure.
   */
  private async graphql(query: string, variables: Record<string, unknown>): Promise<Raw> {
    const answer = await requestJson<{ data?: unknown; errors?: { type?: unknown; message?: unknown }[] }>(
      "GitHub",
      `${API}/graphql`,
      {
        method: "POST",
        headers: { ...(await this.headers("pulls")), "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      },
      { fetchImpl: this.fetchImpl, timeoutMs: 15_000 },
    );
    const errors = Array.isArray(answer?.errors) ? answer.errors : [];
    if (errors.some((error) => error?.type !== "NOT_FOUND")) {
      const words = errors.map((error) => text(error?.message) || "unknown error").join("; ");
      throw new Error(`GitHub: ${words.slice(0, 300)}`);
    }
    const repository = isRaw(answer?.data) ? answer.data.repository : null;
    if (!isRaw(repository)) throw new Error("GitHub: no such repository");
    return repository;
  }

  async openPulls(): Promise<{ pulls: ListedPull[]; more: boolean }> {
    const repository = await this.graphql(OPEN_QUERY, { owner: this.owner, name: this.name, first: OPEN_PULLS });
    const found = isRaw(repository.pullRequests) ? repository.pullRequests : {};
    const pulls = nodes(found).flatMap((raw) => listedPullOf(raw) ?? []);
    return { pulls, more: (count(found.totalCount) ?? 0) > pulls.length };
  }

  async pull(number: number): Promise<PullInfo | null> {
    const repository = await this.graphql(PULL_QUERY, { owner: this.owner, name: this.name, number });
    return isRaw(repository.pullRequest) ? pullInfoOf(repository.pullRequest) : null;
  }

  async checks(sha: string): Promise<CheckSet> {
    if (!SHA.test(sha)) return { word: "none", list: [], complete: false };
    const [runs, statuses] = await Promise.all([
      this.rest<{ total_count?: unknown; check_runs?: unknown }>("checks", `/commits/${sha}/check-runs?per_page=${PAGE}`),
      // The newest status of each context. Its overall state says "pending" when there are none.
      this.rest<{ total_count?: unknown; statuses?: unknown }>("checks", `/commits/${sha}/status?per_page=${PAGE}`),
    ]);
    const runList = list(runs?.check_runs);
    const statusList = list(statuses?.statuses);
    const entries = [
      ...runList.flatMap((raw) => checkRunOf(raw) ?? []),
      ...statusList.flatMap((raw) => statusOf(raw) ?? []),
    ];
    const complete =
      (count(runs?.total_count) ?? runList.length) <= runList.length &&
      (count(statuses?.total_count) ?? statusList.length) <= statusList.length;
    return { word: wordOf(entries), list: entries, complete };
  }

  async suites(sha: string): Promise<SuiteSet> {
    if (!SHA.test(sha)) return { running: 0, failed: 0, complete: false };
    const found = await this.rest<{ total_count?: unknown; check_suites?: unknown }>(
      "checks",
      `/commits/${sha}/check-suites?per_page=${PAGE}`,
    );
    const all = list(found?.check_suites);
    // Other apps' suites are left out: GitHub makes one for each app that may write checks,
    // and one that never runs anything stays queued.
    const actions = all.filter((suite) => isRaw(suite.app) && suite.app.slug === ACTIONS);
    return {
      running: actions.filter((suite) => suite.status !== "completed").length,
      failed: actions.filter((suite) => suite.status === "completed" && !PASSED.includes(text(suite.conclusion))).length,
      complete: (count(found?.total_count) ?? all.length) <= all.length,
    };
  }

  async commits(howMany: number): Promise<CommitEntry[]> {
    const per = Math.min(Math.max(1, Math.trunc(howMany)), PAGE);
    const found = await this.rest<RestCommit[]>("read", `/commits?per_page=${per}`);
    return (Array.isArray(found) ? found : []).flatMap((raw) => commitOf(raw) ?? []);
  }

  async commit(sha: string): Promise<CommitEntry | null> {
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) return null;
    try {
      return commitOf(await this.rest<RestCommit>("read", `/commits/${sha}`));
    } catch (error) {
      // 404: no such commit. 422: the start of a sha that names none, or more than one.
      if (error instanceof HttpError && (error.status === 404 || error.status === 422)) return null;
      throw error;
    }
  }
}

/** One merge, with a token made for it: contents and pull requests, write. */
export class GitHubMerge implements PullsMerger {
  constructor(
    private readonly token: string,
    private readonly owner: string,
    private readonly name: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  async merge(number: number, sha: string): Promise<MergeOutcome> {
    try {
      const done = await requestJson<{ merged?: unknown; sha?: unknown; message?: unknown }>(
        "GitHub",
        `${API}/repos/${part(this.owner)}/${part(this.name)}/pulls/${number}/merge`,
        {
          method: "PUT",
          headers: { ...HEADERS, authorization: `Bearer ${this.token}`, "content-type": "application/json" },
          // GitHub refuses with 409 when the head is no longer this commit.
          body: JSON.stringify({ sha, merge_method: "merge" }),
        },
        { fetchImpl: this.fetchImpl, timeoutMs: 20_000 },
      );
      if (done?.merged === true && typeof done.sha === "string") return { merged: true, sha: done.sha };
      return { merged: false, why: "refused", message: text(done?.message) || "GitHub did not merge it" };
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      const message = messageOf(error);
      if (error.status === 409) return { merged: false, why: "moved", message };
      if (error.status === 405) return { merged: false, why: "not_mergeable", message };
      if (error.status === 404) return { merged: false, why: "not_found", message };
      return { merged: false, why: "refused", message };
    }
  }
}
