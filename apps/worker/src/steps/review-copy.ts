import { chmod, lstat, mkdir, readdir, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { minutes, type StepKit } from "./kit";

/**
 * The reviewer's copy of the repository: the tree of one commit, for Codex to read while it
 * judges a plan or a change (docs/design/README.md, "Reviews": "The repository, safely").
 *
 * The tree is whatever the ticket's author committed, so it is handled as an attacker's:
 * - It is written by `git archive` from the runner's own clone: the tree only. No `.git`, no
 *   remote, no token (the clone keeps its token out of its files, and an archive carries none).
 *   Files a repository marks `export-ignore` are left out, as an archive leaves them.
 * - Before anything is written, the tree's listing is read and checked: every path is plain (no
 *   empty part, no `.` or `..`, no `.git`), no path is listed twice, and no path goes through a
 *   link. So unpacking writes nothing through a link, whichever tar unpacks it.
 * - Links are then taken out of the copy, and anything else that is not a file or a folder: no
 *   link in it leads the reviewer outside it. A test proves it.
 * - The runner owns every file. Folders are 0555 and files 0444: the reviewer's user can read
 *   and cannot change anything.
 * - The copy has a size, a count and a time limit (COPY_LIMITS). When the tree is larger, or the
 *   copy fails, the review goes on with the diff alone, and says so: making the copy never stops
 *   the run.
 * - It is made after the reviewer's folder is handed to the reviewer (so the hand-over gives it
 *   none of it), and removed after each review.
 */

/** The copy's folder, inside the reviewer's own. */
export const COPY_FOLDER = "repo";

/** The most a copy may hold, and the longest it may take to make. */
export const COPY_LIMITS = { bytes: 300_000_000, files: 60_000, ms: 2 * 60_000 } as const;

/** The most the tree's listing may take, in bytes: a listing longer than this is too many files. */
const LIST_BYTES = 16_000_000;

export type ReviewCopy = { given: true; dir: string; files: number } | { given: false; why: string };

/** One entry of `git ls-tree -r -l -z`. */
interface TreeEntry {
  mode: string;
  type: string;
  size: number;
  path: string;
}

/** The entries of a tree's listing. Null when a line cannot be read. */
export function readTreeListing(raw: Buffer | string): TreeEntry[] | null {
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  const entries: TreeEntry[] = [];
  for (const line of text.split("\0")) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    if (tab === -1) return null;
    const [mode, type, , size] = line.slice(0, tab).trim().split(/\s+/);
    if (mode === undefined || type === undefined || size === undefined) return null;
    entries.push({ mode, type, size: size === "-" ? 0 : Number(size), path: line.slice(tab + 1) });
  }
  return entries;
}

/** Why a tree cannot be copied safely, in a few words, or null when it can. */
export function treeRefusal(entries: readonly TreeEntry[]): string | null {
  if (entries.length > COPY_LIMITS.files) return `it has more than ${COPY_LIMITS.files.toLocaleString("en-US")} files`;
  let bytes = 0;
  const seen = new Set<string>();
  const links = new Set<string>();
  for (const entry of entries) {
    if (!Number.isFinite(entry.size) || entry.size < 0) return "its listing cannot be read";
    bytes += entry.size;
    const parts = entry.path.split("/");
    if (entry.path.startsWith("/") || parts.some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")) {
      return "a path in it is not a plain path";
    }
    if (seen.has(entry.path)) return "a path in it is listed twice";
    seen.add(entry.path);
    if (entry.mode === "120000") links.add(entry.path);
  }
  if (bytes > COPY_LIMITS.bytes) return `it is larger than ${Math.round(COPY_LIMITS.bytes / 1_000_000)} MB`;
  for (const entry of entries) {
    const parts = entry.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (links.has(parts.slice(0, i).join("/"))) return "a path in it goes through a link";
    }
  }
  return null;
}

/**
 * Makes the copy of `commit` in `<reviewDir>/repo`. Never throws: when it cannot be made, why,
 * and nothing is left behind.
 */
export async function makeReviewCopy(kit: StepKit, at: { trusted: string; commit: string; reviewDir: string }): Promise<ReviewCopy> {
  const { ctx } = kit;
  const dir = path.join(at.reviewDir, COPY_FOLDER);
  const tarFile = `${at.reviewDir}-copy.tar`;
  const started = ctx.now();
  const left = () => COPY_LIMITS.ms - (ctx.now() - started);
  const fail = async (why: string): Promise<ReviewCopy> => {
    ctx.log.step(`The reviewer was not given the repository: ${why}`);
    await wipe(dir).catch(() => undefined);
    await rm(tarFile, { force: true }).catch(() => undefined);
    return { given: false, why };
  };
  try {
    if (!/^[0-9a-f]{40,64}$/.test(at.commit)) return await fail("the commit is not known");
    await wipe(dir);
    const listed = await kit.git(at.trusted, ["ls-tree", "-r", "-l", "-z", "--full-tree", at.commit], {
      what: "Listing the commit's files",
      maxBytes: LIST_BYTES,
      keep: "head",
      timeoutMs: kit.within(Math.max(1_000, left())),
    });
    if (listed.truncated) return await fail(`it has more than ${COPY_LIMITS.files.toLocaleString("en-US")} files`);
    const entries = readTreeListing(listed.raw);
    if (entries === null) return await fail("its listing cannot be read");
    const refused = treeRefusal(entries);
    if (refused !== null) return await fail(refused);

    if (left() < 1_000) return await fail(`it took longer than ${minutes(COPY_LIMITS.ms)}`);
    await kit.git(at.trusted, ["archive", "--format=tar", "-o", tarFile, at.commit], {
      what: "Writing the commit's files for the reviewer",
      timeoutMs: kit.within(left()),
    });
    // The runner's own folder: no other user can reach it while it is unpacked.
    await mkdir(dir, { mode: 0o700 });
    if (left() < 1_000) return await fail(`it took longer than ${minutes(COPY_LIMITS.ms)}`);
    const unpacked = await ctx.exec("tar", ["-x", "--no-same-owner", "-f", tarFile, "-C", dir], {
      env: { PATH: ctx.path, HOME: ctx.home, LANG: "C.UTF-8" },
      timeoutMs: kit.within(left()),
      maxBytes: 20_000,
    });
    await rm(tarFile, { force: true });
    if (unpacked.timedOut) return await fail(`it took longer than ${minutes(COPY_LIMITS.ms)}`);
    if (unpacked.code !== 0) return await fail(`it could not be unpacked (${ctx.log.cleanTail(unpacked.stderr.trim(), 200) || `tar exited with ${unpacked.code}`})`);
    const files = await settle(dir);
    if (left() < 0) return await fail(`it took longer than ${minutes(COPY_LIMITS.ms)}`);
    ctx.log.step(`The reviewer reads the repository at ${at.commit.slice(0, 12)}: ${files} files`);
    return { given: true, dir, files };
  } catch (error) {
    return await fail(`it could not be made (${kit.describe(error)})`);
  }
}

/** Removes the copy. Never throws: a copy left behind is removed before the next one is made. */
export async function removeReviewCopy(kit: StepKit, reviewDir: string): Promise<void> {
  try {
    await wipe(path.join(reviewDir, COPY_FOLDER));
  } catch (error) {
    kit.ctx.log.step(`The reviewer's copy of the repository could not be removed: ${kit.describe(error)}`);
  }
}

/**
 * Takes every link and every entry that is neither a file nor a folder out of the copy, and makes
 * the rest read-only: files 0444, folders 0555. Never follows a link. The number of files.
 */
async function settle(dir: string): Promise<number> {
  let files = 0;
  for (const name of await readdir(dir)) {
    const entry = path.join(dir, name);
    const stat = await lstat(entry);
    if (stat.isDirectory()) {
      files += await settle(entry);
    } else if (stat.isFile()) {
      await chmod(entry, 0o444);
      files += 1;
    } else {
      await unlink(entry);
    }
  }
  await chmod(dir, 0o555);
  return files;
}

/**
 * Removes a copy, whatever its modes: its folders are made writable to the runner first. Never
 * follows a link: a link where the copy was (the reviewer owns the folder around it) is itself
 * removed, and nothing it points to.
 */
async function wipe(dir: string): Promise<void> {
  let stat;
  try {
    stat = await lstat(dir);
  } catch {
    return;
  }
  if (stat.isDirectory()) await writable(dir);
  await rm(dir, { recursive: true, force: true });
}

async function writable(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const name of await readdir(dir)) {
    const entry = path.join(dir, name);
    const stat = await lstat(entry);
    if (stat.isDirectory()) await writable(entry);
  }
}
