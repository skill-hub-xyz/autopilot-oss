import type { ExecResult } from "./exec";
import { names } from "./steps/commit";

/**
 * Merging one branch into another in a clone's own folder, as far as git can take it alone: the
 * merge is left under way, with the files that conflict marked, for whoever resolves it. The
 * task that fixes a pull request's merge conflicts is built on it (modes/conflicts.ts).
 *
 * It knows nothing of that task, or of a run. The caller gives its own git, with its own
 * settings, clock and credentials, and words what it gets back for a person, so a run that
 * brings a base branch into its own branch can call it as it is. Nothing here commits, pushes
 * or reaches the network: the branch to merge is in the clone already.
 */

/** git, whatever its exit status: the caller reads it. It does not throw when git fails. */
export type GitTry = (
  cwd: string,
  args: string[],
  ask: {
    /** What the command is for, in the words of an error: "Merging main". */
    what: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    maxBytes?: number;
    keep?: "head" | "tail";
  },
) => Promise<ExecResult>;

/**
 * Settings a merge needs to come out the same wherever it is done, twice over if need be:
 * conflict markers that show what both sides started from, commit ids always cut to the same
 * length in them, and no resolution remembered from an earlier merge. Put them before the
 * command, with the caller's other settings.
 */
export const MERGE_GIT: readonly string[] = ["-c", "merge.conflictStyle=diff3", "-c", "core.abbrev=12", "-c", "rerere.enabled=false"];

/** The most a list of file names may take. */
const MAX_LIST_BYTES = 64_000_000;

/** A file name as git printed it with -z, as text. Null when its bytes are not UTF-8. */
export function nameOf(raw: string): string | null {
  const bytes = Buffer.from(raw, "latin1");
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}

/** One file git could not merge: what each side has of it. */
export interface Unmerged {
  path: string;
  /** The ids of its content as both started from (1), on the working branch (2) and on the branch merged in (3). */
  stages: { 1?: string; 2?: string; 3?: string };
  /** A symbolic link or a submodule on one side. */
  link: boolean;
}

/** Reads `git ls-files -u -z`: "<mode> <id> <stage>", a tab, the name, NUL. */
export function readUnmerged(raw: Buffer): Unmerged[] | string {
  const files = new Map<string, Unmerged>();
  for (const entry of names(raw)) {
    const tab = entry.indexOf("\t");
    const [mode = "", id = "", stage = ""] = entry.slice(0, tab).split(" ");
    const name = nameOf(entry.slice(tab + 1));
    if (tab === -1 || name === null || !/^[0-9a-f]{40,64}$/.test(id) || !["1", "2", "3"].includes(stage)) {
      return "a file that conflicts has a name Autopilot cannot read";
    }
    const file = files.get(name) ?? { path: name, stages: {}, link: false };
    file.stages[Number(stage) as 1 | 2 | 3] = id;
    file.link ||= mode === "120000" || mode === "160000";
    files.set(name, file);
  }
  return [...files.values()];
}

/** How a file conflicts, in a few words, for Claude and the log. `base` names the branch merged in. */
export function conflictKind(file: Unmerged, base: string): string {
  const { stages } = file;
  if (stages[2] && stages[3]) return stages[1] ? "changed on both sides" : "added on both sides";
  if (stages[2]) return stages[1] ? `changed on the branch, deleted on ${base}` : "only on the branch, after a rename";
  if (stages[3]) return stages[1] ? `deleted on the branch, changed on ${base}` : `only on ${base}, after a rename`;
  return "renamed on both sides";
}

export type BaseMerge =
  /** The merge is under way and not committed. No file in `unmerged`: git merged it all by itself. */
  | { state: "merging"; unmerged: Unmerged[]; output: string }
  /**
   * Nothing is under way to build on. "not_started": git did not start the merge (or it was
   * out of time). "unlisted": the files that conflict could not be listed, or are too many to
   * list. "unreadable": one of them has a name that cannot be read; `words` says which kind.
   */
  | { state: "failed"; why: "not_started" | "unlisted" | "unreadable"; words: string; output: string; timedOut: boolean };

/**
 * Merges `base` into the branch checked out in `dir`, and stops before the commit: git settles
 * what it can and leaves the rest marked in the files, for whoever resolves it. Always a merge
 * with a commit of its own to come (--no-ff), never a rebase: the working branch's commits stay
 * as they are.
 *
 * `base` is a branch or commit the clone already has, and `baseSha` the commit it must be: the
 * merge counts as started only when git says it is merging exactly that commit. `ident` is the
 * `-c user.name=… -c user.email=…` the merge is made as.
 *
 * A branch that already holds `base` gives "not_started": there is nothing to merge, and the
 * caller is expected to have looked (`git merge-base --is-ancestor`).
 */
export async function mergeWithoutCommit(
  git: GitTry,
  dir: string,
  at: { base: string; baseSha: string; ident: readonly string[] },
): Promise<BaseMerge> {
  const merged = await git(dir, [...at.ident, "merge", "--no-commit", "--no-ff", "--no-edit", at.base], {
    what: `Merging ${at.base}`,
    timeoutMs: 5 * 60_000,
  });
  const output = merged.stderr || merged.stdout;
  const failed = (why: "not_started" | "unlisted" | "unreadable", words: string): BaseMerge => ({
    state: "failed",
    why,
    words,
    output,
    timedOut: merged.timedOut === true,
  });
  const going = await git(dir, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], { what: "Reading the merge" });
  if (going.code !== 0 || going.stdout.trim() !== at.baseSha) return failed("not_started", "git could not start the merge");
  const listed = await git(dir, ["ls-files", "--unmerged", "-z"], {
    what: "Listing the files that conflict",
    maxBytes: MAX_LIST_BYTES,
    keep: "head",
  });
  if (listed.code !== 0) return failed("unlisted", "the files that conflict could not be listed");
  if (listed.truncated) return failed("unlisted", "more files conflict than Autopilot can list");
  const unmerged = readUnmerged(listed.raw);
  if (typeof unmerged === "string") return failed("unreadable", unmerged);
  return { state: "merging", unmerged, output };
}

/**
 * The tree of everything in the clone's folder as it is now: after mergeWithoutCommit, the merge
 * as git left it, conflict markers and all. What is done to the files after can be measured
 * against it (`git diff --cached <tree>`).
 *
 * With `index`, it is read through an index file of the caller's own (a copy of the clone's),
 * and the clone's index stays as it is: the files that conflict still show as unmerged there.
 * Without it, the clone's own index is filled, and nothing shows as unmerged any more.
 *
 * Null when git could not say.
 */
export async function treeAsLeft(git: GitTry, dir: string, index?: string): Promise<string | null> {
  const aside = index === undefined ? {} : { env: { GIT_INDEX_FILE: index } };
  const added = await git(dir, ["add", "--all"], { what: "Reading the merge as git left it", timeoutMs: 4 * 60_000, ...aside });
  if (added.code !== 0) return null;
  const tree = await git(dir, ["write-tree"], { what: "Reading the merge as git left it", ...aside });
  const id = tree.stdout.trim();
  return tree.code === 0 && /^[0-9a-f]{40,64}$/.test(id) ? id : null;
}
