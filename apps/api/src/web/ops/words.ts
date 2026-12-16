import {
  repositories,
  cleanKeepingColour,
  cleanTail,
  plainText,
  redact,
  repoByKey,
  repoOfKind,
  withoutCutKey,
  type CiStatus,
  type RepoKey,
  type RepoKind,
  type RepoTarget,
} from "@autopilot/core";
import type { WorkflowRun } from "@autopilot/connectors/github-actions";

/**
 * What Runners, Releases and Environments say about what they read, worked out by rules.
 * No model is asked: the same input gives the same words every time.
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** The branch each repository ships from. */
export const MAIN_BRANCH = "main";

export const targetOf = (repo: RepoKey): RepoTarget => repoByKey(repo)!;

/**
 * The repository Releases and Environments show for a part of production: the first of its kind
 * in Settings, Repositories. Null when there is none of that kind.
 */
export const keyOfKind = (kind: RepoKind): RepoKey | null => repoOfKind(kind)?.key ?? null;

/** Each repository's own name, such as api, for the screens to show. */
export const repoNames = (): Record<RepoKey, string> =>
  Object.fromEntries(repositories().map((target) => [target.key, target.name])) as Record<RepoKey, string>;

/** The repository an owner/name names, if it is one of Autopilot's. */
export function repoOfName(fullName: string): RepoKey | null {
  const lower = fullName.toLowerCase();
  return repositories().find((t) => `${t.owner}/${t.name}`.toLowerCase() === lower)?.key ?? null;
}

/** The repository of a pull request's address, if it is one of Autopilot's. */
export function repoOfPullUrl(url: string | null | undefined): RepoKey | null {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(url ?? "");
  return match ? repoOfName(match[1]!) : null;
}

/** An Actions run's id on the screen: "gh-web-123456789". */
export const runnerIdOf = (repo: RepoKey, runId: number) => `gh-${repo}-${runId}`;

export function parseRunnerId(id: unknown): { repo: RepoKey; runId: number } | null {
  if (typeof id !== "string") return null;
  const match = /^gh-([a-z][a-z0-9-]{0,23})-([1-9]\d{0,19})$/.exec(id);
  // Only a repository Autopilot works on now.
  if (!match || !repoByKey(match[1])) return null;
  const runId = Number(match[2]);
  return Number.isSafeInteger(runId) ? { repo: match[1] as RepoKey, runId } : null;
}

/** Conclusions that mean the code failed. */
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const WAITING = new Set(["queued", "waiting", "requested", "pending"]);

/** How a run or a job stands, from GitHub's status and conclusion. */
export function ciStatusOf(status: string, conclusion: string | null): CiStatus {
  if (status === "in_progress") return "running";
  if (WAITING.has(status)) return "queued";
  if (status !== "completed") return "unknown";
  if (conclusion === "success") return "passed";
  if (conclusion !== null && FAILED.has(conclusion)) return "failed";
  if (conclusion === "cancelled") return "cancelled";
  if (conclusion === "skipped" || conclusion === "neutral") return "skipped";
  return "unknown";
}

export const isFailure = (conclusion: string | null) => conclusion !== null && FAILED.has(conclusion);

const fileOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** "test.yml · Test": the workflow's file, then its name when that says more. */
export function runTitle(run: Pick<WorkflowRun, "path" | "name">): string {
  const file = fileOf(run.path);
  const name = run.name.trim();
  if (!file) return name || "Workflow";
  if (!name || name === run.path || name === file) return file;
  return `${file} · ${name}`;
}

/** "Test": what Runners calls a run, its workflow's name. A workflow without one goes by its file. */
export function workflowTitle(run: Pick<WorkflowRun, "path" | "name">): string {
  const name = run.name.trim();
  // GitHub names a workflow that has no name of its own by its path.
  if (name && name !== run.path) return name;
  return fileOf(run.path) || "Workflow";
}

/** What started a run, in a few words. */
export function triggerOf(run: Pick<WorkflowRun, "event" | "branch">): string {
  switch (run.event) {
    case "push":
      return run.branch ? `push to ${run.branch}` : "push";
    case "pull_request":
    case "pull_request_target":
      return "pull request";
    case "workflow_dispatch":
      return "manual";
    case "schedule":
      return "schedule";
    case "workflow_run":
      return "after another workflow";
    default:
      return run.event.replace(/_/g, " ") || "unknown";
  }
}

export const isPullRequestRun = (run: Pick<WorkflowRun, "event">) =>
  run.event === "pull_request" || run.event === "pull_request_target";

/** A commit as the screens show it: its first 7 hex digits. Null for anything that is not a commit. */
export function shortSha(sha: string | null | undefined): string | null {
  return sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 7).toLowerCase() : null;
}

export function commitUrl(repo: RepoKey | null, sha: string | null | undefined): string | null {
  if (!sha || !/^[0-9a-f]{7,64}$/i.test(sha)) return null;
  // No repository of that kind, or one Settings no longer lists: no address to give.
  const target = repo === null ? undefined : repoByKey(repo);
  if (!target) return null;
  return `https://github.com/${target.owner}/${target.name}/commit/${sha.toLowerCase()}`;
}

/** Whether two commits are the same, when either may be cut short. */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || a.length < 7 || b.length < 7) return false;
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x.startsWith(y) || y.startsWith(x);
}

/** The commit an image tag such as "gateway-service-abc1234-1732493542" was built from. */
export function commitOfTag(tag: string): string | null {
  const match = /^[a-z][a-z0-9-]*?-([0-9a-f]{7,40})-\d{1,12}$/.exec(tag);
  return match ? match[1]! : null;
}

/**
 * The tickets a pull request names in its title or branch, such as ENG-611 in
 * "autopilot/eng-611-project-hub" or "Part of ENG-587: refund gate". Only the team's own.
 */
export function ticketKeysIn(texts: readonly string[], teamKey: string): string[] {
  const team = teamKey.toUpperCase();
  const found = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,6})(?![0-9])/g)) {
      if (match[1]!.toUpperCase() === team) found.add(`${team}-${Number(match[2])}`);
    }
  }
  return [...found];
}

/** The longest summary kept for a release note. */
export const NOTES_CHARS = 400;

/**
 * Markdown as plain words: links keep their text, marks and code fences go. An underscore
 * marks emphasis only at a word's edge, so snake_case keeps its own. Given masked text only:
 * taking marks out of a credential could hide it from the masking.
 */
function plain(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*`~]+/g, "")
    .replace(/(^|[^\p{L}\p{N}_])_+(?=[\p{L}\p{N}])/gu, "$1")
    .replace(/([\p{L}\p{N}])_+(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A pull request's own summary, as plain words, for its release note. No model writes it.
 * Autopilot's pull requests start with "## Summary"; a person's start with what they did.
 * So: the text under a heading named Summary, or else the first paragraph that is not a
 * heading. Null when there is nothing to say.
 */
export function summaryOf(body: string | null | undefined): string | null {
  if (!body) return null;
  // Masked first, while every credential is whole; once more at the end, for one that
  // markdown's marks had split.
  const text = redact(body).replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const heading = lines.findIndex((line) => /^#{1,6}\s*summary\b/i.test(line.trim()));
  let chosen: string;
  if (heading !== -1) {
    const rest = lines.slice(heading + 1);
    const end = rest.findIndex((line) => /^#{1,6}\s/.test(line.trim()));
    chosen = (end === -1 ? rest : rest.slice(0, end)).join("\n");
  } else {
    const paragraphs = text
      .replace(/<!--[\s\S]*?-->/g, "")
      .split(/\n\s*\n/)
      .map((part) => part.trim())
      .filter((part) => part !== "" && !/^#{1,6}\s/.test(part) && !/^[-=_*]{3,}$/.test(part));
    chosen = paragraphs[0] ?? "";
  }
  const words = redact(plain(chosen));
  if (words === "" || /^\(none given\)$/i.test(words)) return null;
  if (words.length <= NOTES_CHARS) return words;
  const cut = words.slice(0, NOTES_CHARS);
  const gap = cut.lastIndexOf(" ");
  return `${gap > NOTES_CHARS / 2 ? cut.slice(0, gap) : cut}…`;
}

/** The most of a job's log shown, in lines and in characters. */
export const LOG_LINES = 40;
export const LOG_CHARS = 4_000;
/**
 * How much of a log is cleaned before anything is cut from it: all GitHub sends, which is at
 * most the last 256 KB of the log.
 */
export const LOG_CLEAN_CHARS = 256_000;

const LOG_TIME = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

/** How many characters lines show, colour codes left out, with a line break between each two. */
const shownChars = (lines: readonly string[]) =>
  lines.reduce((sum, line) => sum + plainText(line).length, 0) + Math.max(0, lines.length - 1);

/**
 * The end of a failed job's log, as a person wants to read it: the lines up to GitHub's last
 * error mark, without the time at the start of each line, credentials removed. Its colour codes
 * stay, and no other control sequence (ansi.ts): the page shows them as colour.
 *
 * It is cleaned before anything is cut, so that no cut leaves part of a credential that the
 * masking no longer knows. What GitHub sent may itself be the end of a longer log, which may
 * begin inside a private key: what is left of the key goes first. Each line is then cleaned
 * again with its colour codes taken out, for a credential the codes split; such a line loses
 * its colour.
 */
export function logTail(log: string | null): string | null {
  if (log === null) return null;
  const cleaned = cleanTail(withoutCutKey(log.replace(/\r\n?/g, "\n")), LOG_CLEAN_CHARS);
  const lines = cleaned.split("\n").map((line) => line.replace(LOG_TIME, ""));
  let end = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.includes("##[error]")) {
      end = i + 1;
      break;
    }
  }
  const shown = lines
    .slice(Math.max(0, end - LOG_LINES), end)
    .filter((line) => !line.startsWith("##[endgroup]"))
    .map((line) =>
      cleanKeepingColour(line.replace(/^##\[group\]/, "").replace(/##\[error\]/g, "Error: "), (plain) => redact(plain)),
    );
  // Only now cut to size: whole lines first.
  while (shown.length > 1 && shownChars(shown) > LOG_CHARS) shown.shift();
  const text = shown.join("\n").trim();
  if (plainText(text).trim() === "") return null;
  if (shownChars(shown) <= LOG_CHARS) return text;
  // One line is left, longer than all there is room for. It loses its colour, so that no code is cut in two.
  const plain = plainText(text);
  return `…${plain.slice(plain.length - (LOG_CHARS - 1))}`;
}
