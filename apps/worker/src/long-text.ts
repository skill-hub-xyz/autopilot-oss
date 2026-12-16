import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * What a person sends Claude that is too long for one tool result or one message: an answer in
 * their own words, the changes they ask of a plan, a message, or an earlier run's answer. Past
 * INLINE_CHARS the whole text goes into a file in the run's answers folder, beside the agent's
 * copy of the repository and never inside it, so no file of it can become part of the change.
 * Claude is told where it is, how long it is, its first lines, and to read all of it. Shorter
 * texts go as they are, as before (docs/sessions.md, "Long answers").
 *
 * The folder is the runner's (root's): the agent reads it, given with --add-dir and an Edit deny
 * rule (ClaudeRun.readOnlyDirs), and can neither change nor remove what is in it.
 */

/** The most a person's text is given to Claude in place, in characters: a comfortable tool result. */
export const INLINE_CHARS = 6_000;
/** How much of a long text's start Claude is shown with the file's name. */
const START_LINES = 12;
const START_CHARS = 1_200;
/** Claude Code's Read cuts a line longer than this: such a line is read with cat. */
const READ_LINE_CHARS = 2_000;

export type LongKind = "answer" | "message" | "earlier";

/** Hands texts to Claude: in place when short, as a file when long. */
export interface LongTexts {
  /**
   * The text to give Claude. `lead` is what is said first (no end mark: a colon follows it in
   * place, a full stop before a file's name), `whole` the text in full, `after` what
   * Claude should do with it. Short: lead, whole and after together, as before. Long: the whole is
   * written to a file named for `id`, and Claude is told where it is.
   */
  handOver(kind: LongKind, id: string, text: { lead: string; whole: string; after?: string }): Promise<string>;
  /** Where an earlier answer is put, for a history that names the file. Null when it could not be written. */
  file(kind: LongKind, id: string, whole: string): Promise<string | null>;
}

const plain = (n: number) => n.toLocaleString("en-US");
const SAFE_ID = /^[A-Za-z0-9-]{1,40}$/;

/** A text as it is put into a file: what Claude is given, word for word, ending in one newline. */
const fileText = (whole: string) => (whole.endsWith("\n") ? whole : `${whole}\n`);

/** The start of a long text, as Claude is shown it beside the file's name. */
export function startOf(whole: string): string {
  const lines = whole.split("\n").slice(0, START_LINES).join("\n");
  return lines.length > START_CHARS ? `${lines.slice(0, START_CHARS).trimEnd()}…` : lines;
}

/** What Claude is told of a long text in a file: where, how long, how to read it, and its start. */
export function pointerText(text: { lead: string; whole: string; after?: string }, file: string): string {
  const lines = text.whole.split("\n");
  const longest = Math.max(...lines.map((line) => line.length));
  return [
    `${text.lead}. It is long (${plain(text.whole.length)} characters, ${plain(lines.length)} ${lines.length === 1 ? "line" : "lines"}), so Autopilot put all of it, word for word, in this file instead of here:`,
    "",
    file,
    "",
    `Read the whole file before you go on: all of it matters. Do not ask the person to send it again or in pieces: nothing of it was cut. The file is outside the repository and is never part of the change.${
      longest > READ_LINE_CHARS ? ` Some of its lines are longer than ${plain(READ_LINE_CHARS)} characters, which Read cuts: read those with cat.` : ""
    }`,
    "",
    "It begins:",
    "",
    startOf(text.whole),
    ...(text.after ? ["", text.after] : []),
  ].join("\n");
}

/** The text in place, as it was given before there were files. */
export function inPlace(text: { lead: string; whole: string; after?: string }): string {
  return [`${text.lead}:`, "", text.whole, ...(text.after ? ["", text.after] : [])].join("\n");
}

/**
 * Long texts written under `dir`, which the runner makes as the run's answers folder. `inline`
 * is for tests. A file that cannot be written leaves the text in place: Claude still gets all of it.
 */
export function longTexts(dir: string | null, inline: number = INLINE_CHARS): LongTexts {
  let made: Promise<boolean> | null = null;
  const ready = () =>
    (made ??= (async () => {
      if (dir === null) return false;
      await mkdir(dir, { recursive: true, mode: 0o755 });
      await chmod(dir, 0o755);
      return true;
    })().catch(() => false));
  const file = async (kind: LongKind, id: string, whole: string): Promise<string | null> => {
    if (dir === null || !SAFE_ID.test(id) || !(await ready())) return null;
    const where = path.join(dir, `${kind}-${id}.md`);
    try {
      await writeFile(where, fileText(whole), { mode: 0o644 });
      await chmod(where, 0o644);
      return where;
    } catch {
      return null;
    }
  };
  return {
    file,
    handOver: async (kind, id, text) => {
      if (text.whole.length <= inline) return inPlace(text);
      const where = await file(kind, id, text.whole);
      return where === null ? inPlace(text) : pointerText(text, where);
    },
  };
}

/** For runs that hand nothing over as a file: every text in place. */
export const IN_PLACE: LongTexts = { handOver: async (_kind, _id, text) => inPlace(text), file: async () => null };
