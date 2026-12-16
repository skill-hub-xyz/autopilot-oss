/**
 * Settings → Skills: Autopilot's library, and for each repository which library skills are on, its
 * default skill, who holds each role, and where its invariants are. Browser-safe: types only,
 * besides the rule and the sentence the server and the web app share.
 *
 *   GET /api/settings/skills   SkillsSettingsData
 *   PUT /api/settings/skills   SaveSkillsSettingsRequest, answers SkillsSettingsData
 *
 * A save is checked with checkRepoSkillSettings (skill-library.ts); a refusal is 400 with one of
 * SKILLS_SAID's sentences, or bindingsRefusal's, as `{ error }`.
 */
import type { ImportedRow } from "../skill-import";
import type { LibrarySkill, RepoSkillSettings } from "../skill-library";
import type { RepoKey } from "../web";

/** One repository's row of the tab. */
export interface RepoSkillsRow {
  /** owner/name, as GitHub has it. */
  repo: string;
  /** The web app's name for it, when it is one of the repositories Autopilot works on by prefix. */
  key: RepoKey | null;
  settings: RepoSkillSettings;
  /** Who saved it last (a GitHub login) and when (ISO 8601). Null while it has the defaults. */
  savedBy: string | null;
  savedAt: string | null;
  /**
   * Which save of the row this is, opaque: a save sends back the one it was read with, and is
   * refused (409, SKILLS_STALE) when the row has been saved since. Left out by a server from before.
   */
  revision?: string;
}

/** GET /api/settings/skills */
export interface SkillsSettingsData {
  /** Every library skill, the default first (LIBRARY_SKILLS). */
  library: LibrarySkill[];
  /** Every repository Autopilot works on, in the order of repositories(). */
  repos: RepoSkillsRow[];
  /** False when nothing can be saved (no bucket): `whyNot` says why, and the tab is read-only. */
  canSave: boolean;
  whyNot: string | null;
  /**
   * True when something is kept and it cannot be read: every repository shows the defaults until
   * the next save writes over it (SKILLS_SAID.keptUnreadable). Left out otherwise.
   */
  unreadable?: true;
  /**
   * The library's imported skills that are not removed, oldest first (core's skill-import.ts).
   * Left out by a server from before.
   */
  imported?: ImportedRow[];
  /** True when the record of imported skills cannot be read: none is shown, offered or given. */
  importedUnreadable?: true;
}

/**
 * GET /api/settings/skills/repos/:repo: what a repository itself gives a run, as its default
 * branch has it, for Settings → Skills' Repository part. Read the way the Send sheet reads the
 * repository's skills, and kept as long (tickets/skills.ts, repoOwnSkills). Read-only: it lives
 * in the repository and is changed there.
 */
export interface RepoOwnSkillsData {
  repo: RepoKey;
  /** The last read of GitHub that worked. Null when none has worked yet. */
  read: RepoOwnRead | null;
  /** GitHub could not be read just now: `read` is the last read that worked, if any. Left out when it was read. */
  failed?: true;
}

export interface RepoOwnRead {
  /** When GitHub was read, ISO 8601. */
  at: string;
  /** The branch read: the repository's default. */
  branch: string;
  /** Its own skills, by name: each `.claude/skills/<folder>/SKILL.md` Claude Code would load, less any named `ap-…`. */
  skills: RepoOwnSkill[];
  /** The CLAUDE.md at its root, on GitHub. Null when there is none. Every run reads it first. */
  claudeMd: string | null;
  /** The AGENTS.md at its root, on GitHub. Null when there is none. Every run reads it after CLAUDE.md. */
  agentsMd: string | null;
  /** How many commands `.claude/commands` holds. Runs do not use them: they are for people to call. */
  commands: number;
}

/** One of the repository's own skills. */
export interface RepoOwnSkill {
  name: string;
  /** From its SKILL.md's front matter. */
  description: string;
  /** Its SKILL.md, from the repository's root. */
  path: string;
  /** Its SKILL.md on GitHub. */
  url: string;
}

/** PUT /api/settings/skills: one repository's settings, whole. */
export interface SaveSkillsSettingsRequest {
  /** owner/name */
  repo: string;
  settings: RepoSkillSettings;
  /** The row's revision as the page read it. A save without one, or with an old one, is refused. */
  revision: string | null;
}

/** What a save is told when the repository's settings were saved since the page read them (409). */
export const SKILLS_STALE = "Someone else saved these settings while you had them open. Reload to see theirs.";
