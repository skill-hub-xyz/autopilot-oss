import type { StepKit } from "./kit";

/**
 * The repository's invariants file, for a reviewer that is given no copy of the repository
 * (docs/design/README.md, "Reviews"). The owner named that one file in Settings → Skills so that
 * plans and reviews are checked against it: without the copy, its text goes in the prompt.
 *
 * It is read from the runner's own clone at the commit being reviewed, never from the agent's
 * working tree. Only a plain file of the tree is read, of at most INVARIANTS_BYTES: a link, a
 * folder, a file missing at that commit, one too large or one that is not text is not given,
 * and the review goes on without it, saying why. Never throws.
 */

/** The most an invariants file may hold to be given to the reviewer: 32 KB. */
export const INVARIANTS_BYTES = 32_768;

export type GivenInvariants = { path: string; text: string } | { path: string; why: string };

/** The words for an invariants file that could not be given, as the card and the note say them. */
export const invariantsNotGiven = (why: string): string => `The invariants file could not be given (${why}).`;

export async function readInvariants(kit: StepKit, at: { trusted: string; commit: string; path: string }): Promise<GivenInvariants> {
  const { ctx } = kit;
  const not = (why: string): GivenInvariants => {
    ctx.log.step(`The reviewer was not given the invariants file ${at.path}: ${why}`);
    return { path: at.path, why };
  };
  try {
    if (!/^[0-9a-f]{40,64}$/.test(at.commit)) return not("the commit is not known");
    // The path as written, never a pattern: one entry, or none.
    const listed = await kit.git(at.trusted, ["--literal-pathspecs", "ls-tree", "-l", "-z", "--full-tree", at.commit, "--", at.path], {
      what: "Finding the invariants file",
      maxBytes: 20_000,
      keep: "head",
      timeoutMs: kit.within(30_000),
    });
    const line = listed.raw.toString("utf8").split("\0").find((one) => one.endsWith(`\t${at.path}`));
    if (line === undefined) return not(`there is no ${at.path} at ${at.commit.slice(0, 12)}`);
    const [mode, type, object, size] = line.slice(0, line.lastIndexOf("\t")).trim().split(/\s+/);
    if (mode === "120000") return not("it is a link");
    if (type === "tree") return not("it is a folder");
    if (type !== "blob" || (mode !== "100644" && mode !== "100755") || object === undefined) return not("it is not a plain file");
    const bytes = Number(size);
    if (!Number.isFinite(bytes)) return not("its size cannot be read");
    if (bytes > INVARIANTS_BYTES) return not(`it is larger than ${INVARIANTS_BYTES / 1024} KB`);
    const read = await kit.git(at.trusted, ["cat-file", "blob", object], {
      what: "Reading the invariants file",
      maxBytes: INVARIANTS_BYTES + 1,
      keep: "head",
      timeoutMs: kit.within(30_000),
    });
    if (read.truncated || read.raw.length > INVARIANTS_BYTES) return not(`it is larger than ${INVARIANTS_BYTES / 1024} KB`);
    if (read.raw.includes(0)) return not("it is not a text file");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(read.raw);
    } catch {
      return not("it is not a text file");
    }
    if (text.trim() === "") return not("it is empty");
    ctx.log.step(`The reviewer is given the invariants file ${at.path} at ${at.commit.slice(0, 12)}: ${read.raw.length} bytes`);
    return { path: at.path, text };
  } catch (error) {
    return not(`it could not be read (${kit.describe(error)})`);
  }
}
