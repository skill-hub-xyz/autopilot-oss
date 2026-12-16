import {
  MAX_CHANGE_BYTES,
  MAX_CHANGED_FILES,
  MAX_PATCH_BYTES,
  findProtected,
  oddPaths,
  protectedPatternsFor,
  type ChangedFile,
} from "@autopilot/core";
import type { ExecOptions, ExecResult } from "../exec";
import type { StepKit } from "./kit";

/** The most a list of file names may take. An installed node_modules of 50,000 files is about 4 MB. */
export const MAX_LIST_BYTES = 64_000_000;

export interface SetAside {
  /** The files' names, each byte as one character. */
  names: Set<string>;
  /** Their entries in the base commit, in the form `git update-index --index-info` reads. */
  entries: Buffer;
}

export interface CommitPlace {
  /** The runner's clone, on the run's branch. */
  trusted: string;
  /** The agent's copy, as the agent left it. */
  agentRepo: string;
  /**
   * The commit the whole change is measured against: the default branch, or the head of the
   * open pull request this run continues. Every check below judges everything since then.
   */
  base: string;
  aside: SetAside;
  repoName: string;
  author: { name: string; email: string };
  message: string;
  /**
   * The change is a merge of these two commits, `base` being what git made of them (see
   * steps/newest.ts): the commit gets both as its parents, in this order, and no branch is
   * moved. The caller puts its branch on the commit. Left out, the change is committed on top of
   * the branch the clone is on.
   */
  merge?: readonly [string, string];
  /**
   * Files that held conflict markers when another branch's commits came in. None may be left in
   * what is committed: the run ends, naming the files that still have them.
   */
  unresolved?: readonly string[];
  /**
   * Claude Code is still running as the agent, in another copy, where it waits: the agent's
   * programs are not ended after its work is collected here.
   */
  alive?: boolean;
}

export type Collected =
  /** The agent's copy differs from the base in nothing that would be pushed. */
  | { kind: "empty" }
  /** Nothing changed since the branch's last commit: a fix that fixed nothing. */
  | { kind: "same" }
  | {
      kind: "committed";
      commit: string;
      paths: string[];
      /** Changed files that .gitignore names, kept out of the change. */
      leftOut: string[];
      /** The whole change since the base, as a patch. */
      patch: Buffer;
    };

/**
 * Collects the agent's work, checks it and commits it in the runner's clone.
 *
 * The work comes out as a patch against the base, made by git running as the agent: whatever
 * the agent did to its copy (commits, branches, git settings), this is the difference between
 * the base and the files it left. The patch is applied to the runner's clone, and what is
 * staged there is judged: that is exactly what would be pushed. No protected path, no link,
 * no odd name, no credential, not too large.
 *
 * Called once after Claude Code, and again after each fix for failed checks. Each time the
 * whole change since the base is collected and judged again, then committed on top of the
 * branch, so a fix cannot slip past a check the first commit had to pass.
 */
export async function collectAndCommit(kit: StepKit, at: CommitPlace): Promise<Collected> {
  const { ctx, events } = kit;
  const { log } = ctx;
  const { trusted, base } = at;

  const { raw, truncated, leftOut } = await agentPatch(kit, at, at.alive ? { alive: true } : {});
  if (raw.length === 0) {
    log.step("Claude Code changed no files");
    return { kind: "empty" };
  }
  if (truncated || raw.length > MAX_PATCH_BYTES) {
    throw kit.stop(
      "blocked",
      "The change is larger than 1 MB. Autopilot does not open a pull request that size.",
    );
  }
  if (log.knownSecrets().some((secret) => raw.includes(secret))) {
    throw kit.stop("blocked", "The change contains one of the worker's credentials. Nothing was pushed.");
  }
  const diff = { raw };

  // Apply it to the runner's clone, then judge what is staged there: that is exactly what
  // would be pushed. --cached applies to the index only. The runner is root, and this way it
  // never writes a file, or a link, that the agent chose. The index starts from the base, so
  // the patch, which is the whole change since the base, applies the same every time.
  await kit.git(trusted, ["read-tree", base], { what: "Preparing a clean copy of the repository" });
  await kit.git(trusted, ["apply", "--cached", "--whitespace=nowarn"], {
    what: "Applying the change to a clean copy of the repository",
    input: diff.raw,
  });
  // --ignore-submodules=none matters. A change can bring its own .gitmodules, and a
  // submodule marked "ignore" there would otherwise be left out of this list while still
  // being part of what is pushed.
  const staged = await kit.git(
    trusted,
    ["diff", "--cached", "--no-renames", "--ignore-submodules=none", "--raw", "--no-abbrev", "-z", base],
    { what: "Listing the changed files", maxBytes: 5_000_000, keep: "head" },
  );
  if (staged.truncated) {
    throw kit.stop("blocked", "The change touches more files than Autopilot can list.");
  }
  const changes = parseRawDiff(staged.stdout);
  if (changes.length === 0) {
    log.step("The change is empty once applied");
    return { kind: "empty" };
  }
  const paths = changes.map((change) => change.path);
  const odd = oddPaths(paths);
  if (odd.length > 0) {
    throw kit.stop(
      "blocked",
      "The change has a file whose name contains a line break or another character that does not show. Autopilot does not push those.",
      odd.slice(0, 20).map((name) => JSON.stringify(name)),
    );
  }
  log.step(`The change touches ${paths.length} file(s): ${paths.slice(0, 12).join(", ")}`);
  // Every file of the change, for the screen's Changes: a file a command wrote has no edit of
  // its own to show it. The counts are only shown, so the run goes on without them.
  const counted = await kit
    .git(trusted, ["diff", "--cached", "--no-renames", "--ignore-submodules=none", "--numstat", "-z", base], {
      what: "Counting the changed lines",
      maxBytes: 5_000_000,
      keep: "head",
    })
    .then((answer) => (answer.truncated ? undefined : lineCounts(answer.stdout)))
    .catch(() => undefined);
  events.emit({
    kind: "run",
    title: `Collected the change: ${paths.length === 1 ? "1 file" : `${paths.length} files`}`,
    doing: "Checking the change",
    ...(counted !== undefined && counted.length === paths.length ? { files: counted } : {}),
  });

  const forbidden = findProtected(paths, protectedPatternsFor(at.repoName));
  if (forbidden.length > 0) {
    throw kit.stop(
      "blocked",
      "The change touches protected paths, so nothing was pushed. That part needs a person.",
      forbidden.slice(0, 20),
    );
  }
  const links = changes.filter((change) => change.link).map((change) => change.path);
  if (links.length > 0) {
    throw kit.stop(
      "blocked",
      "The change adds or alters a symbolic link or a submodule. Autopilot does not push those.",
      links.slice(0, 20),
    );
  }
  if (paths.length > MAX_CHANGED_FILES) {
    throw kit.stop(
      "blocked",
      `The change touches ${paths.length} files. The limit is ${MAX_CHANGED_FILES}.`,
    );
  }

  // The patch is only one view of the change. A file git treats as binary is compressed in
  // it, so neither its size nor a credential inside it shows there. So the files are read
  // as they are staged: that is what would be pushed.
  const ids = changes.map((change) => change.id).filter((id) => !/^0+$/.test(id));
  if (ids.length > 0) {
    const asInput = (list: readonly string[]) =>
      Buffer.from(list.map((id) => `${id}\n`).join(""), "utf8");
    // One line per file: its size in bytes.
    const sizes = await kit.git(trusted, ["cat-file", "--batch-check=%(objectsize)"], {
      what: "Measuring the changed files",
      input: asInput(ids),
    });
    const total = sizes.stdout
      .split("\n")
      .filter((line) => line !== "")
      .reduce((sum, line) => sum + (/^[0-9]+$/.test(line) ? Number(line) : Number.NaN), 0);
    if (!Number.isFinite(total)) throw new Error("The changed files could not be measured.");
    if (total > MAX_CHANGE_BYTES) {
      const bytes = (count: number) => count.toLocaleString("en-US");
      throw kit.stop(
        "blocked",
        `The files in this change add up to ${bytes(total)} bytes. The limit is ${bytes(MAX_CHANGE_BYTES)}. Autopilot does not open a pull request that size.`,
      );
    }
    // The same content under two names is read once.
    const distinct = [...new Set(ids)];
    const content = await kit.git(trusted, ["cat-file", "--batch"], {
      what: "Reading the changed files",
      input: asInput(distinct),
      // git puts one short line before each file.
      maxBytes: total + 200 * distinct.length,
      keep: "head",
    });
    if (content.truncated) throw new Error("The changed files could not be read in full.");
    if (log.knownSecrets().some((secret) => content.raw.includes(secret))) {
      throw kit.stop(
        "blocked",
        "A file in the change contains one of the worker's credentials. Nothing was pushed.",
      );
    }
  }

  // Conflict markers left in a file that had them: what is staged is what would be pushed.
  if (at.unresolved && at.unresolved.length > 0) {
    const marked = await kit.git(
      trusted,
      ["grep", "--cached", "-l", "-z", "-I", "-E", "-e", CONFLICT_MARKER, "--", ...at.unresolved.map((file) => `:(literal)${file}`)],
      { what: "Looking for conflict markers", allow: [1], maxBytes: 1_000_000, keep: "head" },
    );
    const left = marked.code === 0 ? names(marked.raw).map((name) => Buffer.from(name, "latin1").toString("utf8")) : [];
    if (left.length > 0) {
      throw kit.stop(
        "blocked",
        "The change still has conflict markers from the commits that came in while the run worked, so nothing was pushed. Those files need a person, or another run.",
        left.slice(0, 20),
        { reason: "conflict" },
      );
    }
  }

  const tree = (await kit.git(trusted, ["write-tree"], { what: "Reading the change" })).stdout.trim();
  const as = ["-c", `user.name=${at.author.name}`, "-c", `user.email=${at.author.email}`];
  if (at.merge) {
    // A merge commit of the runner's own making, with the change as its tree: see CommitPlace.merge.
    const [first, second] = at.merge;
    const made = (
      await kit.git(trusted, [...as, "commit-tree", tree, "-p", first, "-p", second, "-m", at.message], {
        what: "Committing the merge",
      })
    ).stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(made)) throw new Error("The merge commit could not be read.");
    return { kind: "committed", commit: made, paths, leftOut, patch: diff.raw };
  }
  // After a fix: the same tree as the branch's last commit means the fix changed nothing.
  const last = (
    await kit.git(trusted, ["rev-parse", "--verify", "HEAD^{tree}"], { what: "Reading the branch" })
  ).stdout.trim();
  if (tree === last) {
    log.step("Nothing changed since the branch's last commit");
    return { kind: "same" };
  }

  await kit.git(trusted, [...as, "commit", "--quiet", "--no-verify", "--no-gpg-sign", "--message", at.message], {
    what: "Committing the change",
  });
  const commit = (
    await kit.git(trusted, ["rev-parse", "--verify", "HEAD"], { what: "Reading the new commit" })
  ).stdout.trim();
  return { kind: "committed", commit, paths, leftOut, patch: diff.raw };
}

/**
 * A line git writes where two changes to the same lines met: seven of <, | or >, then a space
 * or the line's end. The same lines the task that fixes a pull request's conflicts looks for
 * (modes/conflicts.ts).
 */
export const CONFLICT_MARKER = "^(<<<<<<<|>>>>>>>|\\|\\|\\|\\|\\|\\|\\|)( |$)";

/**
 * The files that are tracked although the repository's own .gitignore files name them, in a
 * clone of the runner's whose files and index are at the commit the run works from. Installing
 * and building rewrite them, and none of that is the ticket's work, so they never become part
 * of a change. Only those files count: no rule from the runner's own git settings takes part.
 */
export async function trackedButIgnored(kit: StepKit, clone: string): Promise<SetAside> {
  const listed = await kit.git(
    clone,
    ["ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore", "--stage", "-z"],
    { what: "Listing the tracked files that .gitignore names", maxBytes: MAX_LIST_BYTES, keep: "head" },
  );
  if (listed.truncated) {
    throw kit.stop("blocked", "The repository tracks more ignored files than Autopilot can list.");
  }
  // Each entry: "<mode> <id> <stage>", a tab, the name.
  const all = names(listed.raw).map((entry) => entry.slice(entry.indexOf("\t") + 1));
  return { names: new Set(all), entries: listed.raw };
}

/**
 * Reads `git diff --numstat -z --no-renames`: "<added>\t<removed>\t<path>", NUL. git writes "-"
 * for both counts of a file it does not count in lines, such as an image.
 */
export function lineCounts(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const entry of text.split("\0")) {
    const match = /^(-|\d+)\t(-|\d+)\t([^]+)$/.exec(entry);
    if (!match) continue;
    const [, add, del, file] = match;
    files.push({
      file: file!,
      ...(add === "-" ? {} : { add: Number(add) }),
      ...(del === "-" ? {} : { del: Number(del) }),
    });
  }
  return files;
}

/** Names as git prints them with -z. Read byte for byte: a name need not be valid UTF-8. */
export function names(raw: Buffer): string[] {
  return raw
    .toString("latin1")
    .split("\0")
    .filter((name) => name !== "");
}

export interface Change {
  path: string;
  /** A symbolic link or a submodule, before or after the change. */
  link: boolean;
  /** The id of the file's new content. All zeros when the file was deleted. */
  id: string;
}

/** Reads `git diff --raw -z --no-renames`: ":<old mode> <new mode> <old id> <new id> <status>", NUL, path, NUL. */
export function parseRawDiff(text: string): Change[] {
  const parts = text.split("\0");
  const changes: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!;
    const file = parts[i + 1]!;
    if (!meta.startsWith(":") || file === "") continue;
    const [oldMode, newMode, , newId] = meta.slice(1).split(" ");
    const isLink = (mode: string | undefined) => mode === "120000" || mode === "160000";
    changes.push({ path: file, link: isLink(oldMode) || isLink(newMode), id: newId ?? "" });
  }
  return changes;
}

/**
 * The agent's work as a patch against the base, made by git running as the agent: everything
 * staged, the set-aside files given back their entries in the base, then the staged difference.
 * Only the index of the agent's copy changes; its files stay as the agent left them. At most
 * MAX_PATCH_BYTES and one byte more are kept: `truncated` says when there was more. Every
 * process of the agent's is ended after: those commands ran with its own git settings.
 *
 * Throws when git fails. Used to collect the change, and to keep a session (steps/resume.ts).
 */
export async function agentPatch(
  kit: StepKit,
  at: Pick<CommitPlace, "agentRepo" | "base" | "aside">,
  options: {
    /**
     * A patch made while Claude Code still works, every minute (steps/shared.ts). It stages in an
     * index file of its own, `index`: git's own index of the copy is Claude's, and staging there
     * would change what Claude sees. It says nothing in the log. And it leaves the agent's
     * programs running, Claude Code among them: what git may have started as the agent is no
     * more than the agent may start itself while it works.
     */
    working?: { index: string };
    /** Claude Code still runs as the agent, in another copy: the agent's programs are left running. */
    alive?: boolean;
  } = {},
): Promise<{ raw: Buffer; truncated: boolean; leftOut: string[] }> {
  const { ctx } = kit;
  const { log } = ctx;
  const { agentRepo, base, aside } = at;
  // A save every minute says nothing: the saver says once why it could not save.
  const output = (what: string, text: string) => {
    if (!options.working) log.output(what, text);
  };
  const agentEnv = {
    PATH: ctx.path,
    HOME: ctx.agent.home,
    LANG: "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    ...(options.working ? { GIT_INDEX_FILE: options.working.index } : {}),
  };
  // The agent owns the folder its copy is in and may have put a link in its place. So the
  // runner does not enter it: git is started elsewhere and goes there itself, as the agent.
  const asAgent = (args: string[], more: Partial<ExecOptions> = {}): Promise<ExecResult> =>
    ctx.exec("git", ["-C", agentRepo, ...args], {
      cwd: "/",
      env: agentEnv,
      uid: ctx.agent.uid,
      gid: ctx.agent.gid,
      timeoutMs: kit.within(2 * 60_000),
      ...more,
    });
  // After an install, git reads every file of node_modules again. That takes a while.
  const added = await asAgent(["add", "--all"], { timeoutMs: kit.within(4 * 60_000) });
  if (added.code !== 0) {
    output("git add (agent)", added.stderr);
    throw new Error("The agent's changes could not be collected.");
  }
  // Take the set-aside files out of what was staged: each gets the base commit's entry
  // back. Only the index of the agent's copy changes. Its files stay as the agent left them.
  let leftOut: string[] = [];
  if (aside.names.size > 0) {
    const stagedNames = await asAgent(["diff", "--cached", "--name-only", "--no-renames", "-z", base], {
      maxBytes: MAX_LIST_BYTES,
      keep: "head",
    });
    const putBack = await asAgent(["update-index", "-z", "--index-info"], { input: aside.entries });
    if (stagedNames.code !== 0 || stagedNames.truncated || putBack.code !== 0) {
      output("git update-index (agent)", putBack.stderr || stagedNames.stderr);
      throw new Error("The agent's changes could not be collected.");
    }
    leftOut = names(stagedNames.raw)
      .filter((name) => aside.names.has(name))
      .map((name) => Buffer.from(name, "latin1").toString("utf8"));
    if (leftOut.length > 0 && !options.working) {
      log.step(`Left out ${leftOut.length} changed file(s) that .gitignore names`);
    }
  }
  const diff = await asAgent(
    [
      "diff",
      "--cached",
      "--binary",
      "--full-index",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      base,
    ],
    { maxBytes: MAX_PATCH_BYTES + 1, keep: "head" },
  );
  if (diff.code !== 0) {
    output("git diff (agent)", diff.stderr);
    throw new Error("The agent's changes could not be collected.");
  }
  // Those commands ran with the agent's own git settings, which can start programs. Not while
  // Claude Code works: it is one of the agent's programs.
  if (!options.working && !options.alive) await kit.stopUser(ctx.agent);
  return { raw: diff.raw, truncated: diff.truncated, leftOut };
}
