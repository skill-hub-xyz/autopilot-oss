import type { DiffFile, DiffHunk } from "@autopilot/core";
import { HttpError } from "@autopilot/connectors/http";
import type { Deps } from "../../ports";
import { keptRepoToken } from "../../repo-tokens";
import { readerOf } from "./facts";

/**
 * A pull request's diff as Feature detail's Files changed shows it: Git's unified diff, the one
 * GitHub gives as `application/vnd.github.diff`, read file by file.
 */

/**
 * How much of one pull request's diff one answer carries: the bytes of its hunks. A file whose
 * hunks do not fit in what is left keeps its counts, without its lines.
 */
export const DIFF_BUDGET_BYTES = 1_000_000;

/**
 * How much of all a ticket's diffs one answer carries. A Lambda answers at most 6 MB: a ticket
 * with pull requests in up to three repositories gets DIFF_BUDGET_BYTES for each, and one with
 * more shares this among them.
 */
export const ANSWER_DIFF_BYTES = 3_000_000;

/** What one pull request's diff may take in an answer that carries `count` of them. */
export const diffBudgetFor = (count: number): number => Math.min(DIFF_BUDGET_BYTES, Math.floor(ANSWER_DIFF_BYTES / Math.max(1, count)));

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Git's C-style escapes in a quoted path. */
const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * A path as Git writes it: as it is, or quoted, with C-style escapes and each byte of a name
 * that is not ASCII as three octal digits.
 */
export function unquotePath(text: string): string {
  if (!(text.length >= 2 && text.startsWith('"') && text.endsWith('"'))) return text;
  const bytes: number[] = [];
  const inner = text.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i]!;
    if (char !== "\\" || i + 1 >= inner.length) {
      bytes.push(...new TextEncoder().encode(char));
      continue;
    }
    const next = inner[i + 1]!;
    const octal = /^[0-7]{3}/.exec(inner.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(ESCAPES[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** A side of `---` or `+++`: the path without Git's "a/" or "b/", or null for /dev/null. */
function sidePath(text: string): string | null {
  // GNU diff puts a tab and a time after the name, and Git a tab after a name with spaces.
  const name = text.startsWith('"') ? unquotePath(text) : (text.split("\t")[0] ?? "");
  if (name === "/dev/null") return null;
  return name.replace(/^[ab]\//, "");
}

/**
 * The two paths of a `diff --git a/X b/Y` line. With no quotes and no rename, both are the same:
 * that is how a path with spaces is told apart. A rename's own lines say its paths for sure.
 */
function gitPaths(rest: string): { from: string; to: string } | null {
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|\S.*)$/.exec(rest) ?? /^(\S.*?) ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (quoted) {
    return { from: unquotePath(quoted[1]!).replace(/^a\//, ""), to: unquotePath(quoted[2]!).replace(/^b\//, "") };
  }
  const half = (rest.length - 5) / 2;
  if (Number.isInteger(half) && half > 0 && rest.startsWith("a/") && rest.slice(2 + half, 5 + half) === " b/") {
    const name = rest.slice(2, 2 + half);
    if (rest.slice(5 + half) === name) return { from: name, to: name };
  }
  const split = rest.indexOf(" b/");
  if (!rest.startsWith("a/") || split < 0) return null;
  return { from: rest.slice(2, split), to: rest.slice(split + 3) };
}

const hunkBytes = (hunks: readonly DiffHunk[]) =>
  hunks.reduce((sum, hunk) => sum + hunk.lines.reduce((each, line) => each + Buffer.byteLength(line) + 1, Buffer.byteLength(hunk.header)), 0);

/**
 * Each file a unified diff changes, in its order, with its hunks while they fit in `budget`
 * bytes, counted in order. `cut`: some file's lines were left out. Lines that are not Git's are
 * passed over: what is shown is only what Git said.
 */
export function filesOfDiff(diff: string, budget = DIFF_BUDGET_BYTES): { files: DiffFile[]; cut: boolean } {
  const lines = diff.split("\n");
  const files: DiffFile[] = [];
  let left = budget;
  let cut = false;
  let i = 0;
  while (i < lines.length) {
    const head = lines[i]!;
    if (!head.startsWith("diff --git ")) {
      i++;
      continue;
    }
    const named = gitPaths(head.slice("diff --git ".length));
    let from: string | null = named?.from ?? null;
    let to: string | null = named?.to ?? null;
    let added = false;
    let deleted = false;
    let renamed = false;
    let copied = false;
    let binary = false;
    i++;
    // Git's extended header, up to the first hunk or the next file.
    while (i < lines.length && !lines[i]!.startsWith("diff --git ") && !lines[i]!.startsWith("@@")) {
      const line = lines[i]!;
      i++;
      if (line.startsWith("new file mode ")) added = true;
      else if (line.startsWith("deleted file mode ")) deleted = true;
      else if (line.startsWith("rename from ")) [from, renamed] = [unquotePath(line.slice("rename from ".length)), true];
      else if (line.startsWith("rename to ")) [to, renamed] = [unquotePath(line.slice("rename to ".length)), true];
      else if (line.startsWith("copy from ")) [from, copied] = [unquotePath(line.slice("copy from ".length)), true];
      else if (line.startsWith("copy to ")) [to, copied] = [unquotePath(line.slice("copy to ".length)), true];
      else if (line.startsWith("Binary files ") || line === "GIT binary patch") binary = true;
      else if (line.startsWith("--- ")) from = sidePath(line.slice(4)) ?? from;
      else if (line.startsWith("+++ ")) to = sidePath(line.slice(4)) ?? to;
    }
    const hunks: DiffHunk[] = [];
    let additions = 0;
    let deletions = 0;
    while (i < lines.length && lines[i]!.startsWith("@@")) {
      const found = HUNK.exec(lines[i]!);
      if (!found) break;
      const hunk: DiffHunk = { header: lines[i]!, oldStart: Number(found[1]), newStart: Number(found[3]), lines: [] };
      // A count left out is one line.
      let oldLeft = found[2] === undefined ? 1 : Number(found[2]);
      let newLeft = found[4] === undefined ? 1 : Number(found[4]);
      i++;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i]!.startsWith("\\"))) {
        const line = lines[i]!;
        const mark = line[0];
        if (mark === "+") {
          newLeft--;
          additions++;
        } else if (mark === "-") {
          oldLeft--;
          deletions++;
        } else if (mark === " " || line === "") {
          // An unchanged line that was empty may have lost its space on the way.
          oldLeft--;
          newLeft--;
        } else if (mark !== "\\") {
          break;
        }
        hunk.lines.push(line === "" ? " " : line);
        i++;
      }
      hunks.push(hunk);
    }
    const path = deleted ? (from ?? to) : (to ?? from);
    if (path === null) continue;
    const bytes = hunkBytes(hunks);
    const fits = bytes <= left;
    if (fits) left -= bytes;
    else cut = true;
    files.push({
      path,
      from: (renamed || copied) && from !== null && from !== path ? from : null,
      status: added || (copied && !renamed) ? "added" : deleted ? "deleted" : renamed ? "renamed" : "modified",
      additions,
      deletions,
      binary,
      hunks: fits ? hunks : null,
    });
  }
  return { files, cut };
}

/** What a pull request changes at one head commit: its files, or null when GitHub gave no diff. */
export interface PullChanges {
  files: DiffFile[] | null;
  /** Some of it is not shown: too large for one answer, or for GitHub. */
  cut: boolean;
}

/**
 * A pull request's diff as GitHub gives it: the one place the web app and its tasks read one, so
 * that none reads it with a token GitHub refuses. It is read with the control function's kept
 * token for a pull request and its code ("review"): a diff is the code, and the token for pull
 * requests alone, which Home and the ticket's rows read with, is refused it in a private
 * repository (see keptRepoToken). Null when GitHub has no such pull request. Throws what GitHub
 * answers otherwise: 406 when the diff is past its size limit.
 */
export async function pullDiffText(deps: Deps, owner: string, name: string, number: number): Promise<string | null> {
  const token = await keptRepoToken(deps, owner, name, "review");
  return deps.repo(token, owner, name).pullDiff(number);
}

/** How many pull requests' changes one copy of the function keeps. Each is at most DIFF_BUDGET_BYTES. */
export const KEPT_CHANGES = 6;

const changesKept = new WeakMap<Deps, Map<string, PullChanges>>();

/** The head a pull request moved to while its diff was read, with that head's counts. */
export interface MovedHead {
  headSha: string;
  files: number | null;
  additions: number | null;
  deletions: number | null;
}

/**
 * What a pull request changes, file by file, at its head commit. A head commit's diff never
 * changes: it is read from GitHub once (pullDiffText) and kept for the next look. GitHub gives
 * no diff past its own limits (status 406): then only its counts are known, and that is kept too.
 *
 * GitHub gives the diff of the head as it is now: the head is read again after it. When a push
 * moved it from `headSha`, the diff is read once more for the new head, and given with that head
 * and its counts (`moved`): never one commit's changes under another's name. A head that moves
 * again meanwhile is GitHub's error to name.
 */
export async function pullChanges(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  headSha: string,
  budget = DIFF_BUDGET_BYTES,
): Promise<PullChanges & { moved?: MovedHead }> {
  let kept = changesKept.get(deps);
  if (!kept) {
    kept = new Map();
    changesKept.set(deps, kept);
  }
  const keyOf = (sha: string) => `${owner}/${name}#${number}@${sha}:${budget}`.toLowerCase();
  const held = kept.get(keyOf(headSha));
  if (held) return held;
  let head = headSha;
  let moved: MovedHead | undefined;
  for (let reads = 0; reads < 2; reads++) {
    let found: PullChanges;
    try {
      const diff = await pullDiffText(deps, owner, name, number);
      found = diff === null ? { files: null, cut: false } : filesOfDiff(diff, budget);
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 406)) throw error;
      found = { files: null, cut: true };
    }
    // Kept under `head` only when the head read after the diff is still that one.
    const after = await readerOf(deps, owner, name).pull(number);
    if (after === null) return moved ? { ...found, moved } : found;
    if (after.headSha.toLowerCase() === head.toLowerCase()) {
      // The oldest goes first.
      if (kept.size >= KEPT_CHANGES) kept.delete(kept.keys().next().value!);
      kept.set(keyOf(head), found);
      return moved ? { ...found, moved } : found;
    }
    head = after.headSha;
    moved = { headSha: after.headSha, files: after.files, additions: after.additions, deletions: after.deletions };
    const known = kept.get(keyOf(head));
    if (known) return { ...known, moved };
  }
  throw new Error(`pull request #${number} kept moving while its changes were read`);
}
