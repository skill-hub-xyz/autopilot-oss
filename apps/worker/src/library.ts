import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { LIBRARY_SKILL_NAME, MANIFEST_FILE, readSkillManifest, type ReviewRole, type SkillManifest } from "@autopilot/core";

/**
 * Autopilot's own skills, as the worker's image carries them (core's skill-library.ts): the
 * repository's `skills/` folder, copied to LIBRARY_DIR. A run places them beside the
 * repository's skills (skills.ts), and each reviewer gets its rubric (readRubric).
 *
 * The folder is the image's, written by nobody at run time, and read as root: even so each file
 * is read without following a link, and no larger than a skill's file may be.
 */

/** Where the image keeps the library, unless AUTOPILOT_SKILLS_DIR says otherwise (tests). */
export const LIBRARY_DIR = "/opt/autopilot/skills";

/** The most a manifest or a rubric may hold, in bytes. */
const MAX_FILE_BYTES = 64_000;

export const libraryDirOf = (env: Readonly<Record<string, string | undefined>>): string => env.AUTOPILOT_SKILLS_DIR || LIBRARY_DIR;

/** A small regular file's text, never through a link. Null when it is not there, or not such a file. */
async function readSmall(file: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** A library skill's manifest, or why it cannot be read. */
export async function readManifest(dir: string, skill: string): Promise<SkillManifest | string> {
  if (!LIBRARY_SKILL_NAME.test(skill)) return "not a library skill's name";
  const text = await readSmall(path.join(dir, skill, MANIFEST_FILE));
  if (text === null) return "the library has no such skill";
  return readSkillManifest(text, skill);
}

/**
 * The rubric a library skill gives a reviewing role, as written: its placeholders are filled by
 * the caller (fillPlaceholders). Null when the skill or its rubric cannot be read; then the
 * review cannot run, and says so.
 */
export async function readRubric(dir: string, skill: string, role: ReviewRole): Promise<string | null> {
  const manifest = await readManifest(dir, skill);
  if (typeof manifest === "string") return null;
  const rel = manifest.roles[role];
  return rel === undefined ? null : readSmall(path.join(dir, skill, ...rel.split("/")));
}
