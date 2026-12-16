import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubApp } from "../src/github";
import { GitHubMerge, GitHubPulls, OPEN_PULLS, type TokenKind } from "../src/github-pulls";
import type { FetchLike } from "../src/http";

/**
 * What the pull-request reader sends GitHub, and what it makes of the answers. Nothing here
 * reaches GitHub: every answer is made up, as GitHub documents it.
 */

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(answer: (call: Call) => { status?: number; body?: unknown }) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const reply = answer(call);
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  return { fetchImpl, calls };
}

/** Each kind of call gets a token named after its kind: which one a call carried shows. */
const tokens = async (kind: TokenKind) => `token-${kind}`;
const reader = (fetchImpl: FetchLike) => new GitHubPulls(tokens, "example-org", "backend", fetchImpl);
const SHA = "a".repeat(40);

/** One pull request as GitHub's GraphQL API gives it. */
function rawPull(change: Record<string, unknown> = {}) {
  return {
    number: 12,
    title: "ENG-310 sections endpoint",
    url: "https://github.com/example-org/backend/pull/12",
    isDraft: false,
    createdAt: "2027-01-15T08:00:00Z",
    updatedAt: "2027-01-15T09:00:00Z",
    headRefName: "autopilot/eng-310-sections",
    headRefOid: SHA,
    body: "## What changed\n\n- The endpoint",
    author: { __typename: "Bot", login: "example-autopilot" },
    reviewRequests: { totalCount: 1 },
    latestReviews: {
      nodes: [
        { state: "APPROVED", author: { __typename: "User", login: "sample-approver" } },
        { state: "SOMETHING_NEW", author: { __typename: "User", login: "someone" } },
      ],
    },
    comments: {
      nodes: [
        {
          author: { __typename: "User", login: "example-autopilot[bot]" },
          body: "Codex approves.",
          createdAt: "2027-01-15T09:10:00Z",
          url: "https://github.com/example-org/backend/pull/12#issuecomment-1",
        },
        { author: null, body: "From a deleted account", createdAt: "2027-01-15T09:11:00Z", url: "javascript:x" },
      ],
    },
    ...change,
  };
}

describe("the open pull requests", () => {
  it("are asked for in one GraphQL question, with a token that reads pull requests", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { data: { repository: { pullRequests: { totalCount: 1, nodes: [rawPull()] } } } },
    }));
    await reader(fetchImpl).openPulls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.github.com/graphql", method: "POST" });
    expect(calls[0]?.headers.authorization).toBe("Bearer token-pulls");
    const body = calls[0]?.body as { query: string; variables: Record<string, unknown> };
    expect(body.variables).toEqual({ owner: "example-org", name: "backend", first: OPEN_PULLS });
    expect(body.query).toContain("states: OPEN");
    expect(body.query).toContain("orderBy: { field: UPDATED_AT, direction: DESC }");
    // Checks take a token of their own: the question does not ask for them.
    expect(body.query).not.toContain("statusCheckRollup");
  });

  it("are read with their reviews and comments, and say when not all came", async () => {
    const { fetchImpl } = fakeFetch(() => ({
      body: { data: { repository: { pullRequests: { totalCount: 60, nodes: [rawPull(), { number: "not one" }] } } } },
    }));
    const { pulls, more } = await reader(fetchImpl).openPulls();
    expect(more).toBe(true);
    expect(pulls).toEqual([
      {
        number: 12,
        title: "ENG-310 sections endpoint",
        url: "https://github.com/example-org/backend/pull/12",
        draft: false,
        author: { login: "example-autopilot", bot: true },
        branch: "autopilot/eng-310-sections",
        headSha: SHA,
        createdAt: "2027-01-15T08:00:00Z",
        updatedAt: "2027-01-15T09:00:00Z",
        body: "## What changed\n\n- The endpoint",
        // A review state GitHub adds later is left out, not guessed at.
        reviews: [{ author: { login: "sample-approver", bot: false }, state: "approved" }],
        reviewsAsked: 1,
        comments: [
          {
            // "[bot]" is dropped from the login, and the account counts as a bot.
            author: { login: "example-autopilot", bot: true },
            body: "Codex approves.",
            at: "2027-01-15T09:10:00Z",
            url: "https://github.com/example-org/backend/pull/12#issuecomment-1",
          },
          { author: null, body: "From a deleted account", at: "2027-01-15T09:11:00Z", url: null },
        ],
      },
    ]);
  });

  it("fail when GitHub answers with errors, or names no repository", async () => {
    const errors = fakeFetch(() => ({ body: { errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] } }));
    await expect(reader(errors.fetchImpl).openPulls()).rejects.toThrow("GitHub: Resource not accessible");
    const none = fakeFetch(() => ({ body: { data: { repository: null } } }));
    await expect(reader(none.fetchImpl).openPulls()).rejects.toThrow("GitHub: no such repository");
  });
});

describe("one pull request", () => {
  it("comes with its state, size and mergeability", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: {
          repository: {
            pullRequest: rawPull({
              state: "MERGED",
              mergedAt: "2027-01-16T10:00:00Z",
              closedAt: "2027-01-16T10:00:00Z",
              mergedBy: { login: "sample-approver" },
              mergeable: "CONFLICTING",
              changedFiles: 6,
              additions: 120,
              deletions: -1,
            }),
          },
        },
      },
    }));
    const pull = await reader(fetchImpl).pull(12);
    expect((calls[0]?.body as { variables: unknown }).variables).toEqual({ owner: "example-org", name: "backend", number: 12 });
    expect(calls[0]?.headers.authorization).toBe("Bearer token-pulls");
    expect(pull).toMatchObject({
      number: 12,
      state: "merged",
      mergedAt: "2027-01-16T10:00:00Z",
      mergedBy: "sample-approver",
      mergeable: false,
      files: 6,
      additions: 120,
      // A count that cannot be one is not known.
      deletions: null,
    });
  });

  it("is null when the repository has no pull request with that number", async () => {
    const { fetchImpl } = fakeFetch(() => ({
      body: { data: { repository: { pullRequest: null } }, errors: [{ type: "NOT_FOUND", message: "Could not resolve" }] },
    }));
    expect(await reader(fetchImpl).pull(999)).toBeNull();
  });
});

describe("a commit's checks", () => {
  const answers = (runs: unknown, statuses: unknown) =>
    fakeFetch((call) => ({ body: call.url.includes("/check-runs") ? runs : statuses }));

  it("are every check run and commit status, read with a token for checks alone", async () => {
    const { fetchImpl, calls } = answers(
      {
        total_count: 3,
        check_runs: [
          { id: 11, name: "test", status: "completed", conclusion: "success", html_url: "https://github.com/x/runs/1" },
          { id: "12", name: "lint", status: "completed", conclusion: "skipped", html_url: null },
          { name: "", status: "completed", conclusion: "success" },
        ],
      },
      { total_count: 1, state: "success", statuses: [{ id: 11, context: "deploy/preview", state: "success", target_url: "http://example.com/" }] },
    );
    const checks = await reader(fetchImpl).checks(SHA);
    expect(calls.map((call) => [call.url, call.headers.authorization])).toEqual([
      [`https://api.github.com/repos/example-org/backend/commits/${SHA}/check-runs?per_page=100`, "Bearer token-checks"],
      [`https://api.github.com/repos/example-org/backend/commits/${SHA}/status?per_page=100`, "Bearer token-checks"],
    ]);
    expect(checks).toEqual({
      word: "passed",
      list: [
        // Each by GitHub's own id and where it is from: a check run and a status may share a number.
        { id: "run:11", name: "test", state: "passed", url: "https://github.com/x/runs/1" },
        // An id that is not GitHub's number is not kept.
        { name: "lint", state: "passed", url: null },
        // Only an https address is kept.
        { id: "status:11", name: "deploy/preview", state: "passed", url: null },
      ],
      complete: true,
    });
  });

  it("are failed when one failed, and running while one has not finished", async () => {
    const failed = answers(
      { total_count: 2, check_runs: [{ name: "test", status: "completed", conclusion: "timed_out" }, { name: "build", status: "in_progress" }] },
      { total_count: 0, state: "pending", statuses: [] },
    );
    expect((await reader(failed.fetchImpl).checks(SHA)).word).toBe("failed");
    const going = answers(
      { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] },
      { total_count: 1, state: "pending", statuses: [{ context: "ci/legacy", state: "pending" }] },
    );
    expect((await reader(going.fetchImpl).checks(SHA)).word).toBe("running");
  });

  it("are none when there are none: the overall status saying pending is not a check", async () => {
    const { fetchImpl } = answers({ total_count: 0, check_runs: [] }, { total_count: 0, state: "pending", statuses: [] });
    expect(await reader(fetchImpl).checks(SHA)).toEqual({ word: "none", list: [], complete: true });
  });

  it("say when GitHub has more than it gave", async () => {
    const { fetchImpl } = answers(
      { total_count: 150, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] },
      { total_count: 0, statuses: [] },
    );
    expect((await reader(fetchImpl).checks(SHA)).complete).toBe(false);
  });
});

describe("a commit's check suites", () => {
  const actions = { slug: "github-actions" };

  it("are GitHub Actions' runs alone, read with the token for checks: how many are going, and how many did not pass", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        total_count: 5,
        check_suites: [
          // A run whose next job is not queued yet: one check passed, and the run is not over.
          { status: "in_progress", conclusion: null, app: actions },
          { status: "completed", conclusion: "failure", app: actions },
          { status: "completed", conclusion: "skipped", app: actions },
          { status: "completed", conclusion: "success", app: actions },
          // Another app's suite, made for it on every push, stays queued when it never runs anything.
          { status: "queued", conclusion: null, app: { slug: "example-app" } },
        ],
      },
    }));
    expect(await reader(fetchImpl).suites(SHA)).toEqual({ running: 1, failed: 1, complete: true });
    expect(calls.map((call) => [call.url, call.headers.authorization])).toEqual([
      [`https://api.github.com/repos/example-org/backend/commits/${SHA}/check-suites?per_page=100`, "Bearer token-checks"],
    ]);
  });

  it("say when GitHub has more than it gave, and ask nothing for what is not a sha", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { total_count: 120, check_suites: [{ status: "completed", conclusion: "success", app: actions }] },
    }));
    expect((await reader(fetchImpl).suites(SHA)).complete).toBe(false);
    expect(await reader(fetchImpl).suites("main")).toEqual({ running: 0, failed: 0, complete: false });
    expect(calls).toHaveLength(1);
  });
});

describe("commits", () => {
  it("are the default branch's newest, read with a token for contents", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: [
        {
          sha: "0123456789abcdef0123456789abcdef01234567",
          html_url: "https://github.com/example-org/backend/commit/0123456",
          commit: {
            message: "Merge pull request #9\n\nENG-611 validate phone numbers",
            author: { name: "Sample Approver", date: "2027-01-14T10:00:00Z" },
            committer: { date: "2027-01-14T10:05:00Z" },
          },
          author: { login: "sample-approver" },
        },
        {
          sha: "89abcdef0123456789abcdef0123456789abcdef",
          html_url: "https://github.com/example-org/backend/commit/89abcde",
          commit: { message: "Fix a typo", author: { name: "No Account", date: "2027-01-13T10:00:00Z" }, committer: null },
          author: null,
        },
        { sha: 42 },
      ],
    }));
    const commits = await reader(fetchImpl).commits(500);
    // GitHub gives at most 100 a page.
    expect(calls[0]).toMatchObject({ url: "https://api.github.com/repos/example-org/backend/commits?per_page=100", method: "GET" });
    expect(calls[0]?.headers.authorization).toBe("Bearer token-read");
    expect(commits).toEqual([
      {
        sha: "0123456789abcdef0123456789abcdef01234567",
        title: "Merge pull request #9",
        author: "sample-approver",
        at: "2027-01-14T10:05:00Z",
        url: "https://github.com/example-org/backend/commit/0123456",
      },
      {
        sha: "89abcdef0123456789abcdef0123456789abcdef",
        title: "Fix a typo",
        author: "No Account",
        at: "2027-01-13T10:00:00Z",
        url: "https://github.com/example-org/backend/commit/89abcde",
      },
    ]);
  });

  it("are looked up by sha, and none is found for words that cannot be one", async () => {
    const { fetchImpl, calls } = fakeFetch((call) =>
      call.url.endsWith("/commits/abcdef1") ? { status: 422, body: { message: "No commit found" } } : { status: 404 },
    );
    const repo = reader(fetchImpl);
    expect(await repo.commit("not a sha")).toBeNull();
    expect(calls).toHaveLength(0);
    expect(await repo.commit("abcdef1")).toBeNull();
    expect(await repo.commit("1234567")).toBeNull();
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.github.com/repos/example-org/backend/commits/abcdef1",
      "https://api.github.com/repos/example-org/backend/commits/1234567",
    ]);
  });
});

describe("a merge", () => {
  const merger = (fetchImpl: FetchLike) => new GitHubMerge("merge-token", "example-org", "backend", fetchImpl);

  it("is a merge commit, with the token made for it, and only if the head is still the one named", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { merged: true, sha: "c".repeat(40), message: "Merged" } }));
    expect(await merger(fetchImpl).merge(12, SHA)).toEqual({ merged: true, sha: "c".repeat(40) });
    expect(calls[0]).toMatchObject({
      url: "https://api.github.com/repos/example-org/backend/pulls/12/merge",
      method: "PUT",
      body: { sha: SHA, merge_method: "merge" },
    });
    expect(calls[0]?.headers.authorization).toBe("Bearer merge-token");
  });

  it("says why GitHub did not merge, in GitHub's words", async () => {
    const outcome = async (status: number, message: string) => {
      const { fetchImpl } = fakeFetch(() => ({ status, body: { message } }));
      return merger(fetchImpl).merge(12, SHA);
    };
    expect(await outcome(409, "Head branch was modified")).toEqual({ merged: false, why: "moved", message: "Head branch was modified" });
    expect(await outcome(405, "Pull Request is not mergeable")).toEqual({
      merged: false,
      why: "not_mergeable",
      message: "Pull Request is not mergeable",
    });
    expect(await outcome(404, "Not Found")).toEqual({ merged: false, why: "not_found", message: "Not Found" });
    expect(await outcome(422, "Required status check is expected")).toEqual({
      merged: false,
      why: "refused",
      message: "Required status check is expected",
    });
  });

  it("fails when GitHub itself fails", async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 502, body: { message: "Bad gateway" } }));
    await expect(merger(fetchImpl).merge(12, SHA)).rejects.toThrow();
  });
});

describe("the token for checks", () => {
  it("reads check runs and commit statuses, and nothing else", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 201,
      body: { token: "ghs_checks", expires_at: "2027-01-15T09:00:00Z" },
    }));
    const app = new GitHubApp("123456", pem, fetchImpl, () => 1_800_000_000_000);
    expect((await app.createRepoToken(9001, "site", "checks")).token).toBe("ghs_checks");
    expect(calls[0]?.body).toEqual({ repositories: ["site"], permissions: { checks: "read", statuses: "read" } });
  });
});
