import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { repoPath } from "@autopilot/core/security";

/**
 * The runner's reads of a scanned tree: a workflow to list the actions it uses, a few lines
 * around a finding for its evidence. The tree is a repository nobody has vetted, so a file is
 * read only when it is a plain file inside the tree, reached through no link, and small enough:
 * a link in the repository cannot have the runner read a file of the worker's for it.
 */

/** The bytes of a file of the tree, by its path from the tree's root. Null when it is no such file. */
export async function readTreeFile(tree: string, rel: string, maxBytes: number): Promise<Buffer | null> {
  const clean = repoPath(rel);
  if (clean === null) return null;
  let file;
  try {
    const root = await realpath(tree);
    const full = path.join(root, clean);
    // Every folder on the way is the tree's own: none is a link out of it.
    if ((await realpath(path.dirname(full))) !== path.dirname(full)) return null;
    file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) {
      const got = await file.read(bytes, read, bytes.length - read, read);
      if (got.bytesRead === 0) break;
      read += got.bytesRead;
    }
    return bytes.subarray(0, read);
  } finally {
    await file.close();
  }
}

/** The plain files directly in one folder of the tree, by path from the root. Empty when there is no such folder. */
export async function listTreeFolder(tree: string, rel: string): Promise<string[]> {
  const clean = repoPath(rel);
  if (clean === null) return [];
  try {
    const root = await realpath(tree);
    const full = path.join(root, clean);
    if ((await realpath(full)) !== full) return [];
    const entries = await readdir(full, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => `${clean}/${entry.name}`).sort();
  } catch {
    return [];
  }
}

/** The text of a file of the tree, split in lines. Null when it cannot be read. */
export async function treeLines(tree: string, rel: string, maxBytes = 2_000_000): Promise<string[] | null> {
  const bytes = await readTreeFile(tree, rel, maxBytes);
  if (bytes === null) return null;
  const lines = bytes.toString("utf8").split(/\r?\n/);
  // The line break that ends the last line starts no line of its own.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
