/**
 * A repository's skills, as Claude Code keeps them: `.claude/skills/<folder>/SKILL.md`, with a
 * frontmatter that names the skill and says what it is for. The worker gives them to Claude
 * Code (apps/worker/src/skills.ts), and the Send sheet lists them so a person can pick the one
 * a ticket's runs use. Both read a SKILL.md the same way: here.
 *
 * Browser-safe.
 */

/** A skill's name in its frontmatter, as Claude Code allows it. A picked skill is named so. */
export const SKILL_FILE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Where a skill's SKILL.md is, from the repository's root. The folder is the first group. */
export const SKILL_FILE = /^\.claude\/skills\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/SKILL\.md$/;

/**
 * The most of a repository's skill folders a run looks at: the first ones, by the folder's name,
 * that hold a SKILL.md. As many as the files a run is given in all (each skill has its SKILL.md),
 * so no run could be given more. Autopilot's pages read these same folders, every one, so a name
 * they check as free is free in every run (apps/api's tickets/skills.ts, the worker's skills.ts).
 */
export const MAX_REPO_SKILLS = 200;

/** The longest description a skill keeps. */
export const MAX_SKILL_DESCRIPTION = 1_024;

/** One skill of a repository: its name and what it says it is for. */
export interface RepoSkill {
  name: string;
  description: string;
}

export const isSkillName = (value: unknown): value is string => typeof value === "string" && SKILL_FILE_NAME.test(value);

/**
 * A SKILL.md's name, description and body. The name is the frontmatter's when it is one
 * Claude Code takes, or else the folder's. Null when there is no frontmatter, or no
 * description in it: such a file is not a skill Claude Code would load.
 */
export function skillHeader(text: string, folder: string): (RepoSkill & { body: string }) | null {
  const source = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (!source.startsWith("---\n")) return null;
  const close = source.indexOf("\n---", 3);
  if (close === -1) return null;
  const after = source.indexOf("\n", close + 4);
  const fence = source.slice(close + 4, after === -1 ? undefined : after);
  if (fence.trim() !== "") return null;
  const lines = source.slice(4, close).split("\n");
  const body = after === -1 ? "" : source.slice(after + 1);
  const named = scalar(lines, "name");
  const description = (scalar(lines, "description") ?? "").replace(/\s+/g, " ").trim();
  if (description === "") return null;
  const name = named !== null && SKILL_FILE_NAME.test(named.trim()) ? named.trim() : folder.toLowerCase();
  if (!SKILL_FILE_NAME.test(name)) return null;
  const said = description.length > MAX_SKILL_DESCRIPTION ? `${description.slice(0, MAX_SKILL_DESCRIPTION - 1)}…` : description;
  return { name, description: said, body };
}

/**
 * One top-level key's value in a SKILL.md's frontmatter, as skillHeader reads the name and the
 * description: null when there is no frontmatter, or no such key.
 */
export function frontmatterValue(text: string, key: string): string | null {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!source.startsWith("---\n") || !/^[a-z][a-z-]{0,39}$/.test(key)) return null;
  const close = source.indexOf("\n---", 3);
  if (close === -1) return null;
  return scalar(source.slice(4, close).split("\n"), key);
}

/**
 * A top-level key's value in simple YAML: plain, quoted, or a block (| or >), with the lines
 * that continue it. Null when the key is not there.
 */
function scalar(lines: readonly string[], key: string): string | null {
  const at = lines.findIndex((line) => new RegExp(`^${key}\\s*:(?:\\s|$)`).test(line));
  if (at === -1) return null;
  const first = lines[at]!.slice(lines[at]!.indexOf(":") + 1).trim();
  const rest: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== "" && !/^\s/.test(line)) break;
    rest.push(line);
  }
  while (rest.length > 0 && rest[rest.length - 1]!.trim() === "") rest.pop();
  if (/^[|>][-+0-9]*(?:\s+#.*)?$/.test(first)) {
    const indent = Math.min(...rest.filter((line) => line.trim() !== "").map((line) => line.length - line.trimStart().length));
    const kept = rest.map((line) => line.slice(Number.isFinite(indent) ? indent : 0));
    return first.startsWith("|") ? kept.join("\n") : kept.map((line) => line.trim()).join(" ");
  }
  const joined = [first, ...rest.map((line) => line.trim())].join(" ").trim();
  if (joined.startsWith('"')) {
    const end = joined.lastIndexOf('"');
    const inner = end > 0 ? joined.slice(0, end + 1) : `${joined}"`;
    try {
      return String(JSON.parse(inner));
    } catch {
      return inner.slice(1, -1);
    }
  }
  if (joined.startsWith("'")) {
    const end = joined.lastIndexOf("'");
    return (end > 0 ? joined.slice(1, end) : joined.slice(1)).replace(/''/g, "'");
  }
  // A plain value ends where a comment starts.
  return joined.replace(/\s+#.*$/, "");
}
