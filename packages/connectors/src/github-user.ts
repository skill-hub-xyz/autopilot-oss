import { HttpError, requestJson, type FetchLike } from "./http";

/**
 * GitHub as one person: the permission GitHub gives a GitHub App for a person at sign-in (a user
 * access token, with a refresh token when it expires), and a small client that acts with it.
 *
 * What it does shows on GitHub as the person, with the App's badge, and it may do only what both
 * the App and the person may, on repositories where the App is installed. GitHub ends the access
 * token after eight hours and the refresh token after six months; a refresh gives a new pair, and
 * from then the old refresh token and the old access token no longer work. The person can take
 * the permission back on GitHub at any time: calls are then answered 401.
 *
 * The client can do only the listed things: who am I; open a pull request; review a commit
 * (approve, request changes, comment); ask people or teams for a review; merge a pull request at a
 * commit; update a pull request's branch from its base; and read a pull request's fields as the
 * person sees them. There is no general "call GitHub". It never holds a token of its own: it asks
 * its source for one at each call (UserTokenSource), so the token is never a field a caller could
 * read. An error carries GitHub's status and a short reason in fixed words, never what GitHub
 * wrote back and never the token.
 */

const API = "https://api.github.com";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const HEADERS = { accept: "application/vnd.github+json", "user-agent": "autopilot-control", "x-github-api-version": "2022-11-28" };

/** A person's permission from GitHub: the pair, and when each part ends. */
export interface UserGrant {
  accessToken: string;
  /** When the access token ends, epoch ms. Null: GitHub gave no end (the App does not expire them). */
  accessExpiresAt: number | null;
  /** Null: GitHub gave none. Then the access token is used as it is, until GitHub refuses it. */
  refreshToken: string | null;
  /** When the refresh token ends, epoch ms. Null: GitHub did not say. */
  refreshExpiresAt: number | null;
}

/** Seconds from GitHub, as a time from now. Null for anything that is not a positive whole number of seconds. */
const endOf = (seconds: unknown, now: number): number | null =>
  typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? now + Math.floor(seconds) * 1000 : null;

/** What GitHub's answer to a code or to a refresh token gives, as a grant. Null when it holds no access token. */
export function userGrantOf(answer: unknown, now: number): UserGrant | null {
  if (typeof answer !== "object" || answer === null) return null;
  const said = answer as Record<string, unknown>;
  if (typeof said.access_token !== "string" || said.access_token === "") return null;
  const refresh = typeof said.refresh_token === "string" && said.refresh_token !== "" ? said.refresh_token : null;
  return {
    accessToken: said.access_token,
    accessExpiresAt: endOf(said.expires_in, now),
    refreshToken: refresh,
    refreshExpiresAt: refresh === null ? null : endOf(said.refresh_token_expires_in, now),
  };
}

/**
 * GitHub's status, and a short reason in fixed words. Never a token. `said` is GitHub's own
 * sentence for a review or a request for one that it did not take (422), such as a plan's limit
 * on reviewers: read from its answer's `message` and `errors`, letters, digits and plain
 * punctuation only, anything that could be a token taken out, cut to 200 characters. Nothing else
 * GitHub writes is kept.
 */
export class GitHubUserError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly said: string | null = null,
  ) {
    super(status === 0 ? reason : `GitHub answered ${status}: ${reason}`);
    this.name = "GitHubUserError";
  }
}

/**
 * GitHub's own sentence from a 422's body: its `message`, and each of its `errors`' messages,
 * as plain text. Null when it gave none. The body is GitHub's JSON, cut short by the reader.
 */
export function saidBy(body: string): string | null {
  const words: string[] = [];
  try {
    const parsed = JSON.parse(body) as { message?: unknown; errors?: unknown };
    if (typeof parsed.message === "string") words.push(parsed.message);
    if (Array.isArray(parsed.errors)) {
      for (const one of parsed.errors) {
        if (typeof one === "string") words.push(one);
        else if (typeof one === "object" && one !== null && typeof (one as { message?: unknown }).message === "string") words.push((one as { message: string }).message);
      }
    }
  } catch {
    const message = /"message"\s*:\s*"((?:[^"\\]|\\.){1,300})"/.exec(body)?.[1];
    if (message) words.push(message.replace(/\\"/g, '"'));
  }
  const plain = words
    // Nothing that could be a token: GitHub's own prefixes, and any long unbroken run of letters and digits.
    .map((one) => one.replace(/\b(?:gh[a-z]_|github_pat_)[A-Za-z0-9_]*/g, " ").replace(/[A-Za-z0-9_-]{30,}/g, " "))
    .map((one) => one.replace(/[^A-Za-z0-9 .,:;'()\/_@#-]/g, " ").replace(/\s+/g, " ").trim())
    .filter((one, index, all) => one !== "" && all.indexOf(one) === index);
  // "Validation Failed" says nothing a person can act on: the errors say what, and with none the caller's own words stand.
  const told = plain.filter((one) => !/^validation failed\.?$/i.test(one));
  const text = told.join(": ").slice(0, 200).trim();
  return text === "" ? null : text;
}

/** The fixed words for a status. */
export function userReason(status: number): string {
  if (status === 401) return "it no longer takes this person's permission";
  if (status === 403) return "it does not let this person do this";
  if (status === 404) return "it has no such thing, or this person cannot see it";
  if (status === 405) return "it cannot merge this pull request now";
  if (status === 409) return "the pull request changed since it was read";
  if (status === 422) return "it did not take the request";
  if (status === 429) return "too many requests: try again later";
  if (status >= 500) return "it failed on its side";
  return "it refused the request";
}

/**
 * Any failure of a request, as a GitHubUserError: nothing of what was sent goes in it, and of what
 * was answered only, with `said`, GitHub's sentence for a 422 (saidBy): a review and a request for
 * one, whose refusals a person acts on.
 */
function asUserError(error: unknown, said = false): GitHubUserError {
  if (error instanceof GitHubUserError) return error;
  if (error instanceof HttpError) return new GitHubUserError(error.status, userReason(error.status), said && error.status === 422 ? saidBy(error.bodySnippet) : null);
  if (error instanceof Error && error.name === "TimeoutError") return new GitHubUserError(0, "GitHub did not answer in time");
  return new GitHubUserError(0, "GitHub could not be reached");
}

/**
 * Trades a refresh token for a new pair. "refused": GitHub would not (the refresh token is
 * used, run out, or taken back): the person signs in again. Any other failure throws a
 * GitHubUserError, and the pair stands.
 */
export async function refreshUserGrant(
  input: { clientId: string; clientSecret: string; refreshToken: string },
  now: number,
  fetchImpl?: FetchLike,
): Promise<UserGrant | "refused"> {
  let answer: unknown;
  try {
    // The secret and the refresh token go in the body, never in the address.
    answer = await requestJson<unknown>(
      "GitHub",
      TOKEN_URL,
      {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": HEADERS["user-agent"] },
        body: new URLSearchParams({
          client_id: input.clientId,
          client_secret: input.clientSecret,
          grant_type: "refresh_token",
          refresh_token: input.refreshToken,
        }).toString(),
      },
      { fetchImpl },
    );
  } catch (error) {
    throw asUserError(error);
  }
  const grant = userGrantOf(answer, now);
  if (grant !== null) return grant;
  // GitHub answers 200 with an "error" field when it refuses.
  const word = typeof answer === "object" && answer !== null && typeof (answer as { error?: unknown }).error === "string" ? (answer as { error: string }).error : "";
  if (word === "bad_refresh_token") return "refused";
  throw new GitHubUserError(200, word === "" ? "it gave no new permission" : `it refused the refresh: ${word.replace(/[^a-z_]/g, "").slice(0, 60)}`);
}

/**
 * Where the client gets the person's token, at each call. It never keeps one itself.
 * - `token`: the one to use now.
 * - `refused(used)`: GitHub answered 401 to `used`. A token to try once more (renewed, or one
 *   another copy renewed meanwhile), or null: there is none, and the call fails with 401. Told
 *   again when the renewed one is refused too. It throws when it cannot say now: the call fails
 *   with that, and the permission stands.
 */
export interface UserTokenSource {
  token(): Promise<string>;
  refused(used: string): Promise<string | null>;
}

type Method = "GET" | "POST" | "PUT";

/**
 * A look just before a request goes out, with the token in hand: before the first attempt, and
 * before the one after a renewed token. What it throws is thrown as it is, and nothing is sent.
 */
export type SendGuard = () => Promise<void>;

/** One request with the source's token, tried once more with a renewed token after a 401. `said`: see asUserError. `guard`: see SendGuard. */
async function send<T>(
  tokens: UserTokenSource,
  fetchImpl: FetchLike | undefined,
  method: Method,
  url: string,
  body?: unknown,
  said = false,
  guard?: SendGuard,
): Promise<T> {
  const once = (token: string) =>
    requestJson<T>(
      "GitHub",
      url,
      {
        method,
        headers: { ...HEADERS, authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      { fetchImpl, timeoutMs: 15_000 },
    );
  let token: string;
  try {
    token = await tokens.token();
  } catch (error) {
    throw error instanceof GitHubUserError ? error : new GitHubUserError(0, "the person's permission could not be read");
  }
  if (guard) await guard();
  try {
    return await once(token);
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 401)) throw asUserError(error, said);
  }
  let renewed: string | null;
  try {
    renewed = await tokens.refused(token);
  } catch (error) {
    // It could not be said now: the permission stands, and the call can be made again.
    throw error instanceof GitHubUserError ? error : new GitHubUserError(0, "the person's permission could not be renewed now");
  }
  if (renewed === null) throw new GitHubUserError(401, userReason(401));
  if (guard) await guard();
  try {
    return await once(renewed);
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 401)) throw asUserError(error, said);
    // A renewed token refused too is told to the source, which drops it.
    await tokens.refused(renewed).catch(() => null);
    throw new GitHubUserError(401, userReason(401));
  }
}

/** A repository by its owner and name. */
export interface UserRepo {
  owner: string;
  name: string;
}

/** How a review is given, as GitHub names it. */
export type UserReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
/** How a pull request is merged. */
export type UserMergeMethod = "merge" | "squash" | "rebase";

/** GitHub's word for a pull request, an account or a team: what GitHub itself allows in one. */
const NAME = /^(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/:-]{1,250}$/;

const pullNumber = (pull: number) => {
  if (!Number.isSafeInteger(pull) || pull <= 0) throw new GitHubUserError(0, "not a pull request's number");
  return pull;
};

const commit = (sha: string) => {
  if (!SHA.test(sha)) throw new GitHubUserError(0, "not a commit");
  return sha;
};

/**
 * Only a read: one GraphQL query, no mutation and no subscription. The client sets `$owner`,
 * `$name` and `$number` to the repository and the pull request it was asked about.
 */
function readOnly(query: string): string {
  const text = query.replace(/#[^\n]*/g, "");
  if (!/^\s*query\b/.test(text) || /\b(mutation|subscription)\b/.test(text) || text.length > 8_000) {
    throw new GitHubUserError(0, "only a read of a pull request may be asked");
  }
  return query;
}

/** The person on GitHub: who they are, and the person on one repository. */
export class GitHubUser {
  constructor(
    private readonly tokens: UserTokenSource,
    private readonly fetchImpl?: FetchLike,
  ) {}

  /** Who the permission is of: GitHub's number and login for the account. */
  async whoAmI(): Promise<{ id: number; login: string }> {
    const user = await send<{ id?: unknown; login?: unknown }>(this.tokens, this.fetchImpl, "GET", `${API}/user`);
    if (typeof user?.id !== "number" || typeof user.login !== "string") throw new GitHubUserError(200, "it did not say who this is");
    return { id: user.id, login: user.login };
  }

  /** The same person, acting on one repository. */
  on(repo: UserRepo): GitHubUserRepo {
    if (!NAME.test(repo.owner) || !NAME.test(repo.name)) throw new GitHubUserError(0, "not a repository");
    return new GitHubUserRepo(this, this.tokens, repo, this.fetchImpl);
  }
}

/** The person on one repository: the listed things, and nothing else. */
export class GitHubUserRepo {
  private readonly base: string;

  constructor(
    private readonly user: GitHubUser,
    private readonly tokens: UserTokenSource,
    readonly repo: UserRepo,
    private readonly fetchImpl?: FetchLike,
  ) {
    this.base = `${API}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  }

  private send<T>(method: Method, path: string, body?: unknown, said = false, guard?: SendGuard): Promise<T> {
    return send<T>(this.tokens, this.fetchImpl, method, `${this.base}${path}`, body, said, guard);
  }

  whoAmI(): Promise<{ id: number; login: string }> {
    return this.user.whoAmI();
  }

  /** Opens a pull request from `head` into `base`, in the person's name. */
  async openPull(input: { title: string; head: string; base: string; body?: string; draft?: boolean }): Promise<{ number: number; url: string }> {
    if (!BRANCH.test(input.head) || !BRANCH.test(input.base)) throw new GitHubUserError(0, "not a branch");
    const made = await this.send<{ number?: unknown; html_url?: unknown }>("POST", "/pulls", {
      title: input.title.slice(0, 256),
      head: input.head,
      base: input.base,
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.draft === undefined ? {} : { draft: input.draft }),
    });
    if (typeof made?.number !== "number" || typeof made.html_url !== "string") throw new GitHubUserError(201, "it did not say which pull request it opened");
    return { number: made.number, url: made.html_url };
  }

  /** A review of one commit of a pull request: approve, request changes, or a comment. */
  async review(input: { pull: number; commit: string; event: UserReviewEvent; body?: string }): Promise<{ id: number; state: string }> {
    if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(input.event)) throw new GitHubUserError(0, "not a kind of review");
    const given = await this.send<{ id?: unknown; state?: unknown }>(
      "POST",
      `/pulls/${pullNumber(input.pull)}/reviews`,
      { commit_id: commit(input.commit), event: input.event, ...(input.body === undefined ? {} : { body: input.body }) },
      true,
    );
    if (typeof given?.id !== "number") throw new GitHubUserError(200, "it did not say which review it took");
    return { id: given.id, state: typeof given.state === "string" ? given.state : "" };
  }

  /** Asks people (by login) or teams (by slug) to review a pull request. */
  async askForReview(input: { pull: number; people?: readonly string[]; teams?: readonly string[] }): Promise<void> {
    const people = [...(input.people ?? [])];
    const teams = [...(input.teams ?? [])];
    if (people.length + teams.length === 0 || [...people, ...teams].some((one) => !NAME.test(one))) throw new GitHubUserError(0, "nobody to ask");
    await this.send<unknown>("POST", `/pulls/${pullNumber(input.pull)}/requested_reviewers`, { reviewers: people, team_reviewers: teams }, true);
  }

  /**
   * Merges a pull request, only while its head is still `commit`, with the method given. `guard`:
   * looked at just before each attempt, the token in hand (SendGuard); a merge by itself hands one.
   */
  async merge(input: { pull: number; commit: string; method: UserMergeMethod; title?: string; message?: string; guard?: SendGuard }): Promise<{ sha: string }> {
    if (!["merge", "squash", "rebase"].includes(input.method)) throw new GitHubUserError(0, "not a way to merge");
    const merged = await this.send<{ sha?: unknown; merged?: unknown }>(
      "PUT",
      `/pulls/${pullNumber(input.pull)}/merge`,
      {
        sha: commit(input.commit),
        merge_method: input.method,
        ...(input.title === undefined ? {} : { commit_title: input.title }),
        ...(input.message === undefined ? {} : { commit_message: input.message }),
      },
      false,
      input.guard,
    );
    if (merged?.merged !== true || typeof merged.sha !== "string") throw new GitHubUserError(200, "it did not merge it");
    return { sha: merged.sha };
  }

  /** Brings the base branch into a pull request's branch, only while its head is still `expectedHead` when given. */
  async updateBranch(input: { pull: number; expectedHead?: string }): Promise<void> {
    await this.send<unknown>("PUT", `/pulls/${pullNumber(input.pull)}/update-branch`, input.expectedHead === undefined ? {} : { expected_head_sha: commit(input.expectedHead) });
  }

  /**
   * A pull request's fields as the person sees them: one GraphQL query, given by the caller, read
   * only. `$owner`, `$name` and `$number` are this repository and `pull`; other variables are
   * the caller's.
   */
  async readPull<T>(input: { pull: number; query: string; variables?: Record<string, string | number | boolean | null> }): Promise<T> {
    const answer = await send<{ data?: T | null; errors?: unknown }>(this.tokens, this.fetchImpl, "POST", `${API}/graphql`, {
      query: readOnly(input.query),
      variables: { ...(input.variables ?? {}), owner: this.repo.owner, name: this.repo.name, number: pullNumber(input.pull) },
    });
    if (answer?.data === undefined || answer.data === null) throw new GitHubUserError(200, "it did not answer the query");
    return answer.data;
  }
}
