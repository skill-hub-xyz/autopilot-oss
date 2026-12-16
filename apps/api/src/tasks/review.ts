import { repositories, repoFullName, type RepoTarget, type ReviewClaims } from "@autopilot/core";
import { HttpError } from "@autopilot/connectors/http";
import { json, type HttpResponse } from "../http";
import { TASK_MINUTES } from "../launch";
import type { Deps } from "../ports";
import { readSignInSeen, readUsage } from "@autopilot/core";
import { keepUsage } from "../usage-rollup";
import { keepSeen } from "../usage-status";
import { codexComment, isTaskReview, readReviewResult } from "../web/review/comment";
import type { TaskCall } from "./index";

/** The most of a diff Codex is shown. A larger one is cut, and Codex is told. */
export const MAX_REVIEW_DIFF = 200_000;

/**
 * What a review task is given: the pull request, as text. The task holds no GitHub token: the
 * diff comes to it here, and its verdict goes back to the pull request from here.
 */
export interface ReviewInput {
  kind: "review";
  runId: string;
  /** owner/name */
  repo: string;
  pull: {
    number: number;
    url: string;
    title: string;
    body: string;
    /** The branch it would merge into. */
    base: string;
    draft: boolean;
    diff: string;
    /** True when only the start of the diff is here, or GitHub would not hand it over at all. */
    diffCut: boolean;
    /**
     * Its head commit, read before the diff: the worker reports it back with the verdict, and the
     * comment names it. A push in between makes the verdict look older than it is, never newer.
     */
    headSha?: string;
  };
}

/** The calls of a review task (Ask Codex). */
export async function handleReviewTask(call: TaskCall<ReviewClaims>): Promise<HttpResponse> {
  const target = repositories().find((t) => repoFullName(t) === call.claims.repo);
  if (!target) return json(403, { error: "unknown repository" });
  switch (call.route) {
    case "/runs/input":
      return await reviewInput(call.claims, target, call.deps);
    case "/runs/result":
      return await reviewResult(call, target);
    case "/runs/token":
      return json(403, { error: "a review needs no GitHub token" });
    case "/runs/upload":
      return json(404, { error: "a review keeps no transcript" });
  }
}

async function repoToken(deps: Deps, target: RepoTarget, access: "review" | "write"): Promise<string | null> {
  const app = await deps.githubApp();
  const installation = await app.repoInstallationId(target.owner, target.name);
  if (installation === null) return null;
  return (await app.createRepoToken(installation, target.name, access)).token;
}

async function reviewInput(claims: ReviewClaims, target: RepoTarget, deps: Deps): Promise<HttpResponse> {
  const token = await repoToken(deps, target, "review");
  if (!token) return json(409, { error: "the GitHub App is not installed" });
  const text = await deps.ui.review.pullText(token, target.owner, target.name, claims.pull);
  if (!text) return json(404, { error: "no such pull request" });
  let diff = "";
  let cut = false;
  try {
    const got = await deps.repo(token, target.owner, target.name).pullDiff(claims.pull);
    if (got === null) return json(404, { error: "no such pull request" });
    diff = got;
  } catch (error) {
    // GitHub will not make a diff past its own size limit. Codex is then told so.
    if (!(error instanceof HttpError && error.status === 406)) throw error;
    cut = true;
  }
  if (diff.length > MAX_REVIEW_DIFF) {
    diff = diff.slice(0, MAX_REVIEW_DIFF);
    cut = true;
  }
  const input: ReviewInput = {
    kind: "review",
    runId: claims.runId,
    repo: repoFullName(target),
    pull: {
      number: claims.pull,
      url: `https://github.com/${target.owner}/${target.name}/pull/${claims.pull}`,
      title: text.title,
      body: text.body,
      base: text.base,
      draft: text.draft,
      diff,
      diffCut: cut,
      ...(text.headSha ? { headSha: text.headSha } : {}),
    },
  };
  return json(200, input);
}

/**
 * Codex's verdict, left on the pull request as a comment: one per task. A worker that reports
 * twice (its first answer was lost) finds its comment there, written by the App's own bot and
 * ending with the task's marker, and is told it went through.
 */
async function reviewResult(call: TaskCall<ReviewClaims>, target: RepoTarget): Promise<HttpResponse> {
  const { claims, deps } = call;
  const result = readReviewResult(call.body);
  if (typeof result === "string") return json(400, { error: result });
  // What Codex used, added up for Runners once per task: a record that does not read is left out.
  const used = (readUsage((call.body as { usage?: unknown } | null)?.usage) ?? []).filter((one) => one.company === "openai");
  // Ask Codex reviews a pull request of no ticket: cut by its repository.
  if (used.length > 0) await keepUsage(deps, claims.runId, used, { ticket: null, repo: claims.repo, waits: [] });
  // Codex's key in use, as the worker saw it.
  const seen = readSignInSeen((call.body as { signIn?: unknown } | null)?.signIn);
  if (seen.openai) await keepSeen(deps, { openai: seen.openai });
  const token = await repoToken(deps, target, "write");
  if (!token) return json(409, { error: "the GitHub App is not installed" });

  // The task's token was made when it started; nothing it wrote can be older than that.
  const startedAt = (claims.exp - (TASK_MINUTES.review + 30) * 60) * 1000;
  const since = new Date(startedAt - 10 * 60_000).toISOString();
  const { review } = deps.ui;
  const bot = `${(await (await deps.githubApp()).describe()).slug}[bot]`;
  try {
    const earlier = await review.recentComments(token, target.owner, target.name, claims.pull, since);
    if (earlier.some((comment) => isTaskReview(comment, bot, claims.runId))) {
      return json(200, { ok: true, repeated: true });
    }
    await review.comment(token, target.owner, target.name, claims.pull, codexComment(result, claims.runId, [call.token]));
  } catch (error) {
    // A refusal will be the same next time: the worker is told no and stops asking.
    if (error instanceof HttpError && error.status < 500 && error.status !== 429) {
      return json(409, { error: `GitHub refused the comment (${error.status})` });
    }
    throw error;
  }
  deps.recent.note("review", `Codex's review of ${claims.repo}#${claims.pull}: ${result.status === "reviewed" ? result.verdict : "did not run"}`);
  return json(200, { ok: true });
}
