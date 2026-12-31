import { CODEX_WORD_VERDICTS, bucketKeyPartWithin, isRecord, type CodexWordVerdict, type RepoTarget } from "@autopilot/core";
import type { Deps } from "../../ports";
import type { ConditionalObjects } from "../settings/lease";
import { AGAIN, untilWritten } from "../tickets/record";

/**
 * Codex's word on a pull request, as Autopilot keeps it itself: the run or task that reviewed it,
 * the commit Codex read, and its verdict, with when the API kept it, by the API's own clock. Its
 * comment on GitHub is the timeline, not the decision: anyone who may write to the repository can
 * change or delete the comments of Autopilot's account there, so only this record lets Autopilot
 * merge by itself (auto-merge.ts), and only while the newest comment says the same.
 *
 * One per pull request, the newest over the one before. Two writers, and the record says which: a
 * coding run's code review (POST /runs/review, tasks/run-review.ts), which counts only for a
 * ticket whose runs include that run, and Ask Codex's result (tasks/review.ts), tied to the pull
 * request by its task's signed claims. Each writer keeps the word before it leaves its comment,
 * so a comment on GitHub is never ahead of the record.
 *
 * The record never goes back: it remembers the words it took before, and one of those sent again
 * (a report retried after a newer review was taken) changes nothing. The current word sent again
 * keeps the time it was first taken: "after the switch was turned on" goes by that time.
 */
export interface CodexWord {
  v: 1;
  /** owner/name */
  repo: string;
  pull: number;
  /** The run or review task whose review it is: its comment's mark names it. */
  runId: string;
  /**
   * Who kept it: a coding run's code review ("run"), which any run of the repository may hand in
   * for any of its pull requests, so it counts only for a ticket whose own runs include `runId`;
   * or Ask Codex's result ("ask"), whose task's signed claims name this very pull request.
   */
  by: CodexWordBy;
  /** The commit Codex read. Null: not known, and such a word never lets a merge go by itself. */
  sha: string | null;
  verdict: CodexWordVerdict;
  /** ISO 8601: when the API first took it. */
  at: string;
  /** The words it took before and has since replaced, oldest first, never taken again: all of the last CODEX_WORD_REPLAY_MS, and CODEX_WORDS_REPLACED of those before. */
  replaced?: CodexWordTaken[];
}

/** A word the record took, by what tells one review from another, and when it was first taken. */
export type CodexWordTaken = Pick<CodexWord, "by" | "runId" | "sha" | "verdict" | "at">;

/** Who kept a Codex word: a coding run's code review, or Ask Codex's result. */
export type CodexWordBy = "run" | "ask";

/** The most replaced words a record remembers of those taken longer ago than CODEX_WORD_REPLAY_MS. */
export const CODEX_WORDS_REPLACED = 50;
/**
 * A replaced word taken within this long is remembered whatever their number: well past the time
 * a task may send its report again (a review task's token lasts 45 minutes), so no number of newer
 * reviews makes the record forget one that can still come back.
 */
export const CODEX_WORD_REPLAY_MS = 2 * 60 * 60_000;

/** What became of a word sent to the record. */
export type CodexWordKept =
  /** Taken: it is the current word now, with the API's time. */
  | "taken"
  /** The current word, sent again: it keeps its time. */
  | "same"
  /** A word the record took before and has since replaced: nothing changed. */
  | "replaced";

/** Where a pull request's Codex word is kept. */
export const codexWordKey = (target: Pick<RepoTarget, "owner" | "name">, pull: number): string =>
  `config/codex-words/${bucketKeyPartWithin(target.owner, 60)}/${bucketKeyPartWithin(target.name, 80)}/${pull}.json`;

const RUN_ID = /^[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const REPO_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

/** A kept word, when it is one. Null otherwise. */
export function readCodexWord(value: unknown): CodexWord | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const { repo, pull } = value;
  if (typeof repo !== "string" || !REPO_NAME.test(repo)) return null;
  if (typeof pull !== "number" || !Number.isInteger(pull) || pull < 1) return null;
  const word = takenOf(value);
  if (word === null) return null;
  // What it replaced, all of it or none: a list it cannot read would let an old report back in.
  const replaced: CodexWordTaken[] = [];
  if (value.replaced !== undefined) {
    if (!Array.isArray(value.replaced)) return null;
    for (const one of value.replaced) {
      const taken = takenOf(one);
      if (taken === null) return null;
      replaced.push(taken);
    }
  }
  return { v: 1, repo, pull, ...word, replaced };
}

function takenOf(value: unknown): CodexWordTaken | null {
  if (!isRecord(value)) return null;
  const { runId, by, sha, verdict, at } = value;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return null;
  if (by !== "run" && by !== "ask") return null;
  if (sha !== null && (typeof sha !== "string" || !SHA.test(sha))) return null;
  if (!CODEX_WORD_VERDICTS.includes(verdict as CodexWordVerdict)) return null;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  return { by, runId, sha, verdict: verdict as CodexWordVerdict, at };
}

/** Whether two words are the same review's: who kept it, the run, the commit and the verdict. */
const sameReview = (a: Omit<CodexWordTaken, "at">, b: Omit<CodexWordTaken, "at">) => a.by === b.by && a.runId === b.runId && a.sha === b.sha && a.verdict === b.verdict;

/**
 * Keeps Codex's word on a pull request over the one before, stamped with the API's time now, and
 * the one before among those it replaced. The current word sent again (a report sent twice)
 * keeps the time it was first taken; a word it replaced, sent again, changes nothing. Throws when
 * the bucket cannot be written.
 */
export async function keepCodexWord(
  deps: Pick<Deps, "now" | "sleep">,
  objects: ConditionalObjects,
  word: Omit<CodexWord, "v" | "at" | "replaced">,
): Promise<CodexWordKept> {
  const key = codexWordKey(ownerName(word.repo), word.pull);
  let kept: CodexWordKept = "taken";
  await untilWritten(deps, async () => {
    const read = await objects.getJsonTagged(key);
    const before = readCodexWord(read?.value ?? null);
    if (before !== null && sameReview(before, word)) {
      kept = "same";
      return true;
    }
    if (before?.replaced?.some((one) => sameReview(one, word))) {
      kept = "replaced";
      return true;
    }
    kept = "taken";
    const now = deps.now();
    const replaced = before === null ? [] : [...(before.replaced ?? []), { by: before.by, runId: before.runId, sha: before.sha, verdict: before.verdict, at: before.at }];
    // Oldest first as they were taken: every one that may still be sent again, and the newest of those before.
    const mayReturn = (one: CodexWordTaken) => now - Date.parse(one.at) < CODEX_WORD_REPLAY_MS;
    const remembered = [...replaced.filter((one) => !mayReturn(one)).slice(-CODEX_WORDS_REPLACED), ...replaced.filter(mayReturn)];
    const next: CodexWord = { v: 1, ...word, at: new Date(now).toISOString(), replaced: remembered };
    const condition = read === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: read.etag };
    return (await objects.putJsonIf(key, next, condition)) !== null ? true : AGAIN;
  });
  return kept;
}

const ownerName = (repo: string): { owner: string; name: string } => {
  const [owner = "", name = ""] = repo.split("/");
  return { owner, name };
};

/** What the rule reads of a pull request's Codex word: the word, none (null), or that it could not be read. */
export type CodexWordSeen = CodexWord | null | "unread";

/**
 * Autopilot's own record of Codex's word on one pull request, read now. Null when none is kept,
 * or what is kept is not one of this repository's and pull request's. Throws when it cannot be
 * read.
 */
export async function codexWordOf(deps: Deps, target: Pick<RepoTarget, "owner" | "name">, pull: number): Promise<CodexWord | null> {
  const objects = deps.ui.development.writes;
  if (!objects) return null;
  const read = await objects.getJsonTagged(codexWordKey(target, pull));
  if (read === null || read.value === null || read.value === undefined) return null;
  const word = readCodexWord(read.value);
  if (word === null) throw new Error(`Codex's word on ${target.name}#${pull} cannot be read`);
  const same = word.repo.toLowerCase() === `${target.owner}/${target.name}`.toLowerCase() && word.pull === pull;
  return same ? word : null;
}
