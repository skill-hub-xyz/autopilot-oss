import type { FeatureDetail } from "../../api/types";
import { formatAgo } from "../../lib/format";
import { pullKey, pullName } from "./conflicts";

/**
 * Written before the latest commit: Codex's verdict or Claude's explanation of a pull request
 * whose head has moved on since. Each is marked where it shows, not hidden, and the Merge confirm
 * repeats it in a line, so nobody merges on words about an older commit without knowing.
 *
 * A verdict is known to be of a commit only when its comment names it (since 2026-12-11): an
 * older one, or the one written into the pull request when it was opened, gets no mark.
 */

/** The commit a verdict or an explanation read, and when it was written. */
export interface ReadAt {
  sha: string;
  /** ISO 8601. Null when not known. */
  at: string | null;
}

/** What of one pull request was written before its latest commit. */
export interface Behind {
  pull: { repo: string; number: number };
  codex: ReadAt | null;
  explanation: ReadAt | null;
}

/** "commit abc1234, 2 h ago": the commit read, short, and how long ago it was written. */
export function readWords(read: ReadAt, now: number): string {
  const age = read.at === null ? "" : formatAgo(read.at, now);
  return `commit ${read.sha.slice(0, 7)}${age === "" ? "" : `, ${age}`}`;
}

/** Codex's verdict of a row, when it read another commit than the pull request's head. */
export function codexBehind(row: FeatureDetail["repos"][number]): ReadAt | null {
  const codex = row.evidence?.codex ?? null;
  if (!codex?.sha || !row.pull || codex.sha === row.pull.headSha) return null;
  return { sha: codex.sha, at: codex.at };
}

/** Each pull request with something written before its latest commit, by pullKey. */
export function behindOf(detail: FeatureDetail): Map<string, Behind> {
  const found = new Map<string, Behind>();
  const entry = (pull: { repo: string; number: number }) => {
    const key = pullKey(pull);
    const was = found.get(key) ?? { pull: { repo: pull.repo, number: pull.number }, codex: null, explanation: null };
    found.set(key, was);
    return was;
  };
  for (const row of detail.repos) {
    const codex = codexBehind(row);
    if (codex !== null && row.pull) entry(row.pull).codex = codex;
  }
  for (const pull of detail.explanations?.pulls ?? []) {
    const explanation = pull.explanation;
    if (explanation !== null && explanation.headSha !== pull.headSha) {
      entry(pull.pull).explanation = { sha: explanation.headSha, at: explanation.at };
    }
  }
  return found;
}

/**
 * The Merge confirm's line for one pull request, naming it. `afterPush`: the line before says the
 * ticket's stopped run pushed to it, and this one says what is older than that push.
 */
export function behindLine(behind: Behind, how: { afterPush?: boolean } = {}): string {
  const both = behind.codex !== null && behind.explanation !== null;
  const what = both ? "Codex's verdict and Claude's explanation" : behind.codex !== null ? "Codex's verdict" : "Claude's explanation";
  return how.afterPush
    ? `${pullName(behind.pull)}: ${what} ${both ? "are" : "is"} from before what that run pushed.`
    : `${pullName(behind.pull)}: ${what} ${both ? "were" : "was"} written before its latest commit.`;
}
