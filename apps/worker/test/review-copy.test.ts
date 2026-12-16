import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";
import type { StepKit } from "../src/steps/kit";
import { COPY_FOLDER, COPY_LIMITS, makeReviewCopy, readTreeListing, removeReviewCopy, treeRefusal } from "../src/steps/review-copy";

/**
 * The reviewer's copy of the repository (steps/review-copy.ts): the tree of one commit, and
 * nothing else. The tree is the ticket's author's, so it is tried as an attacker would write it.
 */

const ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Seed",
  GIT_AUTHOR_EMAIL: "seed@example.com",
  GIT_COMMITTER_NAME: "Seed",
  GIT_COMMITTER_EMAIL: "seed@example.com",
};
const TOKEN = "ghs_runnertokenthatmustneverbeseen0000";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    execFileSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();

/** A clone of the runner's, with its token in its settings as an attacker would hope, and a commit full of traps. */
function repository() {
  const root = mkdtempSync(path.join(tmpdir(), "ap-copy-"));
  roots.push(root);
  const trusted = path.join(root, "trusted");
  mkdirSync(trusted);
  git(trusted, "init", "--quiet", "-b", "main");
  git(trusted, "config", "http.extraheader", `AUTHORIZATION: bearer ${TOKEN}`);
  mkdirSync(path.join(trusted, "src", "deep"), { recursive: true });
  writeFileSync(path.join(trusted, "README.md"), "# The app\n");
  writeFileSync(path.join(trusted, "src", "app.ts"), "export const app = 1;\n");
  writeFileSync(path.join(trusted, "src", "deep", "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  writeFileSync(path.join(trusted, "private.txt"), "left out by export-ignore\n");
  writeFileSync(path.join(trusted, ".gitattributes"), "private.txt export-ignore\n");
  // Links that would lead the reviewer out of the copy: to the machine, to the runner's clone, up and out.
  symlinkSync("/etc/passwd", path.join(trusted, "passwd"));
  symlinkSync("../../trusted/.git/config", path.join(trusted, "src", "config"));
  symlinkSync("..", path.join(trusted, "up"));
  symlinkSync("app.ts", path.join(trusted, "src", "same.ts"));
  git(trusted, "add", "-A");
  git(trusted, "commit", "--quiet", "-m", "traps");
  const reviewDir = path.join(root, "review");
  mkdirSync(reviewDir);
  return { root, trusted, reviewDir, commit: git(trusted, "rev-parse", "HEAD") };
}

function kitFor(root: string, now = () => Date.now()): StepKit {
  const log = new RunLog(Date.now, () => undefined);
  log.addSecret(TOKEN);
  const ctx = { exec, log, path: ENV.PATH, home: root, now, deadlineAt: Number.POSITIVE_INFINITY };
  return {
    ctx,
    git: async (cwd: string | undefined, args: string[], options: { what: string; timeoutMs?: number; maxBytes?: number; keep?: "head" | "tail" }) => {
      const run = await exec("git", args, { cwd, env: ENV, timeoutMs: options.timeoutMs ?? 60_000, maxBytes: options.maxBytes, keep: options.keep });
      if (run.code !== 0) throw new Error(`${options.what} failed.`);
      return run;
    },
    within: (ms: number) => ms,
    describe: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  } as unknown as StepKit;
}

/** Every entry under a folder, as `lstat` sees it: never through a link. */
function entries(dir: string, base = ""): { rel: string; kind: "dir" | "file" | "other"; mode: number }[] {
  const found: { rel: string; kind: "dir" | "file" | "other"; mode: number }[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    const stat = lstatSync(full);
    const kind = stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
    found.push({ rel, kind, mode: stat.mode & 0o777 });
    if (kind === "dir") found.push(...entries(full, rel));
  }
  return found;
}

describe("the reviewer's copy of the repository", () => {
  it("holds the commit's files and nothing else: no .git, no link, no token, read only", async () => {
    const { root, trusted, reviewDir, commit } = repository();
    const copy = await makeReviewCopy(kitFor(root), { trusted, commit, reviewDir });
    expect(copy).toEqual({ given: true, dir: path.join(reviewDir, COPY_FOLDER), files: 4 });
    const dir = path.join(reviewDir, COPY_FOLDER);
    const found = entries(dir);
    expect(found.map((entry) => entry.rel)).toEqual([".gitattributes", "README.md", "src", "src/app.ts", "src/deep", "src/deep/run.sh"]);
    // No link of any kind is left: not to the machine, not to the runner's clone, not even one inside.
    expect(found.every((entry) => entry.kind !== "other")).toBe(true);
    // Files 0444 and folders 0555, the copy's own folder too: nothing in it can be changed.
    for (const entry of found) expect(entry.mode).toBe(entry.kind === "dir" ? 0o555 : 0o444);
    expect(statSync(dir).mode & 0o777).toBe(0o555);
    // An archive is the tree alone: no git folder, no remote, no settings, so no token.
    expect(existsSync(path.join(dir, ".git"))).toBe(false);
    for (const entry of found.filter((one) => one.kind === "file")) {
      expect(readFileSync(path.join(dir, entry.rel), "utf8")).not.toContain(TOKEN);
    }
    // What the repository marks export-ignore is left out, as an archive leaves it.
    expect(existsSync(path.join(dir, "private.txt"))).toBe(false);
    // Nothing of the archive is left beside it.
    expect(readdirSync(root).sort()).toEqual(["review", "trusted"]);

    await removeReviewCopy(kitFor(root), reviewDir);
    expect(existsSync(dir)).toBe(false);
  });

  it("is made again over a copy left behind, and removes a link left where the copy was without following it", async () => {
    const { root, trusted, reviewDir, commit } = repository();
    const kit = kitFor(root);
    expect((await makeReviewCopy(kit, { trusted, commit, reviewDir })).given).toBe(true);
    // Left behind, read-only: the next copy goes over it.
    expect((await makeReviewCopy(kit, { trusted, commit, reviewDir })).given).toBe(true);
    await removeReviewCopy(kit, reviewDir);
    // The reviewer owns the folder around the copy, and could leave a link where it was.
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep.txt"), "the runner's");
    symlinkSync(outside, path.join(reviewDir, COPY_FOLDER));
    await removeReviewCopy(kit, reviewDir);
    expect(existsSync(path.join(reviewDir, COPY_FOLDER))).toBe(false);
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("the runner's");
  });

  it("is not made for a commit it cannot read, and says why; nothing is left behind", async () => {
    const { root, trusted, reviewDir } = repository();
    const gone = await makeReviewCopy(kitFor(root), { trusted, commit: "f".repeat(40), reviewDir });
    expect(gone.given).toBe(false);
    if (!gone.given) expect(gone.why).toMatch(/^it could not be made/);
    const odd = await makeReviewCopy(kitFor(root), { trusted, commit: "HEAD; rm -rf /", reviewDir });
    expect(odd).toEqual({ given: false, why: "the commit is not known" });
    expect(readdirSync(reviewDir)).toEqual([]);
  });

  it("is not made when it would take longer than its time", async () => {
    const { root, trusted, reviewDir, commit } = repository();
    let clock = 0;
    // Each look at the clock moves it on a minute: the copy's two minutes run out on the way.
    const late = await makeReviewCopy(kitFor(root, () => (clock += 60_000)), { trusted, commit, reviewDir });
    expect(late).toEqual({ given: false, why: "it took longer than 2 min" });
    expect(readdirSync(reviewDir)).toEqual([]);
  });

  it("reads a tree's listing, and refuses one that is too large or not plain", () => {
    const listing = readTreeListing(
      ["100644 blob aaaa     12\tREADME.md", "120000 blob bbbb      9\tlink", "160000 commit cccc       -\tvendor/lib", ""].join("\u0000"),
    );
    expect(listing).toEqual([
      { mode: "100644", type: "blob", size: 12, path: "README.md" },
      { mode: "120000", type: "blob", size: 9, path: "link" },
      { mode: "160000", type: "commit", size: 0, path: "vendor/lib" },
    ]);
    expect(treeRefusal(listing!)).toBeNull();
    expect(readTreeListing("no tab here\u0000")).toBeNull();
    const file = (p: string, size = 1, mode = "100644") => ({ mode, type: "blob", size, path: p });
    expect(treeRefusal([file("big.bin", COPY_LIMITS.bytes + 1)])).toBe("it is larger than 300 MB");
    expect(treeRefusal(Array.from({ length: COPY_LIMITS.files + 1 }, (_, i) => file(`f${i}`)))).toBe("it has more than 60,000 files");
    for (const bad of ["../out", "a/../../out", "/etc/passwd", "a//b", ".git/config", "src/.GIT/hooks", "./a"]) {
      expect(treeRefusal([file(bad)])).toBe("a path in it is not a plain path");
    }
    expect(treeRefusal([file("a"), file("a")])).toBe("a path in it is listed twice");
    // A link, and a file listed under it: unpacked, the file would be written through the link.
    expect(treeRefusal([file("a", 4, "120000"), file("a/passwd")])).toBe("a path in it goes through a link");
  });
});
