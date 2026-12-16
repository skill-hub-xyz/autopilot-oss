import { cleanTail, isRecord } from "@autopilot/core";

export type CodexVerdict = "approve" | "request-changes" | "none";
const VERDICTS: readonly CodexVerdict[] = ["approve", "request-changes", "none"];

/** What a review task reports when it ends. */
export interface ReviewResult {
  status: "reviewed" | "failed";
  verdict: CodexVerdict;
  /** What Codex wrote. Empty when it did not run. */
  text: string;
  /** One or two sentences: how it went, or why it did not run. */
  summary: string;
  /** The commit Codex read: the pull request's head when the task was handed it. Left out by an older worker. */
  sha?: string;
}

const SHA = /^[0-9a-f]{40}$/;

/** The review task's result, checked field by field, or what is wrong with it. */
export function readReviewResult(value: unknown): ReviewResult | string {
  if (!isRecord(value)) return "the result is not an object";
  if (value.status !== "reviewed" && value.status !== "failed") return "status";
  if (typeof value.summary !== "string" || value.summary.length > 10_000) return "summary";
  if (value.status === "failed") return { status: "failed", verdict: "none", text: "", summary: value.summary };
  if (!VERDICTS.includes(value.verdict as CodexVerdict)) return "verdict";
  if (typeof value.text !== "string" || value.text.length > 50_000) return "text";
  if (value.sha !== undefined && (typeof value.sha !== "string" || !SHA.test(value.sha))) return "sha";
  return {
    status: "reviewed",
    verdict: value.verdict as CodexVerdict,
    text: value.text,
    summary: value.summary,
    ...(typeof value.sha === "string" ? { sha: value.sha } : {}),
  };
}

/**
 * The hidden last line of every comment that carries Codex's review of a pull request, from a
 * run or from "Ask Codex", with the commit Codex read when it is known. The web app reads the
 * newest one for a pull request's Review, and marks it when the pull request has moved on since.
 * The worker writes the same line for a run's own review: see apps/worker/src/codex.ts.
 */
export function reviewMarker(verdict: CodexVerdict, runId: string, sha?: string): string {
  const read = sha !== undefined && SHA.test(sha) ? ` sha=${sha}` : "";
  return `<!-- autopilot:codex-review verdict=${verdict} run=${/^[0-9a-f]{12}$/.test(runId) ? runId : "none"}${read} -->`;
}

/**
 * Whether a comment is the review this task left already. Anyone can write a comment with the
 * marker in it, so it counts only when the GitHub App's own bot wrote it (`bot`, its login) and
 * this task's marker is its last line, exactly.
 */
export function isTaskReview(comment: { author: string; body: string }, bot: string, runId: string): boolean {
  if (comment.author !== bot || !/^[0-9a-f]{12}$/.test(runId)) return false;
  const last = comment.body.replace(/\r\n?/g, "\n").trimEnd().split("\n").at(-1);
  const mark = /^<!-- autopilot:codex-review verdict=(approve|request-changes|none) run=([0-9a-f]{12})(?: sha=[0-9a-f]{40})? -->$/.exec(last ?? "");
  return mark !== null && mark[2] === runId;
}

/**
 * Codex's review as a comment on the pull request. What Codex wrote read the pull request, so
 * it is untrusted: the task's own token is taken out, no mention notifies anyone, and nothing
 * in it can pass for the marker.
 */
export function codexComment(result: ReviewResult, runId: string, secrets: readonly string[]): string {
  const quiet = (text: string, max: number) =>
    cleanTail(text, max, secrets)
      .replace(/@(?=[A-Za-z0-9])/g, "@​")
      .replace(/<!--/g, "<​!--")
      .replace(/-->/g, "--​>")
      .trim();
  const quote = (text: string) =>
    text
      .split("\n")
      .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
      .join("\n");
  const reviewed = result.status === "reviewed";
  const lead = !reviewed
    ? "**Codex** did not review this pull request."
    : result.verdict === "approve"
      ? "**Codex** reviewed this pull request: **approve**."
      : result.verdict === "request-changes"
        ? "**Codex** reviewed this pull request: **request changes**."
        : "**Codex** reviewed this pull request and gave no verdict.";
  const body = reviewed ? quiet(result.text, 3_000) : `Why: ${quiet(result.summary, 500)}`;
  return [
    lead,
    "",
    quote(body || "(nothing said)"),
    "",
    "<sub>Asked for in Autopilot. Codex read the diff alone, not the rest of the repository. Its review informs and does not block.</sub>",
    reviewMarker(reviewed ? result.verdict : "none", runId, reviewed ? result.sha : undefined),
  ].join("\n");
}
