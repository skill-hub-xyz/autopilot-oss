import { createHash, randomUUID } from "node:crypto";
import {
  MERGE_AS_WORDS,
  isRecord,
  pullMergeKey,
  readPullMerge,
  type ActAsWhy,
  type AutoMergeLine,
  type AutoMerged,
  type FeatureRun,
  type GitHubNeeds,
  type MergeRequest,
  type RepoTarget,
  type TicketGate,
} from "@autopilot/core";
import type { OpenPull } from "@autopilot/connectors/github-pulls";
import { safeReason } from "../../errors";
import { UpstreamError, loadHome } from "../../home";
import { keepMerge } from "../../insights-days";
import type { Deps } from "../../ports";
import { runsWorkflowsNow } from "../../repo-checks";
import { runPersonOf } from "../../run-record";
import { sinceChange } from "../../stamp";
import { readPause } from "../../store";
import { readRunAuto, runAutoKeptNow } from "../settings/run-auto";
import { letIn } from "../team/members";
import { readPeople } from "../team/people";
import type { ConditionalObjects } from "../settings/lease";
import { howActs, type Presser } from "./as-person";
import { codexWordOf, type CodexWord, type CodexWordSeen } from "./codex-word";
import { readTaggedConflict } from "./conflict-fixes";
import {
  byAutopilot,
  codexMarkOf,
  codexOf,
  freshPull,
  mergeToken,
  openPullsOf,
  pullDetailOf,
  pullsIn,
  appLoginOf,
  readerOf,
  reportedBlock,
  targetOf,
  type FreshPull,
  type Own,
  type PullDetailFacts,
} from "./facts";
import { AFTER_STOP_WORDS, GATE_UNREAD, GITHUB_UNREACHED, PERMISSION_UNREAD, gateFor, mergeFeature, partName, pendingOf, type MergeGate } from "./features";
import { githubRead } from "./gates";
import { ownOf } from "./own-pulls";
import { POST_MARGIN_MS, releasePostLease, takePostLease } from "./posts";

/**
 * Settings, Runs' "Merge automatically" (docs/how-it-works.md, "Merging by itself"). Off by
 * default. With it on, a ticket's pull requests are merged with nobody pressing Merge, for the
 * person its newest run is for, as their own press would go, once they are ready by a strict rule.
 * A person's press is the approval of a merge they make; here nobody presses, so the approval is
 * Codex's, given to the very commit that is merged, as Autopilot's own record of it says
 * (codex-word.ts), and every doubt waits for a person: a read that fails is never taken as fine.
 *
 * - One place decides (autoMergeRule): it takes what the ticket's page and a merge's gates already
 *   read, and gives "merge" or the one reason it waits, in words for a person. The ticket's page
 *   shows that reason by Merge; the tick's look merges on it.
 * - The merge is the one a press runs (mergeFeature), handed the commits the look saw and holding
 *   the lease on the ticket's posts (posts.ts), marked as a merge: a push after the look is refused
 *   as a stale page is, two copies of the function never merge a ticket at once, and a press of
 *   Merge, or a post, at that moment waits. Never Merge anyway, never past a failed check, never a
 *   pull request Autopilot did not open, never a fix of conflicts or an Update branch by itself.
 * - What already waited stays for a person: only an approval Autopilot kept after the switch was
 *   last turned on counts, so turning it on merges nothing a person may have left unmerged on purpose.
 * - Only for an identified person who is in this Autopilot now: a run for nobody waits.
 * - The tick looks each minute (autoMerges), whether or not a browser takes alerts. With the switch
 *   off, or Autopilot paused, it reads that and nothing else, and from the next look on nothing more
 *   is merged; a merge under way as it is turned off finishes. With it on it goes through Home's
 *   tickets ready to merge, by a signature of each one's open pull requests (head, checks, Codex's
 *   comment and Autopilot's own record of its word, people's reviews): one is looked at again when
 *   its signature changed, so a hold for a word not kept yet is looked at again once it is; held for
 *   something that may pass by itself (GitHub not answering, a commit too new), after a wait that
 *   grows; held for what no list shows (GitHub's rules, a conflict, the person's permission), after
 *   an hour. Just before each merge call the pause and the switch are read once more. What each
 *   look came to is kept in one document (config/auto-merge.json) with its reason, and so are the
 *   merges it made, for every page that shows a merge: noted before each merge and written as soon
 *   as it answers, so that a merge is never shown as a person's press; a note whose answer was
 *   never written is set right from the merge's own record, else from GitHub.
 * - After each merge, Autopilot's own account says so on the pull request, in one comment.
 */

const WHERE = "merge automatically";

/** Where the looks and the merges Autopilot made by itself are kept. */
export const AUTO_MERGE_KEY = "config/auto-merge.json";

/** How long the look holds the ticket while it merges: longer than a post, as a merge reads GitHub again for every part. */
export const AUTO_LEASE_MS = 2 * 60_000;
/** The most tickets one tick merges or looks at: the function has a minute for everything. */
export const AUTO_PER_TICK = 2;
/** No look at a ticket is started once the tick's look has taken this long. */
export const AUTO_BUDGET_MS = 20_000;
/** The most merges kept in the document's list: older ones show as any merge. */
export const AUTO_MERGED_KEPT = 300;
/** The longest wait before a ticket held for something that may pass by itself is looked at again. */
export const AUTO_WAIT_MAX_MS = 60 * 60_000;
/** How long before a ticket held for what no list of pull requests shows (GitHub's rules, a conflict, a permission) is looked at again. */
export const AUTO_AGAIN_MS = 60 * 60_000;
/** No look at a ticket is started with less of the function's time left than this. */
export const AUTO_RESERVE_MS = 25_000;

// --- The rule --------------------------------------------------------------------------------

/** What the rule looks at for one open pull request, as GitHub has it. */
export interface AutoPart {
  /** As the page names it: "web #48". */
  name: string;
  /** The pull request in full, with its checks: as a page read it, or as a merge reads it (FreshPull). Null: GitHub has none. */
  pull: (PullDetailFacts & Partial<Pick<FreshPull, "suites" | "committedAt">>) | null;
  own: Own;
  /**
   * Whether the repository's workflows run on changes, from a read of its files within their keep
   * time (repo-checks.ts, runsWorkflowsNow). Null: not known.
   */
  workflows: boolean | null;
  /** What GitHub's merge rules need of it. Undefined: the reader could not tell. */
  github: GitHubNeeds | undefined;
  /** GitHub's rules were read this time, and its own verdict lets a merge go (gates.ts, githubRead). */
  sure: boolean;
  /** A fix of its merge conflicts is at work, or a merge waits on one. Null: that could not be read. */
  fixing: boolean | null;
  /** Autopilot's own record of Codex's word on it (codex-word.ts). */
  word: CodexWordSeen;
  /**
   * Its ticket's own runs since the ticket's newest start over, newest first (MergeGate.runs,
   * autoRunsOf): a coding run's word counts only when it is one of them, and no word counts once
   * a run that may have worked on the pull request came after it. Null: they could not be read,
   * and no word counts.
   */
  runs: readonly AutoRun[] | null;
}

/** One of a ticket's runs, as the rule needs it of one part. */
export interface AutoRun {
  runId: string;
  /**
   * A coding run that may have worked on the pull request: one of the whole ticket (its repository
   * is read from the ticket's title, which anyone may change), or a part's in this repository or in
   * one that is not known.
   */
  here: boolean;
  /** ISO 8601. Null while it runs, or where its end is not known. */
  endedAt: string | null;
}

/** What the rule looks at for the ticket. */
export interface AutoTicket {
  /** Why a merge of the ticket is refused now, as a person's press would be (MergeGate.refused). */
  refused: string | null;
  /** Its last run was adding to one of its open pull requests and stopped or failed (MergeGate.lastRunStopped): a person decides. */
  lastRunStopped: boolean;
  /** A question or plan of Claude's waits on a person. Null: whether one does could not be read. */
  pending: boolean | null;
  /** Its open pull requests, in the plan's order. */
  parts: readonly AutoPart[];
  /**
   * When Merge automatically was last turned on, epoch ms: only Codex's approval given after it
   * counts. Null: not known, and nothing is merged.
   */
  since: number | null;
  /** For a merge's look: the time now, to tell a head commit too new for its checks to have started. Left out by a page. */
  nowMs?: number;
}

/**
 * "merge", with each pull request's `noChecks` (one in a repository known to run no workflows on
 * changes), or why not: the one reason, the pull request it is about when the ticket has more than
 * one, and whether it may pass by itself with nothing about the pull requests changing.
 */
export type AutoVerdict =
  | { merge: true; noChecks: boolean[] }
  | {
      merge: false;
      wait: string;
      on: string | null;
      transient: boolean;
      /** Held for what no list of pull requests shows (GitHub's rules, a conflict): looked at again after AUTO_AGAIN_MS. */
      again?: true;
    };

/** Why a part waits, and how it is looked at again: `transient`, after a wait that grows; `again`, after AUTO_AGAIN_MS. */
type PartWait = { wait: string; transient?: true; again?: true };

const held = (wait: string, on: string | null = null, transient = false, again = false): AutoVerdict => ({
  merge: false,
  wait,
  on,
  transient,
  ...(again ? { again: true as const } : {}),
});

/** Said of an approval Codex gave before the switch was last turned on: what already waited stays a person's. */
export const APPROVED_BEFORE = "Codex approved it before Merge automatically was turned on: it waits for a person.";
/** Said of an approval with no time to tell. */
export const APPROVED_WHEN_UNKNOWN = "Codex's approval does not say when it was given: it waits for a person.";
/** Said when the switch's own time is not known. */
export const TURNED_ON_UNKNOWN = "It is not known when Merge automatically was turned on: it waits for a person.";
/** Said of Codex's approval on GitHub that Autopilot's own record of Codex's word does not hold: one kept before it did, or a comment written there by hand. */
export const NOT_ON_RECORD = "Codex's approval is not on Autopilot's own record: it waits for a person.";
/** Said where Codex's newest comment on GitHub is not what Autopilot's own record of its word says: a comment changed or deleted there. */
export const NOT_MATCHING = "Codex's review on GitHub does not match Autopilot's record of it: it waits for a person.";
/** Said when Autopilot's own record of Codex's word could not be read. */
export const WORD_UNREAD = "Autopilot's record of Codex's review could not be read just now.";
/** Said when GitHub's rules were not all read this time, or GitHub's own verdict does not let the merge go. */
export const RULES_UNKNOWN = "GitHub's merge rules are not known just now.";
/** Said of a pull request with more reviews than Autopilot reads: a request for changes may be among the rest. */
export const REVIEWS_PARTIAL = "It has more reviews than Autopilot reads: it waits for a person.";
/** Said when the record of a fix of its conflicts could not be read. */
export const FIXING_UNREAD = "Whether its conflicts are being fixed could not be read just now.";
/** Said while Autopilot is paused. */
export const AUTO_PAUSED = "Autopilot is paused.";
export const PAUSE_UNREAD = "Whether Autopilot is paused could not be read just now.";
/** Said when the switch was turned off, or off and on again, between the look and a merge. */
export const AUTO_CHANGED = "Merge automatically was changed just now: Autopilot looks again.";
const SWITCH_UNREAD = "Whether Merge automatically is on could not be read just now.";
/** The mark that a merge request is about to go could not be written: none is sent. */
export const MARK_UNWRITTEN = "Autopilot could not note the merge as being sent just now.";
/** Too little of the hold on the ticket is left for the merge request: none is sent. */
const LEASE_SHORT = "Autopilot's hold on the ticket ran short before the merge.";
/**
 * Said when a worker started for the ticket is still running, whatever the ticket's notes say: a
 * run whose launch died before it could say so on the ticket is a run going all the same.
 */
export const WORKER_GOING = "A run of the ticket is still going: Autopilot waits for it.";
const WORKERS_UNREAD = "Whether a run of the ticket is still going could not be asked just now.";
const PENDING_UNREAD = "Whether a question or plan of Claude's waits could not be read just now.";
/** Said on the page when the look could not read the ticket's pull requests as it reads them: it does not look at it now. */
export const SIGNATURE_UNREAD = "Autopilot cannot read its pull requests from GitHub just now.";
/** A coding run's word kept for a pull request of a ticket that run is not one of. */
export const NOT_TICKETS_RUN = "Codex's review on Autopilot's record is not from one of this ticket's runs: it waits for a person.";
/** The ticket's runs could not be read: no word counts. */
export const RUNS_UNREAD = "Autopilot could not read this ticket's runs just now.";
/**
 * Said where a run that may have worked on the pull request came after Codex's approval: what that
 * run's own review said may never have reached the record.
 */
export const RUN_SINCE = "A run of the ticket came after Codex's approval: it waits for a person.";

const names = (pull: NonNullable<AutoPart["pull"]>, state: "failed" | "running") =>
  [...new Set(pull.checkList.filter((check) => check.state === state).map((check) => check.name))].slice(0, 3).join(", ");

/**
 * The logins of the people whose newest review of it, that says yes or no, asks for changes: from
 * every review as given (`history`), else each reviewer's newest. A bot's is not a person's.
 */
export function changesAskedBy(pull: Pick<NonNullable<AutoPart["pull"]>, "reviews" | "history">): string[] {
  const newest = new Map<string, string>();
  for (const review of pull.history ?? []) {
    if (!review.author || review.author.bot || review.state === "commented") continue;
    newest.set(review.author.login.toLowerCase(), review.state);
  }
  const asked = new Set([...newest].filter(([, state]) => state === "changes").map(([login]) => login));
  for (const review of pull.reviews) {
    if (review.author && !review.author.bot && review.state === "changes") asked.add(review.author.login.toLowerCase());
  }
  return [...asked];
}

/** Why one pull request may not be merged by itself, and whether that may pass by itself. Null when it may. */
function partWait(part: AutoPart, nowMs: number | undefined, since: number | null): PartWait | null {
  const pull = part.pull;
  if (!pull) return { wait: "GitHub has no such pull request." };
  if (pull.state === "merged") return { wait: "It is merged already." };
  if (pull.state === "closed") return { wait: "It is closed." };
  if (!byAutopilot(pull, part.own)) {
    return part.own.app === null ? { wait: "Autopilot could not tell its own pull requests apart just now.", transient: true } : { wait: "Autopilot did not open it." };
  }
  if (pull.draft) return { wait: "It is a draft." };
  // Nothing to fix first: Autopilot starts no fix of conflicts and no Update branch by itself. A
  // fix that ends without a push changes nothing a signature sees: looked at again after a while.
  if (part.fixing === null) return { wait: FIXING_UNREAD, transient: true };
  if (part.fixing) return { wait: "Its merge conflicts are being fixed.", transient: true };
  // A conflict may come or go as the base branch moves, with nothing on the pull request changing.
  if (pull.mergeable === false) return { wait: "It conflicts with its base branch.", again: true };
  if (pull.mergeable !== true) return { wait: "GitHub has not said yet whether it can be merged.", transient: true };
  // GitHub's rules known and met: what a press takes as "not known, holds nothing back" holds this back.
  const github = part.github;
  if (!github) return { wait: RULES_UNKNOWN, transient: true };
  // Met later by what no list shows (a conversation resolved, a deployment): looked at again after a while.
  const missing = github.needs.find((need) => need.state === "missing");
  if (missing) return { wait: `${missing.text}.`, again: true };
  const unknown = github.needs.find((need) => need.state === "unknown");
  if (unknown) return { wait: `${unknown.text}.`, transient: true };
  // Asked of GitHub this time, every part of it, and GitHub's own verdict lets the merge go.
  if (github.rules === "unknown" || !part.sure) return { wait: RULES_UNKNOWN, transient: true };
  // No person asked for changes, also where GitHub would merge: every review read.
  if (pull.reviewsWhole !== true || pull.historyWhole !== true) return { wait: REVIEWS_PARTIAL };
  const asked = changesAskedBy(pull);
  if (asked.length > 0) return { wait: `${asked[0]} asked for changes on GitHub.` };
  // Every check passed: none failed, none running, none stale, none uncounted.
  if (pull.checksStale) return { wait: "Its checks are not known just now: GitHub did not answer.", transient: true };
  if (!pull.checksComplete) return { wait: "GitHub has more checks on it than Autopilot reads." };
  if (pull.checks === "failed") return { wait: `A check failed: ${names(pull, "failed")}.` };
  if (pull.checks === "running") return { wait: `Checks are still running: ${names(pull, "running")}.` };
  if (pull.checks === "none") {
    if (part.workflows === true) return { wait: "Its checks have not reported yet." };
    if (part.workflows === null) return { wait: "GitHub shows no checks on it, and Autopilot cannot tell whether the repository runs any.", transient: true };
  }
  // A merge's own look: every workflow run finished and passed, and the head commit old enough.
  if (nowMs !== undefined && pull.committedAt !== undefined) {
    const block = reportedBlock({ ...pull, suites: pull.suites ?? null, committedAt: pull.committedAt }, part.workflows, nowMs, 0);
    // A workflow that failed, or more than are read, holds until something changes; the rest pass by themselves.
    if (block) return block === "A workflow on it did not pass." || block.startsWith("GitHub has more checks") ? { wait: block } : { wait: block, transient: true };
  }
  return codexWait(part, pull, since);
}

/**
 * Codex approved this very commit, after the switch was last turned on, by Autopilot's own record
 * of its word (codex-word.ts); and its newest comment on GitHub, from Autopilot's own account, says
 * the same of the same run and commit. The comment alone is never enough: anyone who may write to
 * the repository can change or delete it. Null when all of it holds.
 */
function codexWait(part: AutoPart, pull: NonNullable<AutoPart["pull"]>, since: number | null): PartWait | null {
  const word = part.word;
  if (word === "unread") return { wait: WORD_UNREAD, transient: true };
  const comment = codexOf(pull, part.own);
  if (word === null) {
    if (comment === null) return { wait: "Codex has not reviewed it." };
    return { wait: comment.verdict === "approve" ? NOT_ON_RECORD : verdictWords(comment.verdict) };
  }
  // A coding run may hand in a review for any pull request of its repository: only one of this
  // ticket's own runs speaks for it. Ask Codex's task is signed for this very pull request.
  if (word.by === "run") {
    if (part.runs === null) return { wait: RUNS_UNREAD, transient: true };
    if (!part.runs.some((run) => run.runId === word.runId)) return { wait: NOT_TICKETS_RUN };
  }
  if (word.verdict !== "approve") return { wait: verdictWords(word.verdict) };
  if (word.sha === null) return { wait: "Codex's approval does not say which commit it read." };
  if (word.sha !== pull.headSha) return { wait: "Codex approved an earlier commit: it has new commits since." };
  const mark = codexMarkOf(pull, part.own);
  const agrees = comment?.verdict === "approve" && mark !== null && mark.run === word.runId && (mark.sha === null || mark.sha === word.sha);
  if (!agrees) return { wait: NOT_MATCHING };
  // Kept after the switch was last turned on: what already waited stays for a person.
  if (since === null) return { wait: TURNED_ON_UNKNOWN };
  const given = Date.parse(word.at);
  if (!Number.isFinite(given)) return { wait: APPROVED_WHEN_UNKNOWN };
  if (given <= since) return { wait: APPROVED_BEFORE };
  // The approval is the last thing said of the pull request only while no run that may have worked
  // on it came after: such a run's own review may never have reached the record (a keep that
  // failed), and its comment, then the only trace of it, can be deleted.
  if (part.runs === null) return { wait: RUNS_UNREAD, transient: true };
  if (runSince(word, part.runs)) return { wait: RUN_SINCE };
  return null;
}

/**
 * Whether a run that may have worked on the pull request came after Codex's word. A coding run's
 * word: a newer such run than the one that kept it. Ask Codex's word: the newest such run had not
 * ended when it was taken, or its end is not known (a ticket has one coding run in a repository
 * at a time, so the ones before it had ended).
 */
function runSince(word: Pick<CodexWord, "by" | "runId" | "at">, runs: readonly AutoRun[]): boolean {
  const newest = runs.findIndex((run) => run.here);
  if (newest === -1) return false;
  if (word.by === "run") return newest < runs.findIndex((run) => run.runId === word.runId);
  const ended = Date.parse(runs[newest]!.endedAt ?? "");
  return !(Date.parse(word.at) > ended);
}

/** What a verdict that is not an approval says. */
function verdictWords(verdict: "request_changes" | "did_not_run" | "none" | "approve"): string {
  if (verdict === "request_changes") return "Codex asked for changes.";
  if (verdict === "did_not_run") return "Codex's review did not run.";
  return "Codex gave no verdict.";
}

/**
 * Whether Autopilot merges a ticket by itself now: every check of a person's "Merge feature", and
 * for every open pull request Codex's approval of the very commit on Autopilot's own record, kept
 * after the switch was last turned on, every check passed, GitHub's rules read and met, nothing to
 * fix first and no person asking for changes. The first reason that holds it, else "merge".
 */
export function autoMergeRule(ticket: AutoTicket): AutoVerdict {
  if (ticket.refused !== null) return held(ticket.refused, null, ticket.refused === GATE_UNREAD || ticket.refused === GITHUB_UNREACHED);
  if (ticket.lastRunStopped) return held(AFTER_STOP_WORDS);
  // A question that cannot be read is not taken as none: nobody presses here.
  if (ticket.pending === null) return held(PENDING_UNREAD, null, true);
  if (ticket.pending) return held("A question or plan of Claude's waits for an answer.");
  if (ticket.parts.length === 0) return held("It has no open pull request.");
  const several = ticket.parts.length > 1;
  for (const part of ticket.parts) {
    const wait = partWait(part, ticket.nowMs, ticket.since);
    if (wait) return held(wait.wait, several ? part.name : null, wait.transient === true, wait.again === true);
  }
  return { merge: true, noChecks: ticket.parts.map((part) => part.pull!.checks === "none") };
}

// --- In whose name ---------------------------------------------------------------------------

/** Why Autopilot cannot merge by itself in the run's person's name, in words for the page. */
export function asWords(login: string, why: ActAsWhy): string {
  switch (why) {
    case "not_connected":
      return `Autopilot holds no GitHub permission for ${login}: they sign in to Autopilot again.`;
    case "sign_in_again":
      return `GitHub no longer takes ${login}'s permission: they sign in to Autopilot again.`;
    default:
      return `GitHub does not let ${login} merge here.`;
  }
}

/** Said when the ticket's newest run is not for a person. */
export const NO_PERSON = "Its run is not for a person, so there is nobody to merge it in the name of.";

/** Said of the run's person when they are not let into this Autopilot now (members.ts, letIn). */
export const notInAutopilot = (login: string) => `${login} is not in this Autopilot now: it waits for a person.`;

/**
 * For whom, and in whose name, Autopilot merges the ticket: the person its newest run is for
 * (runPersonOf), only while they are let into this Autopilot as their own sign-in is (letIn), and
 * as their own press would go in each repository of its open pull requests (as-person.ts,
 * howActs): in their name, or in the App's in an install that keeps no one's permission, where
 * their press goes so too. A run for nobody waits, in every install. Otherwise why not. `as` is
 * the login shown, null for the App's own account.
 */
export async function autoPresser(
  deps: Deps,
  runs: readonly FeatureRun[],
  targets: readonly RepoTarget[],
): Promise<{ presser: Presser; as: string | null } | { wait: string; transient: boolean; again?: true }> {
  try {
    const newest = runs[0]?.runId ?? null;
    const kept = newest === null ? null : await runPersonOf(deps, newest);
    const login = kept === null ? null : (kept.login ?? (await readPeople(deps)).people[String(kept.id)]?.login ?? null);
    if (kept === null || login === null) return { wait: NO_PERSON, transient: false };
    // In this Autopilot now, as a press's sign-in is let in: one let in again changes nothing on the pull requests.
    const entry = deps.env.web.state === "on" ? await letIn(deps, deps.env.web.config, kept.id) : ({ refused: "install-only" } as const);
    if ("refused" in entry) {
      if (entry.refused === "unread") return { wait: `Whether ${login} is in this Autopilot could not be read just now.`, transient: true };
      return { wait: notInAutopilot(login), transient: false, again: true };
    }
    const presser: Presser = { id: kept.id, login };
    let app = false;
    for (const target of targets) {
      const how = await howActs(deps, presser, target);
      if (how === "app") app = true;
      // A person who signs in again changes nothing on the pull requests: looked at again after a while.
      else if (how !== "person") return { wait: asWords(login, how), transient: false, again: true };
    }
    return { presser, as: app ? null : login };
  } catch (error) {
    deps.recent.note(WHERE, `whose name to merge in could not be read: ${safeReason(error)}`);
    return { wait: "Autopilot could not read the GitHub permission just now.", transient: true };
  }
}

// --- What is kept ----------------------------------------------------------------------------

/** What the last look at one ticket came to. */
export interface AutoLook {
  /** The signature of its open pull requests then (autoSignature). */
  sig: string;
  /** ISO 8601 */
  at: string;
  outcome: "merged" | "held" | "refused";
  /** Why it was not merged, in words for the page. Null once merged. */
  reason: string | null;
  /** The pull request the reason is about, when the ticket has more than one. */
  on: string | null;
  /** Held for something that may pass by itself: looked at again after a wait that grows. */
  transient: boolean;
  /** Held for what no list of pull requests shows (GitHub's rules, a conflict, a permission): looked at again after AUTO_AGAIN_MS. */
  again: boolean;
  /** How many looks in a row came to the same with the same signature: the wait grows with it. */
  looks: number;
}

/** A merge Autopilot made by itself. */
export interface AutoMergeEntry {
  /** owner/name */
  repo: string;
  number: number;
  ticket: string;
  /** The login it went out in the name of; null: the App's own account. */
  as: string | null;
  /** ISO 8601 */
  at: string;
}

/**
 * A merge about to be made, noted before it is, and left until its merges are written down and
 * said on GitHub: what a later look sets right (settlePending) when the function ended first.
 */
export interface AutoPending {
  ticket: string;
  /**
   * Its pull requests. `sent` (ISO 8601): marked just before the merge request for it was sent
   * (the guard's first step, in the look's own clock): the only evidence a later look takes that
   * a merge GitHub made is Autopilot's. Without it, nothing was sent.
   */
  pulls: { repo: string; number: number; sent?: string }[];
  as: string | null;
  /** The login of the person it is merged for. Left out by a note from before. */
  by?: string;
  /** ISO 8601 */
  at: string;
  /** When a later look last tried to set it right and could not (ISO 8601): notes are tried least recently tried first. */
  tried?: string;
}

interface AutoMergeDoc {
  v: 1;
  looks: Record<string, AutoLook>;
  /** Oldest first, AUTO_MERGED_KEPT at most. */
  merged: AutoMergeEntry[];
  pending: AutoPending[];
  /** When the look last read each waiting ticket's signature, or failed to (ISO 8601): the least recently tried goes first. */
  tried: Record<string, string>;
  /**
   * A ticket a look found due with no time left to look at it, and the signature it read: the next
   * look begins with it, without reading its signature again. Null: none.
   */
  next: { key: string; sig: string } | null;
}

const EMPTY = (): AutoMergeDoc => ({ v: 1, looks: {}, merged: [], pending: [], tried: {}, next: null });

const text = (value: unknown): value is string => typeof value === "string";

function readDoc(value: unknown): AutoMergeDoc {
  const doc = EMPTY();
  if (!isRecord(value) || value.v !== 1) return doc;
  if (isRecord(value.looks)) {
    for (const [key, one] of Object.entries(value.looks)) {
      if (!isRecord(one) || !text(one.sig) || !text(one.at) || !["merged", "held", "refused"].includes(one.outcome as string)) continue;
      doc.looks[key] = {
        sig: one.sig,
        at: one.at,
        outcome: one.outcome as AutoLook["outcome"],
        reason: text(one.reason) ? one.reason : null,
        on: text(one.on) ? one.on : null,
        transient: one.transient === true,
        again: one.again === true,
        looks: typeof one.looks === "number" && Number.isInteger(one.looks) && one.looks > 0 ? one.looks : 1,
      };
    }
  }
  if (Array.isArray(value.merged)) {
    for (const one of value.merged) {
      if (!isRecord(one) || !text(one.repo) || typeof one.number !== "number" || !text(one.ticket) || !text(one.at)) continue;
      doc.merged.push({ repo: one.repo, number: one.number, ticket: one.ticket, as: text(one.as) ? one.as : null, at: one.at });
    }
  }
  if (Array.isArray(value.pending)) {
    for (const one of value.pending) {
      if (!isRecord(one) || !text(one.ticket) || !text(one.at) || !Array.isArray(one.pulls)) continue;
      const pulls = one.pulls.flatMap((pull) =>
        isRecord(pull) && text(pull.repo) && typeof pull.number === "number" ? [{ repo: pull.repo, number: pull.number, ...(text(pull.sent) ? { sent: pull.sent } : {}) }] : [],
      );
      doc.pending.push({
        ticket: one.ticket,
        pulls,
        as: text(one.as) ? one.as : null,
        ...(text(one.by) ? { by: one.by } : {}),
        at: one.at,
        ...(text(one.tried) ? { tried: one.tried } : {}),
      });
    }
  }
  if (isRecord(value.tried)) {
    for (const [key, at] of Object.entries(value.tried)) if (text(at)) doc.tried[key] = at;
  }
  if (isRecord(value.next) && text(value.next.key) && text(value.next.sig)) doc.next = { key: value.next.key, sig: value.next.sig };
  return doc;
}

/** Changes the document over the version read, and tries again when another copy wrote first. */
async function changeDoc(objects: ConditionalObjects, change: (doc: AutoMergeDoc) => AutoMergeDoc | null): Promise<void> {
  for (let tries = 0; tries < 5; tries++) {
    const read = await objects.getJsonTagged(AUTO_MERGE_KEY);
    const next = change(readDoc(read?.value ?? null));
    if (next === null) return;
    const kept = { ...next, merged: next.merged.slice(-AUTO_MERGED_KEPT), write: randomUUID() };
    if ((await objects.putJsonIf(AUTO_MERGE_KEY, kept, read ? { ifMatch: read.etag } : { ifNoneMatch: "*" })) !== null) return;
  }
  throw new Error(`${AUTO_MERGE_KEY} kept changing under this write`);
}

/** How long the document is reused by a page in one copy: its merges are said a few seconds late at most. */
const DOC_TTL_MS = 10_000;
const docs = new WeakMap<Deps, { at: number; doc: AutoMergeDoc }>();

/**
 * The document, as pages read it: kept a few seconds. Empty when there is no bucket, or, unless
 * `strict`, when it cannot be read: with `strict` that throws.
 */
export async function autoMergeDoc(deps: Deps, strict = false): Promise<AutoMergeDoc> {
  const objects = deps.ui.development.writes;
  if (!objects) return EMPTY();
  const held = docs.get(deps);
  if (held && sinceChange(deps, held.at) && deps.now() - held.at < DOC_TTL_MS) return held.doc;
  try {
    const doc = readDoc((await objects.getJsonTagged(AUTO_MERGE_KEY))?.value ?? null);
    docs.set(deps, { at: deps.now(), doc });
    return doc;
  } catch (error) {
    deps.recent.note(WHERE, `what Autopilot merged by itself could not be read: ${safeReason(error)}`);
    if (strict) throw error;
    return held?.doc ?? EMPTY();
  }
}

const pullName = (repo: string, number: number) => `${repo}#${number}`.toLowerCase();

/** The merges Autopilot made by itself, by "owner/name#number" in lower case. Never throws. */
export async function autoMergedIndex(deps: Deps): Promise<Map<string, AutoMergeEntry>> {
  return new Map((await autoMergeDoc(deps)).merged.map((entry) => [pullName(entry.repo, entry.number), entry]));
}

/** As a page shows a merge Autopilot made by itself. */
export const autoMergedOf = (index: ReadonlyMap<string, AutoMergeEntry>, repo: string, number: number): AutoMerged | undefined => {
  const entry = index.get(pullName(repo, number));
  return entry ? { as: entry.as, at: entry.at } : undefined;
};

/** The words for a merge Autopilot made by itself, where a page says it. */
export const autoMergedWords = (as: string | null): string =>
  `Autopilot merged it ${as === null ? "as its GitHub App" : `in ${as}'s name`}, once Codex had approved the code and its checks had passed. Nobody pressed Merge.`;

// --- The signature ---------------------------------------------------------------------------

/** What a signature says of Autopilot's own record of Codex's word. */
const wordSaid = (word: CodexWordSeen): string =>
  word === "unread" ? "unread" : word === null ? "none" : `${word.verdict}@${word.sha ?? "-"}@${word.runId}@${word.at}`;

/**
 * What the rule's look at a ticket stands on that its open pull requests show: each one's head,
 * checks, draft, Codex's word on GitHub with its commit and when it was given, Autopilot's own
 * record of that word, and each person's newest review. A look is made again once it changes.
 * The same from a repository's list (the tick) and from a page's read.
 */
export function autoSignature(
  pulls: readonly {
    repo: string;
    pull: Pick<OpenPull, "number" | "headSha" | "checks" | "draft" | "comments" | "body" | "author" | "url" | "reviews"> & { history?: PullDetailFacts["history"] };
    word: CodexWordSeen;
  }[],
  own: Own,
): string {
  const said = pulls.map(({ repo, pull, word }) => {
    const codex = codexOf(pull as OpenPull, own);
    const reviews = pull.reviews
      .flatMap((review) => (review.author && !review.author.bot && review.state !== "commented" ? [`${review.author.login}:${review.state}`] : []))
      .sort()
      .join(",");
    const comment = `${codex?.verdict ?? "none"}${codex?.sha ? `@${codex.sha}` : ""}${codex?.at ? `@${codex.at}` : ""}`;
    return `${repo}#${pull.number}@${pull.headSha}:${pull.checks}${pull.draft ? ":draft" : ""}:codex=${comment}:kept=${wordSaid(word)}:reviews=${reviews}`.toLowerCase();
  });
  return createHash("sha256").update(said.sort().join("\n")).digest("hex").slice(0, 24);
}

/** A pull request of a ticket, as the look names it. */
type PartRef = { target: RepoTarget; number: number };

const refKey = (ref: PartRef) => `${ref.target.owner}/${ref.target.name}#${ref.number}`.toLowerCase();

/** Autopilot's own record of Codex's word on a pull request, read now: "unread" when it cannot be. Never throws. */
async function wordSeen(deps: Deps, ref: PartRef): Promise<CodexWordSeen> {
  try {
    return await codexWordOf(deps, ref.target, ref.number);
  } catch (error) {
    deps.recent.note(WHERE, `Codex's word on ${ref.target.name}#${ref.number} could not be read: ${safeReason(error)}`);
    return "unread";
  }
}

/** How long a pull request read by itself for a signature is reused while nothing in Autopilot changed (stamp.ts). */
export const ALONE_TTL_MS = 5 * 60_000;
/** The pull requests read by themselves for a signature, by refKey, in one copy of the function. */
const alone = new WeakMap<Deps, Map<string, { readAt: number; pull: PullDetailFacts }>>();

/**
 * One open pull request by itself, for a signature: kept ALONE_TTL_MS while nothing in Autopilot
 * changed, so that one past the newest its repository's list reads is not asked of GitHub every
 * minute. Undefined when it is not open, or cannot be read.
 */
async function aloneOf(deps: Deps, ref: PartRef): Promise<PullDetailFacts | undefined> {
  let held = alone.get(deps);
  if (!held) alone.set(deps, (held = new Map()));
  const kept = held.get(refKey(ref));
  if (kept && sinceChange(deps, kept.readAt) && deps.now() - kept.readAt < ALONE_TTL_MS) return kept.pull;
  const one = await pullDetailOf(deps, ref.target.owner, ref.target.name, ref.number).catch(() => null);
  const pull = one?.value?.state === "open" && !one.stale && !one.value.checksStale ? one.value : undefined;
  if (pull) held.set(refKey(ref), { readAt: deps.now(), pull });
  else held.delete(refKey(ref));
  return pull;
}

/**
 * The signature of a ticket's open pull requests as the tick's look reads them: each from its
 * repository's list (kept half a minute, read by Home too), or by itself when the list does not
 * show it (past the newest it reads; aloneOf); with Autopilot's own record of Codex's word, as
 * `words` has it or as read now. Null when one cannot be read: the look then does not look at the ticket.
 */
export async function signatureFor(deps: Deps, refs: readonly PartRef[], words?: ReadonlyMap<string, CodexWordSeen>): Promise<string | null> {
  if (refs.length === 0) return null;
  const found: Parameters<typeof autoSignature>[0][number][] = [];
  for (const ref of refs) {
    const list = await openPullsOf(deps, ref.target).catch(() => null);
    let pull: (typeof found)[number]["pull"] & { checksStale?: true } | undefined = list ? pullsIn(list).find((each) => each.number === ref.number) : undefined;
    // Not among the open ones the list reads, or the list not read: the pull request by itself.
    if (!pull) pull = await aloneOf(deps, ref);
    if (!pull || pull.checksStale) return null;
    found.push({ repo: `${ref.target.owner}/${ref.target.name}`, pull, word: words?.get(refKey(ref)) ?? (await wordSeen(deps, ref)) });
  }
  return autoSignature(found, await ownOf(deps, found.map((one) => one.pull as OpenPull)));
}

/** A ticket card's open pull requests, by the look's signature. Null when one cannot be read. */
async function signatureOf(deps: Deps, gate: TicketGate): Promise<string | null> {
  const refs: PartRef[] = [];
  for (const part of gate.parts ?? []) {
    if (part.pull?.state !== "open") continue;
    const target = targetOf(part.pull.repo);
    if (!target) return null;
    refs.push({ target, number: part.pull.number });
  }
  return await signatureFor(deps, refs);
}

// --- One ticket ------------------------------------------------------------------------------

/** Whether a fix of the pull request's conflicts is at work, or a merge waits on one: by the fix's own record. Null when it cannot be read. Never throws. */
async function fixingOf(deps: Deps, ref: PartRef): Promise<boolean | null> {
  const objects = deps.ui.development.writes;
  if (!objects) return false;
  try {
    const record = (await readTaggedConflict(objects, ref.target, ref.number))?.record ?? null;
    return record?.state === "fixing" || record?.merge?.state === "waiting";
  } catch (error) {
    deps.recent.note(WHERE, `the fix of ${ref.target.name}#${ref.number} could not be read: ${safeReason(error)}`);
    return null;
  }
}

/** What the rule needs of one open part of a gate, as GitHub has it this moment, its rules asked afresh. */
async function freshPart(deps: Deps, part: MergeGate["open"][number], runs: readonly FeatureRun[] | undefined): Promise<AutoPart> {
  const workflows = await runsWorkflowsNow(deps, part.target.key);
  const pull = await freshPull(deps, part.target.owner, part.target.name, part.number, workflows !== false);
  const own = await ownOf(deps, pull ? [pull] : [], true);
  const read = pull?.state === "open" ? await githubRead(deps, part.target, pull, true, WHERE, true) : undefined;
  return {
    name: partName(part),
    pull,
    own,
    workflows,
    github: read?.needs,
    sure: read?.sure === true,
    fixing: await fixingOf(deps, part),
    word: await wordSeen(deps, part),
    runs: autoRunsOf(runs, part.target.key),
  };
}

/**
 * A gate's runs, newest first as it has them, as the rule needs them of a part in the repository
 * `repo`. Null: the gate has none read (a page's gate leaves them out).
 */
export const autoRunsOf = (runs: readonly FeatureRun[] | undefined | null, repo: string): readonly AutoRun[] | null =>
  runs ? runs.map((run) => ({ runId: run.runId, here: run.kind === "code" && (run.part === undefined || run.repo === null || run.repo === repo), endedAt: run.endedAt })) : null;

/** What a look at one ticket came to. "busy": another copy, a press or a post holds the ticket now. */
export type Tried =
  | { outcome: "busy" }
  | { outcome: "merged"; merged: { repo: string; number: number }[]; as: string | null }
  | {
      outcome: "held" | "refused";
      reason: string;
      on: string | null;
      transient: boolean;
      /** Held for what no list of pull requests shows: looked at again after AUTO_AGAIN_MS. */
      again?: true;
      merged: { repo: string; number: number }[];
      as: string | null;
      /**
       * Some parts merged and the rest not: the signature of the ones still open, as the next look
       * finds them, so that what was refused is not tried again until something about it changes.
       */
      sig?: string;
    };

const wordsOf = (response: { body: string }): Record<string, unknown> => {
  try {
    const said: unknown = JSON.parse(response.body);
    return isRecord(said) ? said : {};
  } catch {
    return {};
  }
};

/** The last line of the comment Autopilot's own account leaves on a pull request it merged by itself. */
const AUTO_MERGE_MARK = "<!-- autopilot:auto-merge -->";

/** The words of the comment Autopilot's own account leaves on a pull request it merged by itself. No mention: nobody is notified. */
export function autoMergeComment(as: string | null, sha: string): string {
  const whose = as === null ? "as its GitHub App" : `for ${as.replace(/@/g, "")}, in their name`;
  return [
    `Autopilot merged this pull request by itself, ${whose}: Codex approved this commit (${sha.slice(0, 7)}) and every check passed. Nobody pressed Merge.`,
    "",
    "<sub>Merge automatically is on in Autopilot's Settings, Runs.</sub>",
    AUTO_MERGE_MARK,
  ].join("\n");
}

/** One comment on the pull request from Autopilot's own account, after a merge it made by itself. Best effort: never throws. */
async function tellOnGitHub(deps: Deps, pull: MergeRequest, as: string | null): Promise<void> {
  try {
    const target = targetOf(pull.repo);
    if (!target) throw new Error("it is in no repository of Autopilot's");
    const token = await mergeToken(deps, target.owner, target.name);
    await deps.ui.review.comment(token, target.owner, target.name, pull.number, autoMergeComment(as, pull.sha));
  } catch (error) {
    deps.recent.note(WHERE, `the comment on ${pull.repo}#${pull.number} that Autopilot merged it by itself was not left: ${safeReason(error)}`);
  }
}

/** The merges made, written down at once; the note made before them stays until each is said on GitHub. Throws when the bucket cannot be written. */
async function keepMerged(objects: ConditionalObjects, key: string, merged: readonly { repo: string; number: number }[], as: string | null, at: string): Promise<void> {
  await changeDoc(objects, (doc) => {
    const fresh = merged.filter((pull) => !doc.merged.some((one) => pullName(one.repo, one.number) === pullName(pull.repo, pull.number)));
    if (fresh.length === 0) return null;
    return { ...doc, merged: [...doc.merged, ...fresh.map((pull) => ({ repo: pull.repo, number: pull.number, ticket: key, as, at }))] };
  });
}

/**
 * Marks the note made before a merge: the request for one of its pull requests goes now. Throws
 * when the note is gone, or the bucket cannot be written: then no request is sent.
 */
async function markSent(objects: ConditionalObjects, key: string, noteAt: string, part: PartRef, at: string): Promise<void> {
  const name = pullName(`${part.target.owner}/${part.target.name}`, part.number);
  await changeDoc(objects, (doc) => {
    const index = doc.pending.findIndex((one) => one.ticket === key && one.at === noteAt);
    if (index === -1) throw new Error("the note of the merge is gone");
    const note = doc.pending[index]!;
    if (!note.pulls.some((pull) => pullName(pull.repo, pull.number) === name)) throw new Error("the note does not name the pull request");
    const pending = [...doc.pending];
    pending[index] = { ...note, pulls: note.pulls.map((pull) => (pullName(pull.repo, pull.number) === name ? { ...pull, sent: at } : pull)) };
    return { ...doc, pending };
  });
}

/** The note made before a merge, once it is done with. Throws when the bucket cannot be written. */
async function dropNote(objects: ConditionalObjects, key: string, at: string): Promise<void> {
  await changeDoc(objects, (doc) => {
    const pending = doc.pending.filter((one) => !(one.ticket === key && one.at === at));
    return pending.length === doc.pending.length ? null : { ...doc, pending };
  });
}

/**
 * Looks at one ticket and merges it when the rule says so, holding the lease on its posts: read
 * afresh, as a merge reads it, then merged by mergeFeature at the commits read, for the run's
 * person, with the rule met once more at each part's merge and the pause and the switch read just
 * before each merge call. The merge is noted before it is made, and what it merged written down as
 * soon as it answers, before the ticket is let go; then each pull request merged gets Autopilot's
 * comment, and the note is done with. Never throws for what GitHub, Linear or the bucket say: that
 * is a reason.
 */
export async function autoMergeTicket(deps: Deps, key: string): Promise<Tried> {
  const objects = deps.ui.development.writes;
  if (!objects) return { outcome: "busy" };
  const lease = await takePostLease(deps, objects, key, { tries: 1, ms: AUTO_LEASE_MS, merge: true });
  if (!lease) return { outcome: "busy" };
  const hold = (reason: string, on: string | null = null, transient = false, again = false): Tried => ({
    outcome: "held",
    reason,
    on,
    transient,
    ...(again ? { again: true as const } : {}),
    merged: [],
    as: null,
  });
  try {
    // The switch afresh, with the time it was last turned on: turned off since the look began, nothing starts.
    const kept = (await runAutoKeptNow(deps, WHERE)).autoMerge;
    if (!kept.on) return { outcome: "busy" };
    const turnedOn = kept.at === null ? Number.NaN : Date.parse(kept.at);
    const since = Number.isFinite(turnedOn) ? turnedOn : null;
    let gate: MergeGate | null;
    try {
      gate = await gateFor(deps, key, WHERE);
    } catch (error) {
      deps.recent.note(WHERE, `${key} could not be looked at: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
      return hold("Linear could not be asked about the ticket just now.", null, true);
    }
    if (!gate) return hold("The ticket is no longer one of Autopilot's in Linear.");
    let parts: AutoPart[];
    try {
      parts = gate.refused === null ? await Promise.all(gate.open.map((part) => freshPart(deps, part, gate.runs))) : [];
    } catch (error) {
      deps.recent.note(WHERE, `GitHub could not be asked about ${key}'s pull requests: ${safeReason(error)}`);
      return hold(GITHUB_UNREACHED, null, true);
    }
    // A question that cannot be read is not taken as none: nobody presses here.
    let pending: boolean | null = false;
    if (gate.refused === null) {
      try {
        pending = (await pendingOf(deps, key, gate.runs ?? [], true)) !== null;
      } catch (error) {
        deps.recent.note(WHERE, `whether a question of ${key}'s waits could not be read: ${safeReason(error)}`);
        pending = null;
      }
    }
    const verdict = autoMergeRule({ refused: gate.refused, lastRunStopped: gate.lastRunStopped === true, pending, parts, since, nowMs: deps.now() });
    if (!verdict.merge) return hold(verdict.wait, verdict.on, verdict.transient, verdict.again === true);
    const who = await autoPresser(deps, gate.runs ?? [], gate.open.map((part) => part.target));
    if ("wait" in who) return hold(who.wait, null, who.transient, who.again === true);
    // Paused since the look began: nothing is merged by itself.
    const paused = await pausedNow(deps);
    if (paused) return hold(paused.wait, null, true);
    // No worker of the ticket is running, by the runner's own word, not the notes'.
    const going = await workerGoing(deps, key, gate.runs ?? []);
    if (going) return hold(going, null, true);

    const pulls: MergeRequest[] = gate.open.map((part, index) => ({
      repo: `${part.target.owner}/${part.target.name}`,
      number: part.number,
      sha: parts[index]!.pull!.headSha,
      ...(verdict.noChecks[index] ? { noChecks: true } : {}),
    }));
    // Noted before it is made: a merge whose answer is never written down is set right by a later look.
    const noteAt = new Date(deps.now()).toISOString();
    try {
      await changeDoc(objects, (doc) => ({
        ...doc,
        // A note left by an earlier look at the ticket stays until it is set right.
        pending: [
          ...doc.pending,
          { ticket: key, pulls: pulls.map((pull) => ({ repo: pull.repo, number: pull.number })), as: who.as, by: who.presser.login, at: noteAt },
        ],
      }));
    } catch (error) {
      deps.recent.note(WHERE, `${key} was not merged: the note of its merge could not be kept first: ${safeReason(error)}`);
      return hold("Autopilot could not keep a note of the merge just now.", null, true);
    }
    const by = who.as === null ? "Autopilot, in its GitHub App's name," : `Autopilot, in ${who.as}'s name,`;
    /** What held a part at the merge's own moment, by its words: how it is looked at again. */
    const waits = new Map<string, PartWait>();
    const said = (wait: PartWait | null): string | null => {
      if (wait) waits.set(wait.wait, wait);
      return wait?.wait ?? null;
    };
    // The rule again, on what the merge itself reads of each part just before it merges it.
    const check = async (at: PartRef, pull: FreshPull | null, own: Own, github: { needs: GitHubNeeds | undefined; sure: boolean }, workflows: boolean | null, runs: readonly FeatureRun[] | null) => {
      const part: AutoPart = {
        name: partName({ repo: at.target.key, number: at.number }),
        pull,
        own,
        workflows,
        github: github.needs,
        sure: github.sure,
        fixing: await fixingOf(deps, at),
        word: await wordSeen(deps, at),
        runs: autoRunsOf(runs, at.target.key),
      };
      return said(partWait(part, deps.now(), since));
    };
    // The very last look, right before each merge request with its token in hand (and before the
    // one after a renewed token): the note marked first, then enough of the hold on the ticket,
    // the pause, and the switch as the look began with it. Any of it not so: nothing is sent.
    const last = async (part: PartRef) => {
      try {
        await markSent(objects, key, noteAt, part, new Date(deps.now()).toISOString());
      } catch (error) {
        deps.recent.note(WHERE, `${key}'s merge of ${part.target.name}#${part.number} was not sent: it could not be noted as being sent: ${safeReason(error)}`);
        return said({ wait: MARK_UNWRITTEN, transient: true });
      }
      if (deps.now() > lease.until - POST_MARGIN_MS) return said({ wait: LEASE_SHORT, transient: true });
      const pause = await pausedNow(deps);
      if (pause) return said(pause);
      try {
        const now = (await readRunAuto(deps.ui.store)).autoMerge;
        return said(now.on && now.at === kept.at ? null : { wait: AUTO_CHANGED, transient: true });
      } catch (error) {
        deps.recent.note(WHERE, `Settings, Runs' switches could not be read again: ${safeReason(error)}`);
        return said({ wait: SWITCH_UNREAD, transient: true });
      }
    };
    const response = await mergeFeature(key, { pulls }, by, deps, { presser: who.presser, auto: { lease, check, last } });
    const answer = wordsOf(response);
    const merged = Array.isArray(answer.merged) ? (answer.merged as { repo: string; number: number }[]) : [];
    const failed = isRecord(answer.failed) ? (answer.failed as { repo: string; number: number; reason: string }) : null;
    // Written down at once, before the ticket is let go: never shown as a person's press.
    let written = true;
    try {
      await keepMerged(objects, key, merged, who.as, new Date(deps.now()).toISOString());
      docs.delete(deps);
    } catch (error) {
      written = false;
      deps.recent.note(WHERE, `what Autopilot merged of ${key} could not be written down; a later look sets it right: ${safeReason(error)}`);
    }
    for (const pull of pulls) {
      if (merged.some((one) => pullName(one.repo, one.number) === pullName(pull.repo, pull.number))) await tellOnGitHub(deps, pull, who.as);
    }
    // Done with the note, unless what was merged is not written down, or GitHub may have taken a merge it did not answer.
    if (written && failed?.reason !== GITHUB_UNREACHED) {
      await dropNote(objects, key, noteAt).catch((error: unknown) => deps.recent.note(WHERE, `the note of ${key}'s merge was left for a later look: ${safeReason(error)}`));
    }
    if (response.statusCode !== 200) {
      return { outcome: "refused", reason: text(answer.error) ? `The merge was refused: ${answer.error}.` : "The merge was refused.", on: null, transient: false, merged, as: who.as };
    }
    const refused = text(answer.refused) ? answer.refused : null;
    if (failed === null && refused === null && merged.length === pulls.length) return { outcome: "merged", merged, as: who.as };
    // A refusal in the words a press is told ("Sign in again to merge.") is said of the run's person.
    const words = refused ?? failed?.reason ?? "The merge did not go through.";
    const as = (Object.keys(MERGE_AS_WORDS) as ActAsWhy[]).find((why) => MERGE_AS_WORDS[why] === words);
    const reason = as && who.presser.id !== null ? asWords(who.presser.login, as) : words;
    const on = failed && pulls.length > 1 ? partName({ repo: targetOf(failed.repo)?.key ?? failed.repo, number: failed.number }) : null;
    // What may be different a minute later (GitHub or a permission not read, a hold of the rule's that
    // passes by itself) is looked at again: anything else GitHub said is kept until something changes.
    const how = waits.get(reason);
    const transient = how?.transient === true || [GATE_UNREAD, GITHUB_UNREACHED, PERMISSION_UNREAD].includes(reason) || reason.startsWith("Autopilot's hold on the ticket");
    const again = how?.again === true;
    // Left as a press leaves it: the parts merged stay merged, and the rest wait with the reason.
    const left = gate.open.flatMap((part, index) =>
      merged.some((one) => one.number === part.number && targetOf(one.repo)?.key === part.target.key) || !parts[index]!.pull
        ? []
        : [{ repo: `${part.target.owner}/${part.target.name}`, pull: parts[index]!.pull!, word: parts[index]!.word }],
    );
    const sig = merged.length > 0 && left.length > 0 ? autoSignature(left, parts[0]!.own) : undefined;
    return {
      outcome: transient || again ? "held" : "refused",
      reason,
      on,
      transient,
      ...(again ? { again: true as const } : {}),
      merged,
      as: who.as,
      ...(sig ? { sig } : {}),
    };
  } finally {
    await releasePostLease(deps, objects, lease);
  }
}

/** Whether Autopilot is paused now, as a hold: unreadable holds too. Null when it is not. Never throws. */
async function pausedNow(deps: Deps): Promise<PartWait | null> {
  try {
    return (await readPause(deps.ui.store)).paused ? { wait: AUTO_PAUSED, transient: true } : null;
  } catch (error) {
    deps.recent.note(WHERE, `the pause switch could not be read: ${safeReason(error)}`);
    return { wait: PAUSE_UNREAD, transient: true };
  }
}

/**
 * Why nothing is merged while a worker started for the ticket runs, or null when none does. The
 * runner is asked itself (LauncherPort.findForIssue): the notes show a run only once its launch
 * has said so on the ticket, and a launch that died between the two leaves a worker at work that
 * no note shows. One whose run has ended on the ticket is on its way out, and does not count.
 */
async function workerGoing(deps: Deps, key: string, runs: readonly FeatureRun[]): Promise<string | null> {
  try {
    for (const taskArn of await deps.launcher.findForIssue(key)) {
      // One the runner cannot describe may be seconds old: it counts.
      const state = await deps.launcher.describe(taskArn);
      if (state?.lastStatus === "STOPPED") continue;
      const runId = state?.runId;
      if (runId !== undefined && runs.some((run) => run.runId === runId && run.endedAt !== null)) continue;
      return WORKER_GOING;
    }
    return null;
  } catch (error) {
    deps.recent.note(WHERE, `whether a run of ${key} is still going could not be asked: ${safeReason(error)}`);
    return WORKERS_UNREAD;
  }
}

/** How long after its mark a merge GitHub made is still taken as the one marked: the merge request's own time limit, and a margin for the clocks. */
export const AUTO_SENT_MS = 20_000 + 60_000;
/** The most notes one look sets right, least recently tried first. */
export const AUTO_SETTLE_PER_TICK = 3;
/** A note that cannot be settled is dropped after this. */
const NOTE_KEPT_MS = 24 * 60 * 60_000;

/** Whether a pull request has the comment of Autopilot's own account that says it merged it by itself. */
function toldOnGitHub(pull: Pick<OpenPull, "comments">, app: string | null): boolean {
  return pull.comments.some(
    (comment) => app !== null && comment.author?.bot === true && comment.author.login.toLowerCase() === app.toLowerCase() && comment.body.includes(AUTO_MERGE_MARK),
  );
}

/** A login as GitHub may give it, a bot's with or without "[bot]". */
const loginOf = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");

/** What setting one note right came to. */
interface Settled {
  note: AutoPending;
  /** Done with: settled, or a day old. Otherwise it is tried again later. */
  done: boolean;
  /** The merges it found were Autopilot's. */
  found: AutoMergeEntry[];
  /** Those of them with no comment of Autopilot's own account yet. */
  tell: { pull: MergeRequest; as: string | null }[];
}

const sameNote = (a: AutoPending, b: AutoPending) => a.ticket === b.ticket && a.at === b.at;

/**
 * The notes made before merges whose answer was never written down, or whose comment was never
 * left (the function's time ran out, a write failed), set right, AUTO_SETTLE_PER_TICK at most and
 * the least recently tried first, while `enough` says there is time. Each pull request by its own
 * merge record (insights-days.ts, keepMerge); without one, only where its note was marked just
 * before the merge request went (markSent): GitHub merged it between the mark (to its second, as
 * GitHub gives a merge's time) and AUTO_SENT_MS after it, and, where GitHub names who merged it,
 * in the name it was sent in. Then it is Autopilot's, and its record is written as such. With no
 * mark, nothing was sent: nothing is claimed, and nothing said. A note is left for a later look
 * while any of it cannot be read, and dropped after a day.
 */
async function settlePending(deps: Deps, objects: ConditionalObjects, pending: readonly AutoPending[], enough: () => boolean): Promise<Settled[]> {
  const settled: Settled[] = [];
  const triedAt = (one: AutoPending) => Date.parse(one.tried ?? one.at) || 0;
  // Still the merge's own time: its lease may be held.
  const due = pending.filter((one) => deps.now() - (Date.parse(one.at) || 0) >= AUTO_LEASE_MS).sort((a, b) => triedAt(a) - triedAt(b));
  for (const one of due.slice(0, AUTO_SETTLE_PER_TICK)) {
    if (enough()) break;
    const age = deps.now() - (Date.parse(one.at) || 0);
    // A day old: done with, before anything is asked for it.
    if (age >= NOTE_KEPT_MS) {
      settled.push({ note: one, done: true, found: [], tell: [] });
      continue;
    }
    try {
      const mine: AutoMergeEntry[] = [];
      const told: { pull: MergeRequest; as: string | null }[] = [];
      for (const [index, ref] of one.pulls.entries()) {
        // A note of several pull requests is left for a later look once the time is used: what it wrote down so far stays.
        if (index > 0 && enough()) throw new Error("the look's time was used before all of it was read");
        const target = targetOf(ref.repo);
        const [owner = "", name = ""] = ref.repo.split("/");
        const key = pullMergeKey(owner, name, ref.number);
        if (!target || key === null) continue;
        const kept = readPullMerge((await objects.getJsonTagged(key))?.value);
        // Merged otherwise (a press, after a fix): not Autopilot's by itself.
        if (kept !== null && !(kept.how === "auto" && kept.ticket === one.ticket)) continue;
        // No record of its own and no mark: the request was never sent.
        if (kept === null && ref.sent === undefined) continue;
        const pull = await readerOf(deps, target.owner, target.name).pull(ref.number);
        let at: number;
        if (kept !== null) at = kept.mergedAt;
        else {
          const sent = Date.parse(ref.sent!);
          const mergedAt = pull?.state === "merged" && pull.mergedAt ? Date.parse(pull.mergedAt) : Number.NaN;
          // GitHub gives the time of a merge to the second, cut short: the mark's time is taken to its second too.
          if (!Number.isFinite(sent) || !(mergedAt >= Math.floor(sent / 1000) * 1000 && mergedAt <= sent + AUTO_SENT_MS)) continue;
          // Merged in another name than it was sent in: a person's merge, not this one.
          if (pull!.mergedBy) {
            const expected = one.as ?? (await appLoginOf(deps));
            if (expected === null) throw new Error("the App's own account could not be read");
            if (loginOf(pull!.mergedBy) !== loginOf(expected)) continue;
          }
          at = mergedAt;
          await keepMerge(deps, { owner, name, number: ref.number, ticket: one.ticket, by: one.by ?? pull?.mergedBy ?? one.as ?? "Autopilot", how: "auto", at });
          if (readPullMerge((await objects.getJsonTagged(key))?.value) === null) throw new Error(`the merge record of ${ref.repo}#${ref.number} could not be written`);
        }
        mine.push({ repo: ref.repo, number: ref.number, ticket: one.ticket, as: one.as, at: new Date(at).toISOString() });
        const own = pull ? await ownOf(deps, [pull], true) : null;
        if (pull && !toldOnGitHub(pull, own?.app ?? null)) told.push({ pull: { repo: ref.repo, number: ref.number, sha: pull.headSha }, as: one.as });
      }
      settled.push({ note: one, done: true, found: mine, tell: told });
    } catch (error) {
      settled.push({ note: one, done: false, found: [], tell: [] });
      deps.recent.note(WHERE, `what was merged of ${one.ticket} could not be read: ${safeReason(error)}`);
    }
  }
  return settled;
}

// --- The tick's look -------------------------------------------------------------------------

/** How long after a look that held a ticket for something that may pass by itself it is looked at again: 1, 2, 4… minutes, an hour at most. */
export const waitAfter = (looks: number): number => Math.min(AUTO_WAIT_MAX_MS, 60_000 * 2 ** Math.max(0, looks - 1));

/** What the look needs. Tests give their own. */
export interface AutoMergeLook {
  home: (deps: Deps) => Promise<{ gates: readonly { kind: string }[] }>;
  signature: (deps: Deps, gate: TicketGate) => Promise<string | null>;
  merge: (deps: Deps, key: string) => Promise<Tried>;
}

const LOOK: AutoMergeLook = {
  home: (deps) => loadHome(deps, 60_000),
  signature: signatureOf,
  merge: autoMergeTicket,
};

/** Whether a ticket whose signature is `sig` is looked at now, after the look kept for it. */
function dueNow(deps: Deps, entry: AutoLook | undefined, sig: string): boolean {
  if (entry === undefined || entry.sig !== sig) return true;
  // The same as at the last look: only what may pass by itself, or be met where no list shows it, is looked at again, after a wait.
  const since = deps.now() - (Date.parse(entry.at) || 0);
  return entry.outcome === "held" && ((entry.transient && since >= waitAfter(entry.looks)) || (entry.again && since >= AUTO_AGAIN_MS));
}

/**
 * The tick's look (see above): reads the switch, and with it on and Autopilot not paused, sets
 * right a few notes of merges whose answer was never written down, then goes through the tickets
 * ready to merge, the least recently tried first: each one's signature read and, when it is due,
 * the ticket looked at there and then, at most AUTO_PER_TICK looks. Nothing more is started once
 * the look has taken AUTO_BUDGET_MS, or with less than AUTO_RESERVE_MS of the function's time
 * left (`timeLeft`, when Lambda says): what it did is written in what is left. Gives what it
 * merged, for the tick's outcome: empty when nothing. Never throws.
 */
export async function autoMerges(deps: Deps, look: AutoMergeLook = LOOK, timeLeft?: () => number): Promise<string> {
  const objects = deps.ui.development.writes;
  if (!objects) return "";
  const kept = await runAutoKeptNow(deps, WHERE);
  if (!kept.autoMerge.on) return "";
  // Paused, nothing is merged by itself, and no look is made; a pause that cannot be read holds too.
  try {
    if ((await readPause(deps.ui.store)).paused) return "";
  } catch (error) {
    deps.recent.note(WHERE, `the pause switch could not be read, so nothing is merged by itself: ${safeReason(error)}`);
    return "";
  }
  const began = deps.now();
  const enough = () => deps.now() - began > AUTO_BUDGET_MS || (timeLeft !== undefined && timeLeft() < AUTO_RESERVE_MS);
  try {
    const home = await look.home(deps);
    const waiting = home.gates.filter((gate): gate is TicketGate => gate.kind === "ready_to_merge");
    const before = readDoc((await objects.getJsonTagged(AUTO_MERGE_KEY))?.value ?? null);
    const tried: Record<string, string> = {};
    const done: { key: string; sig: string; tried: Exclude<Tried, { outcome: "busy" }> }[] = [];
    const lookAt = async (key: string, sig: string) => {
      tried[key] = new Date(deps.now()).toISOString();
      let result: Tried;
      try {
        result = await look.merge(deps, key);
      } catch (error) {
        deps.recent.note(WHERE, `${key} could not be looked at: ${safeReason(error)}`);
        result = { outcome: "held", reason: "Autopilot could not look at it just now.", on: null, transient: true, merged: [], as: null };
      }
      if (result.outcome !== "busy") done.push({ key, sig, tried: result });
    };
    // A ticket the look before found due with no time left for it: looked at first, its signature
    // not read again (the look reads everything afresh), so that reads that take the look's whole
    // time keep neither it nor the tickets after it waiting.
    const deferred = before.next !== null && waiting.some((gate) => gate.ticketKey === before.next!.key) ? before.next : null;
    const first = deferred !== null && !enough() ? deferred.key : null;
    if (deferred !== null && first !== null) await lookAt(deferred.key, deferred.sig);
    /** What this look found due with no time left for it. */
    let next: AutoMergeDoc["next"] = null;

    // Merges whose answer was never written down, or never said on GitHub, set right: a few at a time.
    const settled = await settlePending(deps, objects, before.pending, enough);

    // The least recently tried first: one whose signature cannot be read goes to the back with the rest.
    const lastTried = (key: string) => Date.parse(before.tried[key] ?? "") || -1;
    const order = [...waiting].sort((a, b) => lastTried(a.ticketKey) - lastTried(b.ticketKey));
    for (const gate of order) {
      if (done.length >= AUTO_PER_TICK || enough()) break;
      const key = gate.ticketKey;
      if (key === first) continue;
      tried[key] = new Date(deps.now()).toISOString();
      const sig = await look.signature(deps, gate).catch(() => null);
      if (sig === null || !dueNow(deps, before.looks[key], sig)) continue;
      if (enough()) {
        // Due, and no time left to look at it: the next look begins with it.
        next = { key, sig };
        break;
      }
      // A merge going on when the switch is turned off finishes; none starts after.
      if (done.length > 0 && !(await runAutoKeptNow(deps, WHERE)).autoMerge.on) break;
      await lookAt(key, sig);
    }

    const waitingKeys = new Set(waiting.map((gate) => gate.ticketKey));
    const now = new Date(deps.now()).toISOString();
    // Only the copy whose write takes a note away says on GitHub what it found: decided in the write itself.
    let claimed: Settled[] = [];
    await changeDoc(objects, (doc) => {
      claimed = settled.filter((one) => one.done && doc.pending.some((note) => sameNote(note, one.note)));
      const looks: Record<string, AutoLook> = {};
      // A ticket no longer ready to merge leaves the list: what it came to is said by its merges.
      for (const [key, entry] of Object.entries(doc.looks)) if (waitingKeys.has(key)) looks[key] = entry;
      const merged = [...doc.merged];
      const add = (entry: AutoMergeEntry) => {
        if (!merged.some((one) => pullName(one.repo, one.number) === pullName(entry.repo, entry.number))) merged.push(entry);
      };
      for (const entry of claimed.flatMap((one) => one.found)) add(entry);
      // The notes set right above are done; one that could not be is tried again after the others.
      const pending = doc.pending
        .filter((note) => !claimed.some((one) => sameNote(one.note, note)))
        .map((note) => (settled.some((one) => !one.done && sameNote(one.note, note)) ? { ...note, tried: now } : note));
      for (const { key, sig: seen, tried: result } of done) {
        const sig = result.outcome !== "merged" && result.sig !== undefined ? result.sig : seen;
        const prior = looks[key];
        const reason = result.outcome === "merged" ? null : result.reason;
        const same = prior !== undefined && prior.sig === sig && prior.reason === reason;
        looks[key] = {
          sig,
          at: now,
          outcome: result.outcome,
          reason,
          on: result.outcome === "merged" ? null : result.on,
          transient: result.outcome === "held" && result.transient,
          again: result.outcome === "held" && result.again === true,
          looks: same ? prior.looks + 1 : 1,
        };
        // Written down by the look at the ticket already, unless that write failed.
        for (const pull of result.merged) add({ repo: pull.repo, number: pull.number, ticket: key, as: result.as, at: now });
      }
      const triedNow: Record<string, string> = {};
      for (const [key, at] of Object.entries({ ...doc.tried, ...tried })) if (waitingKeys.has(key)) triedNow[key] = at;
      // What this look left for the next; else what was left for this one and it had no time for; gone once looked at, or no longer waiting.
      const left = first !== null ? null : doc.next;
      const nextNow = next ?? (left !== null && waitingKeys.has(left.key) ? left : null);
      const unchanged =
        done.length === 0 &&
        settled.length === 0 &&
        merged.length === doc.merged.length &&
        Object.keys(looks).length === Object.keys(doc.looks).length &&
        JSON.stringify(triedNow) === JSON.stringify(doc.tried) &&
        JSON.stringify(nextNow) === JSON.stringify(doc.next);
      return unchanged ? null : { v: 1, looks, merged, pending, tried: triedNow, next: nextNow };
    });
    docs.delete(deps);
    // Said on GitHub once it is written down, once for each pull request: a merge set right above whose comment was never left.
    const told = new Set<string>();
    for (const { pull, as } of claimed.flatMap((one) => one.tell)) {
      const name = pullName(pull.repo, pull.number);
      if (told.has(name)) continue;
      told.add(name);
      await tellOnGitHub(deps, pull, as);
    }
    const said = done.flatMap(({ key, tried: result }) =>
      result.merged.length > 0 ? [`merged ${result.merged.map((pull) => `${pull.repo}#${pull.number}`).join(", ")} of ${key} by itself`] : [],
    );
    for (const { key, tried: result } of done) {
      if (result.outcome !== "merged") deps.recent.note(WHERE, `${key} waits: ${result.on ? `${result.on}: ` : ""}${result.reason}`);
    }
    return said.join("; ");
  } catch (error) {
    deps.recent.note(WHERE, `the look for tickets to merge failed: ${safeReason(error)}`);
    return "";
  }
}

// --- The ticket's page -----------------------------------------------------------------------

/** Said on the page when the document of the looks could not be read. */
const LOOKS_UNREAD = "Autopilot could not read its last look at it just now.";

/**
 * What the ticket's page says by Merge while the switch is on: that Autopilot is paused; else the
 * rule on what the page read (kept a few seconds), then for whom; that the look cannot read the
 * pull requests as it reads them, when it cannot; a look that held it or was refused at the same
 * signature says its own reason, read afresh at its look, and, when the page finds that reason gone
 * while the look comes back to it only after a while, when it looks again. It never says Autopilot
 * merges it where the look would not: only `waits: null` holds back the ready-to-merge alert.
 */
export async function autoMergeLine(
  deps: Deps,
  key: string,
  ticket: Omit<AutoTicket, "nowMs">,
  refs: readonly PartRef[],
  runs: readonly FeatureRun[],
): Promise<AutoMergeLine> {
  try {
    if ((await readPause(deps.ui.store)).paused) return { waits: AUTO_PAUSED, on: null, as: null };
  } catch {
    return { waits: PAUSE_UNREAD, on: null, as: null };
  }
  const verdict = autoMergeRule(ticket);
  if (!verdict.merge) return { waits: verdict.wait, on: verdict.on, as: null };
  const who = await autoPresser(deps, runs, refs.map((ref) => ref.target));
  if ("wait" in who) return { waits: who.wait, on: null, as: null };
  // The look's own signature, with Autopilot's record of Codex's word as the rule read it above.
  const words = new Map(refs.map((ref, index): [string, CodexWordSeen] => [refKey(ref), ticket.parts[index]?.word ?? "unread"]));
  const sig = await signatureFor(deps, refs, words);
  if (sig === null) return { waits: SIGNATURE_UNREAD, on: null, as: null };
  let looked: AutoLook | undefined;
  try {
    looked = (await autoMergeDoc(deps, true)).looks[key];
  } catch {
    return { waits: LOOKS_UNREAD, on: null, as: null };
  }
  if (looked && looked.sig === sig && looked.outcome !== "merged" && looked.reason !== null) {
    const waits = looked.again ? `At Autopilot's last look: ${looked.reason} It looks again within the hour.` : looked.reason;
    return { waits, on: looked.on, as: who.as };
  }
  return { waits: null, on: null, as: who.as };
}

/**
 * What the page needs of one open part to put it to the rule: what it read, whether GitHub's rules
 * are sure, and what only the rule reads (the repository's workflows from a read within their keep
 * time, the record of a fix of its conflicts, Autopilot's own record of Codex's word).
 */
export async function pagePart(
  deps: Deps,
  part: { name: string; target: RepoTarget; number: number },
  pull: PullDetailFacts | null,
  own: Own,
  github: GitHubNeeds | undefined,
  sure: boolean,
  fixing: boolean,
  runs: readonly FeatureRun[],
): Promise<AutoPart> {
  return {
    name: part.name,
    pull,
    own,
    workflows: await runsWorkflowsNow(deps, part.target.key),
    github,
    sure,
    fixing: fixing ? true : await fixingOf(deps, part),
    word: await wordSeen(deps, part),
    runs: autoRunsOf(runs, part.target.key),
  };
}
