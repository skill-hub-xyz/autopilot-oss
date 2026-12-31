import { describe, expect, it } from "vitest";
import { identifyPerson } from "../src/github";
import { GitHubUser, GitHubUserError, GitHubUserRepo, refreshUserGrant, saidBy, userGrantOf, type UserTokenSource } from "../src/github-user";
import type { FetchLike } from "../src/http";

/**
 * GitHub as one person: the permission from sign-in, its renewal, and the small client that acts
 * with it. GitHub is made up here, and every token is an obvious stand-in.
 */

const NOW = 1_800_000_000_000;
const ACCESS = "stand-in-access-token-1";
const RENEWED = "stand-in-access-token-2";
const CLIENT_SECRET = "stand-in-client-secret";
const REFRESH = "stand-in-refresh-token-1";
const SHA = "a".repeat(40);

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A made-up GitHub that answers each request with `answer`, and keeps what it was sent. */
function madeUp(answer: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const text = typeof init?.body === "string" ? init.body : "";
    let body: unknown = text;
    try {
      body = text === "" ? undefined : JSON.parse(text);
    } catch {
      body = text;
    }
    const one = { method: init?.method ?? "GET", url, headers: (init?.headers ?? {}) as Record<string, string>, body };
    sent.push(one);
    return await answer(one);
  };
  return { sent, fetchImpl };
}

/** A source that gives ACCESS, and RENEWED once after a 401; what it was told, in order. */
function source(renewed: string | null = RENEWED) {
  const told: string[] = [];
  const tokens: UserTokenSource = {
    token: async () => ACCESS,
    refused: async (used) => {
      told.push(used);
      return used === ACCESS ? renewed : null;
    },
  };
  return { tokens, told };
}

const repoOf = (fetchImpl: FetchLike, tokens: UserTokenSource = source().tokens) => new GitHubUser(tokens, fetchImpl).on({ owner: "example-org", name: "web" });

describe("the permission GitHub gives at sign-in", () => {
  it("is the pair and when each part ends, from GitHub's answer", () => {
    expect(userGrantOf({ access_token: ACCESS, expires_in: 28800, refresh_token: REFRESH, refresh_token_expires_in: 15897600, scope: "", token_type: "bearer" }, NOW)).toEqual({
      accessToken: ACCESS,
      accessExpiresAt: NOW + 28_800_000,
      refreshToken: REFRESH,
      refreshExpiresAt: NOW + 15_897_600_000,
    });
  });

  it("is kept as it is when GitHub gives no refresh token or no end", () => {
    expect(userGrantOf({ access_token: ACCESS, token_type: "bearer" }, NOW)).toEqual({ accessToken: ACCESS, accessExpiresAt: null, refreshToken: null, refreshExpiresAt: null });
    expect(userGrantOf({ error: "bad_verification_code" }, NOW)).toBeNull();
  });

  it("comes back from sign-in's exchange with who the person is", async () => {
    const github = madeUp(({ url }) => {
      if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: ACCESS, expires_in: 28800, refresh_token: REFRESH, refresh_token_expires_in: 15897600 });
      if (url.endsWith("/user")) return Response.json({ id: 12, login: "backend-dev", name: null, avatar_url: null });
      return new Response("[]", { status: 200 });
    });
    const person = await identifyPerson({ clientId: "client-id", clientSecret: CLIENT_SECRET, code: "code", redirectUri: "https://autopilot.example.com/auth/callback", codeVerifier: "v" }, github.fetchImpl, () => NOW);
    expect(person?.grant).toEqual({ accessToken: ACCESS, accessExpiresAt: NOW + 28_800_000, refreshToken: REFRESH, refreshExpiresAt: NOW + 15_897_600_000 });
  });
});

describe("renewing it", () => {
  it("sends the refresh token and the App's secret in the body, never the address, and gives the new pair", async () => {
    const github = madeUp(() => Response.json({ access_token: RENEWED, expires_in: 28800, refresh_token: "stand-in-refresh-token-2", refresh_token_expires_in: 15897600 }));
    const grant = await refreshUserGrant({ clientId: "client-id", clientSecret: CLIENT_SECRET, refreshToken: REFRESH }, NOW, github.fetchImpl);
    expect(grant).toEqual({ accessToken: RENEWED, accessExpiresAt: NOW + 28_800_000, refreshToken: "stand-in-refresh-token-2", refreshExpiresAt: NOW + 15_897_600_000 });
    expect(github.sent).toHaveLength(1);
    expect(github.sent[0]!.url).toBe("https://github.com/login/oauth/access_token");
    expect(github.sent[0]!.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(String(github.sent[0]!.body)))).toEqual({
      client_id: "client-id",
      client_secret: CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: REFRESH,
    });
  });

  it("says refused when GitHub no longer takes the refresh token", async () => {
    const github = madeUp(() => Response.json({ error: "bad_refresh_token", error_description: `The refresh token ${REFRESH} is not valid.` }));
    expect(await refreshUserGrant({ clientId: "client-id", clientSecret: CLIENT_SECRET, refreshToken: REFRESH }, NOW, github.fetchImpl)).toBe("refused");
  });

  it("fails on anything else, with no secret and nothing GitHub wrote in the error, and is not a refusal", async () => {
    for (const answer of [
      () => Response.json({ error: "incorrect_client_credentials", error_description: `${CLIENT_SECRET} is wrong` }),
      () => new Response(`down while reading ${REFRESH}`, { status: 503 }),
      () => {
        throw new TypeError(`fetch failed for ${REFRESH}`);
      },
    ]) {
      const github = madeUp(answer);
      const failed = await refreshUserGrant({ clientId: "client-id", clientSecret: CLIENT_SECRET, refreshToken: REFRESH }, NOW, github.fetchImpl).catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(GitHubUserError);
      const told = `${String(failed)} ${JSON.stringify(failed)} ${(failed as Error).stack ?? ""}`;
      expect(told).not.toContain(REFRESH);
      expect(told).not.toContain(CLIENT_SECRET);
      expect(told).not.toContain("down while");
    }
  });
});

describe("the client of one person", () => {
  it("can do the listed things, and nothing else", () => {
    const own = Object.getOwnPropertyNames(GitHubUserRepo.prototype).filter((name) => name !== "constructor").sort();
    expect(own).toEqual(["askForReview", "merge", "openPull", "readPull", "review", "send", "updateBranch", "whoAmI"].sort());
    expect(Object.getOwnPropertyNames(GitHubUser.prototype).filter((name) => name !== "constructor").sort()).toEqual(["on", "whoAmI"]);
  });

  it("makes each call as GitHub documents it, with the person's token", async () => {
    const github = madeUp(({ url, method }) => {
      if (url.endsWith("/user")) return Response.json({ id: 12, login: "backend-dev" });
      if (url.endsWith("/pulls") && method === "POST") return Response.json({ number: 7, html_url: "https://github.com/example-org/web/pull/7" }, { status: 201 });
      if (url.endsWith("/reviews")) return Response.json({ id: 31, state: "APPROVED" });
      if (url.endsWith("/requested_reviewers")) return Response.json({ number: 7 }, { status: 201 });
      if (url.endsWith("/merge")) return Response.json({ sha: "b".repeat(40), merged: true, message: "Pull Request successfully merged" });
      if (url.endsWith("/update-branch")) return Response.json({ message: "Updating pull request branch." }, { status: 202 });
      if (url.endsWith("/graphql")) return Response.json({ data: { repository: { pullRequest: { reviewDecision: "APPROVED" } } } });
      return new Response("", { status: 404 });
    });
    const repo = repoOf(github.fetchImpl);
    expect(await repo.whoAmI()).toEqual({ id: 12, login: "backend-dev" });
    expect(await repo.openPull({ title: "Add sign-in limits", head: "autopilot/eng-42", base: "main", body: "What it does", draft: true })).toEqual({ number: 7, url: "https://github.com/example-org/web/pull/7" });
    expect(await repo.review({ pull: 7, commit: SHA, event: "APPROVE", body: "Looks right" })).toEqual({ id: 31, state: "APPROVED" });
    await repo.askForReview({ pull: 7, people: ["qa-tester"], teams: ["web-team"] });
    expect(await repo.merge({ pull: 7, commit: SHA, method: "squash", title: "Add sign-in limits (#7)" })).toEqual({ sha: "b".repeat(40) });
    await repo.updateBranch({ pull: 7, expectedHead: SHA });
    const query = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewDecision } } }";
    expect(await repo.readPull({ pull: 7, query, variables: { owner: "someone-else", first: 5 } })).toEqual({ repository: { pullRequest: { reviewDecision: "APPROVED" } } });

    const API = "https://api.github.com";
    expect(github.sent.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: "GET", url: `${API}/user`, body: undefined },
      { method: "POST", url: `${API}/repos/example-org/web/pulls`, body: { title: "Add sign-in limits", head: "autopilot/eng-42", base: "main", body: "What it does", draft: true } },
      { method: "POST", url: `${API}/repos/example-org/web/pulls/7/reviews`, body: { commit_id: SHA, event: "APPROVE", body: "Looks right" } },
      { method: "POST", url: `${API}/repos/example-org/web/pulls/7/requested_reviewers`, body: { reviewers: ["qa-tester"], team_reviewers: ["web-team"] } },
      { method: "PUT", url: `${API}/repos/example-org/web/pulls/7/merge`, body: { sha: SHA, merge_method: "squash", commit_title: "Add sign-in limits (#7)" } },
      { method: "PUT", url: `${API}/repos/example-org/web/pulls/7/update-branch`, body: { expected_head_sha: SHA } },
      // The repository and the pull request are the client's, whatever the caller sends.
      { method: "POST", url: `${API}/graphql`, body: { query, variables: { owner: "example-org", name: "web", number: 7, first: 5 } } },
    ]);
    for (const one of github.sent) {
      expect(one.headers.authorization).toBe(`Bearer ${ACCESS}`);
      expect(one.headers.accept).toBe("application/vnd.github+json");
      expect(one.url).not.toContain(ACCESS);
    }
  });

  it("reads only: a mutation, or anything not a query, is never sent", async () => {
    const github = madeUp(() => Response.json({ data: {} }));
    const repo = repoOf(github.fetchImpl);
    for (const query of ["mutation { mergePullRequest(input: {}) { clientMutationId } }", "query { a } mutation { b }", "{ viewer { login } }", "subscription { x }"]) {
      await expect(repo.readPull({ pull: 7, query })).rejects.toBeInstanceOf(GitHubUserError);
    }
    expect(github.sent).toEqual([]);
  });

  it("refuses what is not a pull request, a commit, a branch or a name before asking GitHub", async () => {
    const github = madeUp(() => Response.json({}));
    const repo = repoOf(github.fetchImpl);
    await expect(repo.merge({ pull: 0, commit: SHA, method: "squash" })).rejects.toBeInstanceOf(GitHubUserError);
    await expect(repo.merge({ pull: 7, commit: "main", method: "squash" })).rejects.toBeInstanceOf(GitHubUserError);
    await expect(repo.review({ pull: 7, commit: SHA, event: "DISMISS" as never })).rejects.toBeInstanceOf(GitHubUserError);
    await expect(repo.askForReview({ pull: 7, people: ["a b"] })).rejects.toBeInstanceOf(GitHubUserError);
    await expect(repo.openPull({ title: "x", head: "a b", base: "main" })).rejects.toBeInstanceOf(GitHubUserError);
    expect(() => new GitHubUser(source().tokens, github.fetchImpl).on({ owner: "..", name: "web" })).toThrow(GitHubUserError);
    expect(github.sent).toEqual([]);
  });

  it("fails with GitHub's status and fixed words: never what GitHub wrote, never the token", async () => {
    const github = madeUp(() => new Response(JSON.stringify({ message: `Validation failed for ${ACCESS}`, documentation_url: "https://docs.github.com/rest" }), { status: 422 }));
    const failed = await repoOf(github.fetchImpl)
      .merge({ pull: 7, commit: SHA, method: "squash" })
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(GitHubUserError);
    expect(failed).toMatchObject({ status: 422, reason: "it did not take the request" });
    const told = `${String(failed)} ${JSON.stringify(failed)} ${(failed as Error).stack ?? ""} ${String((failed as Error).cause ?? "")}`;
    expect(told).not.toContain(ACCESS);
    expect(told).not.toContain("Validation failed");

    const down = madeUp(() => {
      throw new TypeError(`connect failed with ${ACCESS}`);
    });
    const unreached = await repoOf(down.fetchImpl).whoAmI().catch((error: unknown) => error);
    expect(unreached).toMatchObject({ status: 0, reason: "GitHub could not be reached" });
    expect(String(unreached)).not.toContain(ACCESS);
  });

  it("keeps GitHub's own sentence for a review or a request for one it did not take, and never a token in it", async () => {
    // A stand-in with a token's shape: GitHub's own prefix, and a long run of letters and digits.
    const tokenLike = `ghu_${"0".repeat(36)}`;
    const said = { message: "Validation Failed", errors: [{ message: `Review cannot be requested from pull request author. ${tokenLike}` }], documentation_url: "https://docs.github.com/rest" };
    const github = madeUp(() => new Response(JSON.stringify(said), { status: 422 }));
    const repo = repoOf(github.fetchImpl);
    const asked = await repo.askForReview({ pull: 7, people: ["qa-tester"] }).catch((error: unknown) => error);
    expect(asked).toMatchObject({ status: 422, said: "Review cannot be requested from pull request author." });
    const reviewed = await repo.review({ pull: 7, commit: SHA, event: "APPROVE" }).catch((error: unknown) => error);
    expect((reviewed as GitHubUserError).said).toBe("Review cannot be requested from pull request author.");
    // A merge keeps fixed words alone.
    const merged = await repo.merge({ pull: 7, commit: SHA, method: "squash" }).catch((error: unknown) => error);
    expect((merged as GitHubUserError).said).toBeNull();
    expect(saidBy("not json")).toBeNull();
    expect(saidBy(JSON.stringify({ message: "Validation Failed" }))).toBeNull();
    expect(saidBy(JSON.stringify({ message: "too many words ".repeat(40) }))?.length).toBeLessThanOrEqual(200);
  });

  it("tries once more with a renewed token after a 401, and tells the source when that one is refused too", async () => {
    let refuse = new Set([ACCESS]);
    const github = madeUp(({ headers }) =>
      refuse.has(headers.authorization!.replace("Bearer ", "")) ? new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }) : Response.json({ id: 12, login: "backend-dev" }),
    );
    const first = source();
    expect(await repoOf(github.fetchImpl, first.tokens).whoAmI()).toEqual({ id: 12, login: "backend-dev" });
    expect(first.told).toEqual([ACCESS]);
    expect(github.sent.map((one) => one.headers.authorization)).toEqual([`Bearer ${ACCESS}`, `Bearer ${RENEWED}`]);

    refuse = new Set([ACCESS, RENEWED]);
    const second = source();
    await expect(repoOf(github.fetchImpl, second.tokens).whoAmI()).rejects.toMatchObject({ status: 401 });
    expect(second.told).toEqual([ACCESS, RENEWED]);

    const none = source(null);
    await expect(repoOf(github.fetchImpl, none.tokens).whoAmI()).rejects.toMatchObject({ status: 401 });
    expect(none.told).toEqual([ACCESS]);
  });

  it("looks at a merge's guard just before each attempt, the token in hand: the one after a renewed token too", async () => {
    const github = madeUp(({ headers }) =>
      headers.authorization === `Bearer ${ACCESS}` ? new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }) : Response.json({ sha: "b".repeat(40), merged: true }),
    );
    // Each look sees how many requests went before it.
    const looks: number[] = [];
    const guard = async () => {
      looks.push(github.sent.length);
    };
    expect(await repoOf(github.fetchImpl).merge({ pull: 7, commit: SHA, method: "merge", guard })).toEqual({ sha: "b".repeat(40) });
    expect(looks).toEqual([0, 1]);
    expect(github.sent).toHaveLength(2);

    // The guard says no before the attempt after the renewal: thrown as it is, and nothing more sent.
    const stopped = madeUp(() => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }));
    let seen = 0;
    const refusing = async () => {
      if (++seen === 2) throw new Error("switched off just now");
    };
    await expect(repoOf(stopped.fetchImpl).merge({ pull: 7, commit: SHA, method: "merge", guard: refusing })).rejects.toThrow("switched off just now");
    expect(stopped.sent).toHaveLength(1);
    // Saying no before the first: nothing sent at all.
    const never = madeUp(() => Response.json({ sha: "b".repeat(40), merged: true }));
    await expect(
      repoOf(never.fetchImpl).merge({
        pull: 7,
        commit: SHA,
        method: "merge",
        guard: async () => {
          throw new Error("paused");
        },
      }),
    ).rejects.toThrow("paused");
    expect(never.sent).toEqual([]);
  });

  it("fails without a call when the source cannot say now, and the permission stands", async () => {
    const github = madeUp(() => new Response("", { status: 401 }));
    const tokens: UserTokenSource = {
      token: async () => ACCESS,
      refused: async () => {
        throw new Error("the bucket did not answer");
      },
    };
    await expect(repoOf(github.fetchImpl, tokens).whoAmI()).rejects.toMatchObject({ status: 0 });
  });
});
