import {
  repositories,
  type CheckState,
  type CodexVerdict,
  type RepoKey,
  type RepoTarget,
  type ReviewState,
  type Reviewer,
} from "@autopilot/core";
import type {
  CheckSet,
  CommitEntry,
  ListedPull,
  OpenPull,
  PullDetail,
  PullInfo,
  PullsReader,
  SuiteSet,
} from "@autopilot/connectors/github-pulls";
import type { PullState } from "@autopilot/connectors/github";
import type { Deps } from "../../ports";
import { keptRepoToken } from "../../repo-tokens";
import { sinceChange } from "../../stamp";
import { ownNameOf, type OwnPull } from "./own-pulls";

/**
 * What GitHub says about pull requests, their checks and commits, read through the development
 * port and kept for a short while: Home, Development and Feature detail all ask, and a page
 * that is open asks again every minute. When a refresh fails, the last answer is given with
 * the time it came and marked stale; only what never answered is missing.
 */

/** How long a repository's open pull requests are reused. */
export const OPEN_TTL_MS = 30_000;
/** How long one pull request in full is reused. */
export const DETAIL_TTL_MS = 15_000;
/** How long a repository's newest commits are reused. */
export const COMMITS_TTL_MS = 60_000;
/** How long one commit's checks are reused: finished ones a little longer than ones still going. */
export const CHECKS_DONE_TTL_MS = 2 * 60_000;
export const CHECKS_GOING_TTL_MS = 20_000;
/** After a failed refresh, how long the last answer is given before GitHub is asked again. */
export const RETRY_MS = 15_000;

export interface Kept<T> {
  /** When GitHub gave it, in ms: the oldest of the reads behind it. */
  at: number;
  value: T;
  /** The last refresh failed: this is the answer from `at`. */
  stale?: true;
}

/**
 * A pull request's checks may be GitHub's last answer, kept from before, because it did not
 * answer just now: then they are not fully known, whatever they said.
 */
export interface MaybeStale {
  checksStale?: true;
}
export type OpenPullFacts = OpenPull & MaybeStale;
export type PullDetailFacts = PullDetail & MaybeStale;

interface Entry<T> extends Kept<T> {
  /** When it was read: how long it is reused counts from here, not from `at`. */
  readAt: number;
  /** After a failure, not asked again before this. */
  retryAt?: number;
}

interface Memory {
  open: Map<string, Entry<{ pulls: OpenPullFacts[]; more: boolean }>>;
  details: Map<string, Entry<PullDetailFacts | null>>;
  commits: Map<string, Entry<CommitEntry[]>>;
  checks: Map<string, Entry<CheckSet>>;
  login?: string;
}

const memories = new WeakMap<Deps, Memory>();

function memoryOf(deps: Deps): Memory {
  let memory = memories.get(deps);
  if (!memory) {
    memory = { open: new Map(), details: new Map(), commits: new Map(), checks: new Map() };
    memories.set(deps, memory);
  }
  return memory;
}

/** Forgets what was read about one pull request, and its repository's list, after a change. */
export function forgetPull(deps: Deps, owner: string, name: string, number: number): void {
  const memory = memoryOf(deps);
  memory.details.delete(`${owner}/${name}#${number}`.toLowerCase());
  memory.open.delete(`${owner}/${name}`.toLowerCase());
}

/**
 * A kept answer while it is young enough, else a fresh one. When the refresh fails, the last
 * answer with its own time and the stale mark, and GitHub is left alone for a moment; with
 * no last answer, the failure.
 *
 * An answer from before something changed is not young enough, whatever its age (stamp.ts): a
 * run opened a pull request, a person merged one. Unless `whatever`: a commit's checks change
 * when its checks end, which nothing tells this function, so they keep to their time alone.
 */
async function kept<T>(
  deps: Deps,
  map: Map<string, Entry<T>>,
  key: string,
  ttl: number | ((value: T) => number),
  read: () => Promise<{ value: T; at?: number }>,
  whatever = false,
): Promise<Kept<T>> {
  const held = map.get(key);
  const now = deps.now();
  const young =
    held !== undefined &&
    (whatever || sinceChange(deps, held.readAt)) &&
    now - held.readAt < (typeof ttl === "number" ? ttl : ttl(held.value));
  if (held && (young || now < (held.retryAt ?? 0))) return held;
  try {
    const fresh = await read();
    const entry: Entry<T> = { at: Math.min(now, fresh.at ?? now), readAt: now, value: fresh.value };
    map.set(key, entry);
    return entry;
  } catch (error) {
    if (!held) throw error;
    const stale: Entry<T> = { ...held, stale: true, retryAt: now + RETRY_MS };
    map.set(key, stale);
    return stale;
  }
}

/** The reader for one repository, with the control function's kept token for each kind of call. */
export function readerOf(deps: Deps, owner: string, name: string): PullsReader {
  return deps.ui.development.github(owner, name, (kind) => keptRepoToken(deps, owner, name, kind));
}

const finished = (checks: CheckSet) => checks.complete && (checks.word === "passed" || checks.word === "failed");

/** Every check run and commit status on one commit of a repository. */
export async function checkSetOf(
  deps: Deps,
  target: Pick<RepoTarget, "owner" | "name">,
  sha: string,
): Promise<Kept<CheckSet>> {
  const key = `${target.owner}/${target.name}@${sha}`.toLowerCase();
  return kept(
    deps,
    memoryOf(deps).checks,
    key,
    (checks) => (finished(checks) ? CHECKS_DONE_TTL_MS : CHECKS_GOING_TTL_MS),
    async () => ({ value: await readerOf(deps, target.owner, target.name).checks(sha) }),
    true,
  );
}

/** At most this many questions to GitHub at once. */
const AT_ONCE = 6;

async function inTurns<T, U>(items: readonly T[], each: (item: T) => Promise<U>): Promise<U[]> {
  const done: U[] = [];
  for (let i = 0; i < items.length; i += AT_ONCE) done.push(...(await Promise.all(items.slice(i, i + AT_ONCE).map(each))));
  return done;
}

const staleMark = (stale: boolean | undefined): MaybeStale => (stale ? { checksStale: true } : {});

/**
 * One repository's open pull requests with their checks, the most recently changed first.
 * Its time is the oldest of the reads behind it: the list's, or a commit's checks kept from
 * before. Checks GitHub did not give again are marked so.
 */
export async function openPullsOf(
  deps: Deps,
  target: Pick<RepoTarget, "owner" | "name">,
): Promise<Kept<{ pulls: OpenPullFacts[]; more: boolean }>> {
  const key = `${target.owner}/${target.name}`.toLowerCase();
  return kept(deps, memoryOf(deps).open, key, OPEN_TTL_MS, async () => {
    const listed = await readerOf(deps, target.owner, target.name).openPulls();
    let at = deps.now();
    const pulls = await inTurns(listed.pulls, async (pull: ListedPull): Promise<OpenPullFacts> => {
      const checks = await checkSetOf(deps, target, pull.headSha);
      at = Math.min(at, checks.at);
      return { ...pull, checks: checks.value.word, ...staleMark(checks.stale) };
    });
    return { value: { pulls, more: listed.more }, at };
  });
}

/**
 * Each pull request of a list, marked as not fully known when the list itself is GitHub's last
 * answer from before.
 */
export function pullsIn(list: Kept<{ pulls: OpenPullFacts[] }>): OpenPullFacts[] {
  return list.stale ? list.value.pulls.map((pull) => ({ ...pull, checksStale: true as const })) : list.value.pulls;
}

/**
 * One pull request in full, with its checks. Null when GitHub has none with that number.
 * Checks GitHub did not give again are marked so, and so is all of it when the pull request was
 * not read again.
 */
export async function pullDetailOf(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
): Promise<Kept<PullDetailFacts | null>> {
  const key = `${owner}/${name}#${number}`.toLowerCase();
  const found = await kept(deps, memoryOf(deps).details, key, DETAIL_TTL_MS, async () => {
    const info = await readerOf(deps, owner, name).pull(number);
    if (!info) return { value: null };
    const checks = await checkSetOf(deps, { owner, name }, info.headSha);
    return {
      value: {
        ...info,
        checks: checks.value.word,
        checkList: checks.value.list,
        checksComplete: checks.value.complete,
        ...staleMark(checks.stale),
      },
      at: checks.at,
    };
  });
  return found.stale && found.value ? { ...found, value: { ...found.value, checksStale: true } } : found;
}

/** A pull request as a merge reads it, with what only a merge looks at. */
export interface FreshPull extends PullDetail {
  /** When its head commit was committed, as the commit says. Null when GitHub did not say. */
  committedAt: string | null;
  /** GitHub Actions' runs on its head commit. Null when they were not asked about. */
  suites: SuiteSet | null;
}

/**
 * One pull request as GitHub has it this moment, with its checks and when its head commit was
 * made, and with `withSuites`, GitHub Actions' runs on that commit: nothing kept is used. What a
 * merge is decided on.
 */
export async function freshPull(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  withSuites = false,
): Promise<FreshPull | null> {
  const reader = readerOf(deps, owner, name);
  const info = await reader.pull(number);
  if (!info) return null;
  const [checks, commit, suites] = await Promise.all([
    reader.checks(info.headSha),
    reader.commit(info.headSha),
    withSuites ? reader.suites(info.headSha) : null,
  ]);
  return {
    ...info,
    checks: checks.word,
    checkList: checks.list,
    checksComplete: checks.complete,
    committedAt: commit?.at || null,
    suites,
  };
}

/** Where a pull request stands, as GitHub has it this moment. Null when GitHub has none with that number. */
export async function freshState(deps: Deps, owner: string, name: string, number: number): Promise<PullState | null> {
  const info = await readerOf(deps, owner, name).pull(number);
  return info ? stateOf(info) : null;
}

/** A pull request's state, as Home reads it. */
export const stateOf = (pull: Pick<PullInfo, "number" | "url" | "state" | "mergedAt" | "closedAt" | "mergedBy">): PullState => ({
  number: pull.number,
  url: pull.url,
  state: pull.state,
  endedAt: pull.state === "merged" ? pull.mergedAt : pull.state === "closed" ? pull.closedAt : null,
  mergedBy: pull.mergedBy,
});

/** One repository's newest commits on its default branch. */
export async function commitsOf(
  deps: Deps,
  target: Pick<RepoTarget, "owner" | "name">,
  howMany: number,
): Promise<Kept<CommitEntry[]>> {
  const key = `${target.owner}/${target.name}`.toLowerCase();
  return kept(deps, memoryOf(deps).commits, key, COMMITS_TTL_MS, async () => ({
    value: await readerOf(deps, target.owner, target.name).commits(howMany),
  }));
}

/** The App's account, asked once for each copy of the function. Null when GitHub did not say. */
export async function appLoginOf(deps: Deps): Promise<string | null> {
  const memory = memoryOf(deps);
  if (memory.login) return memory.login;
  try {
    const slug = (await (await deps.githubApp()).describe()).slug;
    if (!slug) return null;
    memory.login = slug;
    return slug;
  } catch {
    return null;
  }
}

/**
 * A token for one merge in one repository, made when it is needed and not kept: the App's own,
 * for an install that keeps no one's GitHub permission (as-person.ts).
 */
export async function mergeToken(deps: Deps, owner: string, name: string): Promise<string> {
  const app = await deps.githubApp();
  const installation = await app.repoInstallationId(owner, name);
  if (installation === null) throw new Error(`The GitHub App is not installed on ${name}`);
  return (await app.createRepoToken(installation, name, "write")).token;
}

const names = (pull: PullDetail, state: CheckState) =>
  pull.checkList
    .filter((check) => check.state === state)
    .map((check) => check.name)
    .slice(0, 3)
    .join(", ");

/** How long after its last commit a pull request's checks may still be starting. */
export const CHECKS_START_MS = 2 * 60_000;

/**
 * What only a merge looks at, after mergeBlock: whether every check there is to come has been
 * reported. GitHub makes a job's check run only once the job is queued, and a workflow's run a
 * moment after the push. So unless the repository's workflows are known not to run on changes,
 * every one of GitHub Actions' runs on the head commit must have finished and passed. And in any
 * repository the head commit must be two minutes old: its committer's time is Autopilot's
 * worker's own, as only Autopilot's pull requests are merged here. Null when the merge may go.
 */
export function reportedBlock(
  pull: FreshPull,
  workflowsOnChanges: boolean | null,
  nowMs: number,
  /** How many failed checks the person merges past: each failed workflow holds one of them at least. */
  pastFailed = 0,
): string | null {
  if (workflowsOnChanges !== false) {
    if (!pull.suites) return "Autopilot could not read the workflow runs on it.";
    if (!pull.suites.complete) return "GitHub has more checks on it than Autopilot reads: merge it on GitHub.";
    if (pull.suites.failed > pastFailed) return "A workflow on it did not pass.";
    if (pull.suites.running > 0) return "Checks are still running: a workflow on it has not finished.";
  }
  const committed = Date.parse(pull.committedAt ?? "");
  if (Number.isNaN(committed)) return "Autopilot could not tell when its last commit was made.";
  if (nowMs - committed < CHECKS_START_MS) {
    return "Its checks may still be starting: the last commit is under 2 minutes old.";
  }
  return null;
}

/** What the person's merge said, beyond the pull request: the commit seen, and no checks seen. */
export interface MergeAsked {
  /** The head commit the page showed. Left out only for what a page shows, before any merge. */
  sha?: string;
  /** The page told the person that no checks ran on it, and the merge was asked anyway. */
  noChecks?: boolean;
  /**
   * The checks the page showed as failed, by their ids, which the person merges past. Each that
   * has failed must be one of them, and nothing may still be running.
   */
  failedCheckIds?: readonly string[];
}

/** The names of the checks that failed on a pull request, each once: for showing. */
export const failedNames = (pull: PullDetail): string[] => [
  ...new Set(pull.checkList.filter((check) => check.state === "failed").map((check) => check.name)),
];

/** The ids of the checks that failed on a pull request: what a merge past them names. */
export const failedIds = (pull: PullDetail): string[] =>
  pull.checkList.flatMap((check) => (check.state === "failed" && check.id !== undefined ? [check.id] : []));

/**
 * Whether a check failed on a pull request that is not among the ids the person merges past:
 * one without an id cannot be named, so it is never among them.
 */
export const failedUnseen = (pull: PullDetail, past: readonly string[] = []): boolean =>
  pull.checkList.some((check) => check.state === "failed" && (check.id === undefined || !past.includes(check.id)));

/**
 * Why a pull request may not be merged from Autopilot now, in a few words; null when it may.
 * It has to be open, not a draft, one of Autopilot's own (byAutopilot), at the commit the person
 * saw, and every check run and commit status has to have passed. In a repository whose
 * workflows run on pushes or pull requests, a pull request with no checks has them still to
 * come. Elsewhere it may be merged without any, once the person was told so. Codex's word is
 * shown, not required: the person's click is the approval.
 */
export function mergeBlock(
  pull: PullDetailFacts | null,
  own: Own,
  workflowsOnChanges: boolean | null,
  asked: MergeAsked = {},
): string | null {
  if (!pull) return "GitHub has no such pull request.";
  if (pull.state === "merged") return "It is merged already.";
  if (pull.state === "closed") return "It is closed.";
  if (pull.draft) return "It is a draft.";
  if (!byAutopilot(pull, own)) {
    return own.app === null ? "Autopilot could not tell its own pull requests apart just now." : "Autopilot did not open it: merge it on GitHub.";
  }
  if (asked.sha !== undefined && pull.headSha !== asked.sha) {
    return "It changed since this page read it. Look again before merging.";
  }
  if (pull.checksStale) return "Its checks are not known just now: GitHub did not answer.";
  if (!pull.checksComplete) return "GitHub has more checks on it than Autopilot reads: merge it on GitHub.";
  if (pull.checks === "failed") {
    // Merged past only what the person saw fail, and only once nothing else is still to report.
    // A check that failed since, even one of the same name, is not among them: the page is old.
    const past = asked.failedCheckIds ?? [];
    if (failedUnseen(pull, past)) {
      return past.length > 0 ? "It changed since this page read it. Look again before merging." : `A check failed: ${names(pull, "failed")}.`;
    }
    if (pull.checkList.some((check) => check.state === "running")) return `Checks are still running: ${names(pull, "running")}.`;
    return null;
  }
  if (pull.checks === "running") return `Checks are still running: ${names(pull, "running")}.`;
  if (pull.checks === "none") {
    if (workflowsOnChanges === true) return "Its checks have not reported yet.";
    if (workflowsOnChanges === null) {
      return "GitHub shows no checks on it, and Autopilot cannot tell whether the repository runs any.";
    }
    if (!asked.noChecks) return "No checks ran on it, and the merge did not say it was meant without them.";
  }
  return null;
}

/** The repository a pull request of one of Autopilot's repositories is in, by owner/name. */
export function targetOf(fullName: string): RepoTarget | undefined {
  const lower = fullName.toLowerCase();
  return repositories().find((target) => `${target.owner}/${target.name}`.toLowerCase() === lower);
}

export function targetByKey(key: RepoKey): RepoTarget {
  return repositories().find((target) => target.key === key)!;
}

/**
 * What tells Autopilot's own pull requests apart (own-pulls.ts, ownOf): the App's own account,
 * null when GitHub did not say, and the records of the pull requests asked about, by
 * "owner/name#number" in lower case.
 */
export interface Own {
  app: string | null;
  records: ReadonlyMap<string, OwnPull>;
}

/** Only the App's account: for what has no records to look at. */
export const appOnly = (app: string | null): Own => ({ app, records: new Map() });

/**
 * Whether it is one of Autopilot's own: it has the record Autopilot wrote as it opened it
 * (own-pulls.ts), or, opened before there were records, its author is the App's own account.
 * Without either, it counts as a person's: the name of a branch, its author's name or its text
 * prove nothing, and a pull request a person opened by hand is never Autopilot's.
 */
export function byAutopilot(pull: Pick<OpenPull, "author" | "url">, own: Own): boolean {
  const id = ownNameOf(pull.url);
  if (id !== null && own.records.has(id)) return true;
  if (own.app === null || !pull.author?.bot) return false;
  return pull.author.login.toLowerCase() === own.app.toLowerCase();
}

/**
 * The last line of Codex's review comment, as Autopilot writes it. Since 2026-12-11 it names the
 * commit Codex read (`sha=`); one left before does not, and that commit is not known.
 */
const CODEX_MARK = /<!--\s*autopilot:codex-review verdict=(approve|request-changes|none) run=([0-9a-f]{12})(?: sha=([0-9a-f]{40}))?\s*-->\s*$/;

/**
 * The line Autopilot's worker ends the pull request's "Review by Codex" section with, exactly as
 * it writes it. Any other last line is no verdict.
 */
const VERDICT_LINES = new Map<string, "approve" | "request_changes">([
  ["Verdict: approve", "approve"],
  ["Verdict: request changes", "request_changes"],
]);

const cut = (text: string, max: number) => {
  const clean = text.replace(/\r\n?/g, "\n").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

/**
 * Codex's newest review of a pull request, from a comment of Autopilot's own account, with its
 * mark as the last line. Without one, the check Autopilot wrote into a pull request of its own
 * (byAutopilot) when it opened it, judged by that section's last line alone: never from the body
 * of one that is not its own.
 */
export function codexOf(pull: OpenPull, own: Own): CodexVerdict | null {
  const login = own.app;
  // A bot that is not Autopilot's own account could write the same line.
  if (login !== null) {
    for (let i = pull.comments.length - 1; i >= 0; i--) {
      const comment = pull.comments[i]!;
      if (!comment.author?.bot || comment.author.login.toLowerCase() !== login.toLowerCase()) continue;
      const mark = CODEX_MARK.exec(comment.body);
      if (!mark) continue;
      const verdict = mark[1] === "approve" ? "approve" : mark[1] === "request-changes" ? "request_changes" : "none";
      const sha = mark[3];
      return { verdict, text: cut(comment.body.replace(CODEX_MARK, ""), 2_000) || null, at: comment.at || null, ...(sha ? { sha } : {}) };
    }
  }
  if (!byAutopilot(pull, own)) return null;
  // The worker writes it last. Reading the last one relies on the worker keeping text it copies
  // into the body, Codex's review included, from starting a heading or a rule.
  const section = sectionOf(pull.body, "Review by Codex", "last");
  if (section === null) return null;
  const ran = /^Did not run:\s*(.*)$/s.exec(section);
  if (ran) return { verdict: "did_not_run", text: cut(ran[1] ?? "", 500) || null, at: null };
  const last = section
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1);
  return { verdict: (last && VERDICT_LINES.get(last)) || "none", text: cut(section, 2_000) || null, at: null };
}

/**
 * The run and the commit named by the mark of the comment codexOf reads its verdict from: the
 * newest of Autopilot's own account that carries one. Null when the verdict is not from such a
 * comment (the section in the body, or none). What ties a verdict that names no commit to the code
 * review its run kept (auto-merge.ts).
 */
export function codexMarkOf(pull: OpenPull, own: Own): { run: string; sha: string | null } | null {
  const login = own.app;
  if (login === null) return null;
  for (let i = pull.comments.length - 1; i >= 0; i--) {
    const comment = pull.comments[i]!;
    if (!comment.author?.bot || comment.author.login.toLowerCase() !== login.toLowerCase()) continue;
    const mark = CODEX_MARK.exec(comment.body);
    if (mark) return { run: mark[2]!, sha: mark[3] ?? null };
  }
  return null;
}

/** The review a row shows: Codex's word first, else what people's reviews say. */
export function reviewOf(
  pull: OpenPull,
  own: Own,
): { review: ReviewState; by: Reviewer | null } {
  const codex = codexOf(pull, own);
  if (codex?.verdict === "approve") return { review: "approved", by: "codex" };
  if (codex?.verdict === "request_changes") return { review: "changes", by: "codex" };
  const people = pull.reviews.filter((review) => !review.author?.bot);
  if (people.some((review) => review.state === "changes")) return { review: "changes", by: "person" };
  if (people.some((review) => review.state === "approved")) return { review: "approved", by: "person" };
  if (pull.reviewsAsked > 0) return { review: "waiting", by: "person" };
  return { review: "none", by: codex ? "codex" : null };
}

export const checksOf = (pull: Pick<OpenPull, "checks">): CheckState => pull.checks;

/**
 * One section of a pull request that Autopilot wrote: what follows "## <heading>" up to the
 * next heading or rule. With "last", the last such heading's. Null when there is no such section.
 */
export function sectionOf(body: string, heading: string, which: "first" | "last" = "first"): string | null {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const wanted = `## ${heading}`.toLowerCase();
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim().toLowerCase() !== wanted) continue;
    start = i;
    if (which === "first") break;
  }
  if (start === -1) return null;
  const rest: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line) || /^-{3,}\s*$/.test(line.trim())) break;
    rest.push(line);
  }
  const text = rest.join("\n").trim();
  return text === "" ? null : text;
}

/** A section's list items, without their dashes. */
export function itemsOf(section: string | null): string[] {
  if (section === null) return [];
  return section
    .split("\n")
    .map((line) => /^\s*[-*]\s+(.+)$/.exec(line)?.[1]?.trim())
    .filter((item): item is string => item !== undefined && item !== "");
}

/**
 * The pictures a pull request carries, as links: the app's pages may show pictures only from
 * GitHub's avatars. Markdown images and img tags, https only, six at most.
 */
export function screensIn(body: string): { label: string; url: string }[] {
  const found: { label: string; url: string }[] = [];
  const markdown = /!\[([^\]\n]{0,120})\]\((https:\/\/[^\s)]+)\)/g;
  const tag = /<img\b[^>]*?\bsrc="(https:\/\/[^"\s]+)"[^>]*>/gi;
  for (const match of body.matchAll(markdown)) found.push({ label: match[1]!.trim(), url: match[2]! });
  for (const match of body.matchAll(tag)) {
    const alt = /\balt="([^"]{0,120})"/i.exec(match[0])?.[1] ?? "";
    found.push({ label: alt.trim(), url: match[1]! });
  }
  const seen = new Set<string>();
  return found
    .filter((screen) => !seen.has(screen.url) && seen.add(screen.url))
    .slice(0, 6)
    .map((screen, index) => ({ label: screen.label || `Screen ${index + 1}`, url: screen.url }));
}
