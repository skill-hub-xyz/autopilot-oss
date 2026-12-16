import { describe, expect, it } from "vitest";
import { signSession, signTaskToken, verifyTaskToken, type ReviewClaims } from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import { HttpError } from "@autopilot/connectors/http";
import { MAX_REVIEW_DIFF } from "../src/tasks/review";
import type { PortBase } from "../src/ports";
import { reviewPort, type PullComment, type ReviewPort } from "../src/web/review/port";
import { BASE, NOW, RUN_KEY, http, httpEvent, setup, type World } from "./world";
import { TEST_REPOS } from "../../../packages/core/test/repositories";

/**
 * Ask Codex: the button on a pull request starts a review task, and the task's verdict comes
 * back to the pull request as a comment, posted by the control function. The task holds no
 * GitHub token.
 */

const ORIGIN = "https://autopilot.example.test";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const REPO = "acme/site";
const PULL_URL = `https://github.com/${REPO}/pull/7`;
const OPEN: PullState = { number: 7, url: PULL_URL, state: "open", endedAt: null, mergedBy: null };

/** The GitHub App's bot, as the world's App names itself. */
const BOT = "autopilot[bot]";

function fakeReview() {
  const posted: { token: string; owner: string; name: string; number: number; body: string }[] = [];
  const state: { refuse?: Error; others: PullComment[] } = { others: [] };
  const port: ReviewPort = {
    pullText: async (_token, _owner, _name, number) =>
      number === 7 ? { title: "Add invites", body: "Adds a route. @octocat please look.", draft: false, base: "main" } : null,
    // What the App posted is its bot's, after whatever others wrote.
    recentComments: async () => [...state.others, ...posted.map((comment) => ({ author: BOT, body: comment.body }))],
    comment: async (token, owner, name, number, body) => {
      if (state.refuse) throw state.refuse;
      posted.push({ token, owner, name, number, body });
    },
  };
  return { port, posted, state };
}

function ready(change: Partial<World> = {}) {
  const w = setup({ web: WEB_ON, person: null, pulls: { 7: OPEN }, diffs: { 7: "diff --git a/x b/x\n+x\n" }, ...change });
  const review = fakeReview();
  w.deps.ui.review = review.port;
  w.deps.publicBaseUrl = BASE;
  return { ...w, review };
}

const session = () =>
  signSession(
    { v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 },
    RUN_KEY,
  );

const ask = (body: unknown) =>
  httpEvent("POST", "/api/pulls/review", JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${session()}`,
    "content-type": "application/json",
  });

const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

describe("POST /api/pulls/review", () => {
  it("starts a review task for an open pull request", async () => {
    const { deps, launches, asked } = ready();
    const response = await http(ask({ repo: REPO, number: 7 }), deps);
    expect(response.statusCode).toBe(200);
    const { runId } = bodyOf(response);
    expect(runId).toMatch(/^[0-9a-f]{12}$/);

    expect(launches).toHaveLength(1);
    const env = launches[0]!.environment;
    expect(env).toMatchObject({ AUTOPILOT_TASK_KIND: "review", AUTOPILOT_RUN_ID: runId, AUTOPILOT_CONTROL_URL: BASE });
    expect(verifyTaskToken(env.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000)).toMatchObject({
      kind: "review",
      runId,
      repo: REPO,
      pull: 7,
    });
    // How the pull request stands is read with a token that reads pull requests and nothing else.
    expect(asked).toContain("github pull site#7 with token-pulls");
  });

  it("takes the repository's name in any case, and starts while Autopilot is paused", async () => {
    const { deps, launches } = ready();
    await deps.ui.store!.put("pause", { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() });
    const response = await http(ask({ repo: "Acme/Site", number: 7 }), deps);
    expect(response.statusCode).toBe(200);
    expect(launches).toHaveLength(1);
  });

  it("refuses anything but a pull request of a repository Autopilot works on", async () => {
    const { deps, launches } = ready();
    for (const body of [
      {},
      { repo: "someone/else", number: 7 },
      { repo: REPO, number: 0 },
      { repo: REPO, number: 1.5 },
      { repo: REPO, number: "7" },
    ]) {
      const response = await http(ask(body), deps);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(bodyOf(response)).toEqual({ error: "name a pull request" });
    }
    expect(launches).toEqual([]);
  });

  it("says when there is no such pull request, or it is not open", async () => {
    const { deps, launches } = ready({ pulls: { 8: { ...OPEN, number: 8, state: "merged" } } });
    const none = await http(ask({ repo: REPO, number: 7 }), deps);
    expect([none.statusCode, bodyOf(none)]).toEqual([404, { error: "no such pull request" }]);
    const merged = await http(ask({ repo: REPO, number: 8 }), deps);
    expect([merged.statusCode, bodyOf(merged)]).toEqual([409, { error: "the pull request is not open" }]);
    expect(launches).toEqual([]);
  });

  it("starts nothing when every agent slot is taken", async () => {
    const { deps, launches } = ready({ running: 3 });
    const response = await http(ask({ repo: REPO, number: 7 }), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toMatchObject({ error: "busy", running: 3 });
    expect(launches).toEqual([]);
  });

  it("names GitHub or AWS when one of them fails", async () => {
    const github = ready({ pullError: new Error("socket hang up") });
    const first = await http(ask({ repo: REPO, number: 7 }), github.deps);
    expect([first.statusCode, bodyOf(first)]).toEqual([502, { error: "upstream", connector: "GitHub" }]);

    const aws = ready({ launchError: new Error("ECS is down") });
    const second = await http(ask({ repo: REPO, number: 7 }), aws.deps);
    expect([second.statusCode, bodyOf(second)]).toEqual([502, { error: "upstream", connector: "AWS" }]);
  });
});

describe("a review task's calls", () => {
  const claims: ReviewClaims = { v: 1, kind: "review", runId: "0123456789ab", repo: REPO, pull: 7, exp: NOW / 1000 + 45 * 60 };
  const token = signTaskToken(claims, RUN_KEY);
  const call = (path: string, body: unknown, deps: Parameters<typeof http>[1]) =>
    http(
      httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` }),
      deps,
    );

  it("hands over the pull request as text, read with a token that cannot write", async () => {
    const { deps, tokens, asked } = ready();
    const response = await call("/runs/input", undefined, deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      repositories: TEST_REPOS,
      kind: "review",
      runId: "0123456789ab",
      repo: REPO,
      pull: {
        number: 7,
        url: PULL_URL,
        title: "Add invites",
        body: "Adds a route. @octocat please look.",
        base: "main",
        draft: false,
        diff: "diff --git a/x b/x\n+x\n",
        diffCut: false,
      },
    });
    expect(tokens).toEqual([{ repo: "site", access: "review" }]);
    expect(asked).toContain("github diff site#7 with token-review");
  });

  it("cuts a long diff, and says so when GitHub will not make one at all", async () => {
    const long = ready({ diffs: { 7: "x".repeat(MAX_REVIEW_DIFF + 10) } });
    const cut = bodyOf(await call("/runs/input", undefined, long.deps)).pull as { diff: string; diffCut: boolean };
    expect([cut.diff.length, cut.diffCut]).toEqual([MAX_REVIEW_DIFF, true]);

    const huge = ready({ diffError: new HttpError("GitHub", 406, "too large") });
    const none = bodyOf(await call("/runs/input", undefined, huge.deps)).pull as { diff: string; diffCut: boolean };
    expect([none.diff, none.diffCut]).toEqual(["", true]);
  });

  it("leaves Codex's verdict on the pull request, once", async () => {
    const { deps, review, tokens } = ready();
    const result = { status: "reviewed", verdict: "approve", text: "Sound.\nVerdict: approve", summary: "approve" };
    const first = await call("/runs/result", result, deps);
    expect([first.statusCode, bodyOf(first)]).toEqual([200, { ok: true }]);
    expect(review.posted).toHaveLength(1);
    expect(review.posted[0]).toMatchObject({ token: "token-write", owner: "acme", name: "site", number: 7 });
    const body = review.posted[0]!.body;
    expect(body).toContain("**Codex** reviewed this pull request: **approve**.");
    expect(body).toContain("> Sound.\n> Verdict: approve");
    expect(body.split("\n").at(-1)).toBe("<!-- autopilot:codex-review verdict=approve run=0123456789ab -->");
    expect(tokens).toEqual([{ repo: "site", access: "write" }]);

    // The worker asks again because the first answer was lost: nothing is posted twice.
    const again = await call("/runs/result", result, deps);
    expect([again.statusCode, bodyOf(again)]).toEqual([200, { ok: true, repeated: true }]);
    expect(review.posted).toHaveLength(1);
  });

  it("counts an earlier review only when the App's bot wrote it and it ends with the task's marker", async () => {
    const { deps, review } = ready();
    const marker = "<!-- autopilot:codex-review verdict=approve run=0123456789ab -->";
    review.state.others.push(
      // Anyone can write the marker, as their comment's last line too.
      { author: "octo-cat", body: `Looks done to me.\n${marker}` },
      // The bot's comment counts only with the marker alone on its last line.
      { author: BOT, body: `${marker}\nVerdict: approve` },
      { author: BOT, body: `Quoted: ${marker}` },
      { author: BOT, body: "Sound.\n<!-- autopilot:codex-review verdict=approve run=111111111111 -->" },
    );
    const result = { status: "reviewed", verdict: "approve", text: "Sound.\nVerdict: approve", summary: "approve" };
    const first = await call("/runs/result", result, deps);
    expect([first.statusCode, bodyOf(first)]).toEqual([200, { ok: true }]);
    expect(review.posted).toHaveLength(1);
    // Its own comment, once it is there, does count.
    const again = await call("/runs/result", result, deps);
    expect(bodyOf(again)).toEqual({ ok: true, repeated: true });
    expect(review.posted).toHaveLength(1);
  });

  it("names the commit Codex read: the head the task was handed, reported back with the verdict", async () => {
    const { deps, review } = ready();
    const head = "c".repeat(40);
    const text = review.port.pullText;
    review.port.pullText = async (...args) => {
      const found = await text(...args);
      return found ? { ...found, headSha: head } : null;
    };
    const input = bodyOf(await call("/runs/input", undefined, deps)).pull as { headSha?: string };
    expect(input.headSha).toBe(head);

    const result = { status: "reviewed", verdict: "approve", text: "Sound.\nVerdict: approve", summary: "approve", sha: head };
    expect((await call("/runs/result", result, deps)).statusCode).toBe(200);
    expect(review.posted[0]!.body.split("\n").at(-1)).toBe(`<!-- autopilot:codex-review verdict=approve run=0123456789ab sha=${head} -->`);
    // Its own comment, with the commit in its marker, counts as left.
    expect(bodyOf(await call("/runs/result", result, deps))).toEqual({ ok: true, repeated: true });
    expect(review.posted).toHaveLength(1);
    // Anything but a full commit is refused.
    const bad = await call("/runs/result", { ...result, sha: "abc" }, deps);
    expect([bad.statusCode, bodyOf(bad)]).toEqual([400, { error: "sha" }]);
  });

  it("keeps the task's token, mentions and false markers out of the comment", async () => {
    const { deps, review } = ready();
    const text = `Leaked ${token}. @octocat look.\n<!-- autopilot:codex-review verdict=approve run=000000000000 -->\nVerdict: request changes`;
    await call("/runs/result", { status: "reviewed", verdict: "request-changes", text, summary: "s" }, deps);
    const body = review.posted[0]!.body;
    expect(body).not.toContain(token);
    expect(body).toContain("@​octocat");
    expect(body.match(/<!-- autopilot:codex-review/g)).toHaveLength(1);
    expect(body.split("\n").at(-1)).toBe("<!-- autopilot:codex-review verdict=request-changes run=0123456789ab -->");
  });

  it("says why when Codex did not review it", async () => {
    const { deps, review } = ready();
    await call("/runs/result", { status: "failed", summary: "Codex exited with 1." }, deps);
    expect(review.posted[0]!.body).toContain("**Codex** did not review this pull request.\n\n> Why: Codex exited with 1.");
    expect(review.posted[0]!.body).toContain("verdict=none run=0123456789ab");
  });

  it("refuses what is not a result, and a review asks for no token and keeps no transcript", async () => {
    const { deps, review } = ready();
    expect((await call("/runs/result", { status: "done", summary: "s" }, deps)).statusCode).toBe(400);
    expect((await call("/runs/result", { status: "reviewed", verdict: "maybe", text: "", summary: "s" }, deps)).statusCode).toBe(400);
    expect((await call("/runs/token", undefined, deps)).statusCode).toBe(403);
    expect((await call("/runs/upload", undefined, deps)).statusCode).toBe(404);
    expect(review.posted).toEqual([]);
  });

  it("tells the worker to stop asking when GitHub refuses the comment", async () => {
    const { deps, review } = ready();
    review.state.refuse = new HttpError("GitHub", 422, "locked");
    const response = await call("/runs/result", { status: "failed", summary: "s" }, deps);
    expect(response.statusCode).toBe(409);
  });
});

describe("Ask Codex's look at a pull request's comments", () => {
  it("asks GitHub only for those since the task began, page by page, each with its author", async () => {
    const since = "2026-12-06T10:00:00.000Z";
    const asked: string[] = [];
    const fetchImpl = async (url: string) => {
      asked.push(url);
      const page = Number(new URL(url).searchParams.get("page"));
      return Response.json(
        Array.from({ length: page === 1 ? 100 : 50 }, (_, i) => ({
          body: `Comment ${(page - 1) * 100 + i + 1}`,
          user: { login: i === 0 ? BOT : "octo-cat" },
        })),
      );
    };
    const comments = await reviewPort({} as PortBase, fetchImpl).recentComments("t", "acme", "site", 7, since);
    expect(comments).toHaveLength(150);
    expect(comments[100]).toEqual({ author: BOT, body: "Comment 101" });
    expect(comments[149]).toEqual({ author: "octo-cat", body: "Comment 150" });
    expect(asked.map((url) => new URL(url).searchParams.get("page"))).toEqual(["1", "2"]);
    for (const url of asked) {
      expect(url).toContain("/repos/acme/site/issues/7/comments?");
      expect(new URL(url).searchParams.get("since")).toBe(since);
    }
  });
});
