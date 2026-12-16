import type { DiffFile, DiffHunk, PullFiles } from "../../api/types";
import { shortName } from "../development/labels";

/**
 * Files changed, as Feature detail shows it: the file tree beside the diffs, as on GitHub. What
 * the card draws is worked out here, apart from drawing it.
 */

/** A file whose diff has more lines than this starts collapsed. */
export const LARGE_LINES = 400;

export type TreeNode = TreeFolder | TreeFile;

export interface TreeFolder {
  kind: "folder";
  /** Unique in the tree: the pull request and the folder's path. */
  id: string;
  /**
   * Its name. A chain of folders that each hold only one folder is one row, named for all of
   * them: "auth/internal/handlers".
   */
  name: string;
  /** A pull request's own node, at the top when the ticket has more than one. */
  pull?: PullFiles;
  children: TreeNode[];
}

export interface TreeFile {
  kind: "file";
  /** Its diff's id on the page. */
  id: string;
  name: string;
  file: DiffFile;
  pull: PullFiles;
}

/** The id of one file's diff on the page. */
export const fileId = (pullIndex: number, fileIndex: number) => `changed-file-${pullIndex}-${fileIndex}`;

/** A pull request at its head commit: where the files marked Viewed are kept. */
export const viewedKey = (pull: PullFiles) => `${pull.pull.repo}#${pull.pull.number}@${pull.headSha}`;

/**
 * Names in the order a file list has them, the same in every language: whatever the case,
 * numbers by their value, the rest character by character, so "login.go" comes before
 * "login_test.go" and "9_users.sql" before "10_roles.sql".
 */
export function compareNames(a: string, b: string): number {
  const runs = (name: string) => name.toLowerCase().match(/\d+|\D+/g) ?? [];
  const x = runs(a);
  const y = runs(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i]!;
    const q = y[i]!;
    if (p === q) continue;
    if (/^\d/.test(p) && /^\d/.test(q) && Number(p) !== Number(q)) return Number(p) - Number(q);
    return p < q ? -1 : 1;
  }
  if (x.length !== y.length) return x.length - y.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

const byName = (a: TreeNode, b: TreeNode) => (a.kind !== b.kind ? (a.kind === "folder" ? -1 : 1) : compareNames(a.name, b.name));

function sorted(folder: TreeFolder): TreeFolder {
  folder.children.sort(byName);
  for (const child of folder.children) if (child.kind === "folder") sorted(child);
  return folder;
}

/** Folds each chain of folders that hold one folder alone into one row, below the top. */
function squashed(folder: TreeFolder): TreeFolder {
  folder.children = folder.children.map((child) => {
    if (child.kind !== "folder") return child;
    let row = child;
    while (row.children.length === 1 && row.children[0]!.kind === "folder") {
      const only = row.children[0]!;
      row = { ...only, name: `${row.name}/${only.name}` };
    }
    return squashed(row);
  });
  return folder;
}

/**
 * The file tree of a ticket's pull requests: folders first, then files, each by name. With
 * more than one pull request, each is a node of its own at the top. `filter` keeps the files
 * whose path holds it, whatever the case, and the folders on their way.
 */
export function fileTree(pulls: readonly PullFiles[], filter = ""): TreeNode[] {
  const wanted = filter.trim().toLowerCase();
  const tops: TreeNode[] = [];
  pulls.forEach((pull, p) => {
    const root: TreeFolder = { kind: "folder", id: `changed-pull-${p}`, name: `${shortName(pull.pull.repo)} #${pull.pull.number}`, pull, children: [] };
    (pull.changed ?? []).forEach((file, f) => {
      if (wanted !== "" && !file.path.toLowerCase().includes(wanted)) return;
      const parts = file.path.split("/");
      let at = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const id = `${root.id}:${parts.slice(0, i + 1).join("/")}`;
        let next = at.children.find((child): child is TreeFolder => child.kind === "folder" && child.id === id);
        if (!next) {
          next = { kind: "folder", id, name: parts[i]!, children: [] };
          at.children.push(next);
        }
        at = next;
      }
      at.children.push({ kind: "file", id: fileId(p, f), name: parts[parts.length - 1]!, file, pull });
    });
    squashed(sorted(root));
    if (pulls.length === 1) tops.push(...root.children);
    else if (wanted === "" || root.children.length > 0) tops.push(root);
  });
  return tops;
}

/** The files of a tree, in its order: the order their diffs are shown in. */
export function filesOf(nodes: readonly TreeNode[]): TreeFile[] {
  return nodes.flatMap((node) => (node.kind === "file" ? [node] : filesOf(node.children)));
}

/** One line of a hunk, with its numbers before and after the change. */
export interface NumberedLine {
  kind: "context" | "add" | "del" | "note";
  /** Its number before the change; null for a line added. */
  old: number | null;
  /** Its number after the change; null for a line removed. */
  new: number | null;
  /** The diff's own mark: " ", "+", "-", or "\" for Git's note. */
  mark: string;
  text: string;
}

/** A hunk's lines, numbered from its header. Git's note that a file has no newline at its end has none. */
export function numbered(hunk: DiffHunk): NumberedLine[] {
  let old = hunk.oldStart;
  let now = hunk.newStart;
  return hunk.lines.map((line) => {
    const mark = line.slice(0, 1);
    const text = line.slice(1);
    if (mark === "+") return { kind: "add", old: null, new: now++, mark, text };
    if (mark === "-") return { kind: "del", old: old++, new: null, mark, text };
    if (mark === "\\") return { kind: "note", old: null, new: null, mark, text: text.trim() };
    return { kind: "context", old: old++, new: now++, mark: " ", text };
  });
}

/** How many lines a file's diff shows. */
export const linesOf = (file: DiffFile) => (file.hunks ?? []).reduce((sum, hunk) => sum + hunk.lines.length + 1, 0);

/**
 * GitHub's five squares for lines added and removed: green for the share added, red for the
 * share removed, grey for the rest. Fewer than five lines fill as many squares as there are
 * lines. A side with any line has at least one square.
 */
export function squares(add: number, del: number): ("add" | "del" | "none")[] {
  const total = add + del;
  const filled = Math.min(5, total);
  let adds = total === 0 ? 0 : Math.round((add / total) * filled);
  if (add > 0 && adds === 0) adds = 1;
  if (del > 0 && adds === filled) adds = filled - 1;
  const dels = filled - adds;
  return [
    ...Array<"add">(adds).fill("add"),
    ...Array<"del">(dels).fill("del"),
    ...Array<"none">(5 - filled).fill("none"),
  ];
}
