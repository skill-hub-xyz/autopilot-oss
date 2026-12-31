import {
  SKILLS_SETTINGS_KEY,
  readSkillsSettings,
  repoSkillSettingsIn,
  runSkillsOf,
  type RepoSkillSettings,
  type RunSkills,
  type SkillsSettingsDoc,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { importedState, importsMissingOf, runImportsOf } from "./skill-imports";
import type { Deps } from "./ports";
import type { ConditionalObjects } from "./web/settings/lease";

/**
 * What Settings → Skills says for a repository: which library skills are off, its default skill,
 * who holds each role, where its invariants are, and whether a reviewer may be the author's kind
 * (core's skill-library.ts; docs/design/README.md, "Skills: the library, roles and reviews").
 *
 * The one place the control function asks. The skill list, the Send sheet's check, the run's
 * input and the reviews all call this and never read the settings themselves.
 *
 * The settings are one document in the bucket, SKILLS_SETTINGS_KEY, by repository. Only Settings
 * writes it (web/settings/skills.ts), and only over the version it read. Each call here reads it
 * afresh, so a save holds from the next run started; a run going on keeps what its input carried.
 */

/** Where the self-check's line is noted from. */
const WHERE = "Settings → Skills";

/** The bucket, when it takes conditional writes: Settings → Skills reads and writes it so. */
export function skillsObjects(deps: Deps): ConditionalObjects | null {
  const objects = deps.ui?.objects as (Deps["ui"]["objects"] & Partial<ConditionalObjects>) | null | undefined;
  if (!objects || typeof objects.getJsonTagged !== "function" || typeof objects.putJsonIf !== "function") return null;
  return objects as ConditionalObjects;
}

/** The document as kept, and its version. */
export interface KeptSkillsSettings {
  /** What it says. Empty when nothing is kept yet, and when what is kept cannot be read. */
  doc: SkillsSettingsDoc;
  /** Its version, for a write over it. Null: nothing is kept yet. */
  etag: string | null;
  /** Something is kept, and it cannot be read: every repository has the defaults. */
  unreadable: boolean;
}

/** The self-check's line when the kept settings cannot be read. */
export const UNREADABLE_NOTE = `${SKILLS_SETTINGS_KEY} cannot be read, so every repository has the defaults until Settings → Skills is saved again`;

const emptyDoc = (): SkillsSettingsDoc => ({ v: 1, repos: {} });

/** Reads the document with its version. Throws when the bucket cannot be read. */
export async function readKeptSkills(objects: ConditionalObjects): Promise<KeptSkillsSettings> {
  const there = await objects.getJsonTagged(SKILLS_SETTINGS_KEY);
  if (there === null || there.value === null || there.value === undefined) return { doc: emptyDoc(), etag: there?.etag ?? null, unreadable: false };
  const doc = readSkillsSettings(there.value);
  return doc === null ? { doc: emptyDoc(), etag: there.etag, unreadable: true } : { doc, etag: there.etag, unreadable: false };
}

/**
 * A repository's settings as they are now. No bucket: the defaults. A document that cannot be
 * read, or a bucket that fails, gives the defaults too, and the self-check says why. Never throws.
 */
export async function skillsFor(deps: Deps, repo: string): Promise<RepoSkillSettings> {
  const objects = deps.ui?.objects ?? null;
  if (!objects) return repoSkillSettingsIn(null, repo);
  let value: unknown;
  try {
    value = await objects.getJson(SKILLS_SETTINGS_KEY);
  } catch (error) {
    deps.recent.note(WHERE, `the settings could not be read, so ${repo} has the defaults: ${safeReason(error)}`);
    return repoSkillSettingsIn(null, repo);
  }
  if (value === null || value === undefined) return repoSkillSettingsIn(null, repo);
  const doc = readSkillsSettings(value);
  if (doc === null) deps.recent.note(WHERE, UNREADABLE_NOTE);
  return repoSkillSettingsIn(doc, repo);
}

/**
 * What a coding run's input carries about skills (RunInput.skills): the repository's settings, the
 * ticket's pick, the imported skills switched on for it that are live in the library now, each
 * pinned to its commit and its copy (skill-imports.ts), and those it cannot be given, with why.
 */
export async function runSkillsFor(deps: Deps, repo: string, picked: string | undefined): Promise<RunSkills> {
  const settings = await skillsFor(deps, repo);
  if (!settings.imported || settings.imported.length === 0) return runSkillsOf(settings, picked);
  const doc = await importedState(deps, WHERE);
  const imports = doc === "unread" ? [] : runImportsOf(settings, doc);
  // What is not given is said on the run's page, and kept with the run (RunSkills.importsMissing).
  return runSkillsOf(settings, picked, imports, importsMissingOf(settings, doc, imports));
}
