/**
 * Skills that Autopilot owns: the library, the roles, who is bound to each, the settings a
 * repository keeps for them, and which skill a run uses. docs/design/README.md, "Skills: the
 * library, roles and reviews", is the source of truth; this file is its contract in code.
 *
 * The library lives in Autopilot's own repository under `skills/`, one folder per skill, named
 * `ap-…`: SKILL.md (what the author follows), autopilot.json (the manifest, read here), and the
 * rubrics its reviewers are given. The worker's image carries the folder; the control function
 * and the web app cannot read it at run time, so LIBRARY_SKILLS says what is in it, and a test
 * fails when the two differ.
 *
 * Browser-safe.
 */

import { CLAUDE_EFFORT_NAMES, DEFAULT_CLAUDE, claudeModelName, currentClaudeModel, defaultClaude, isClaudeEffort, isClaudeModel } from "./claude";
import { CODEX_MODELS, isCodexModel, type CodexModel } from "./codex-models";
import {
  MAX_IMPORTED_ON,
  boundImports,
  importIdOf,
  readImportsMissing,
  readRunImports,
  type ImportedDoc,
  type ImportLeftOut,
  type ImportMissing,
  type RunImport,
} from "./skill-import";
import { SKILL_FILE_NAME } from "./skills";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/* ------------------------------------------------------------------ the library */

/** A library skill's name: `ap-` and a plain name. A repository's skill never has one (see isLibraryName). */
export const LIBRARY_SKILL_NAME = /^ap-[a-z0-9][a-z0-9-]{0,39}$/;

export const isLibraryName = (value: unknown): value is string => typeof value === "string" && LIBRARY_SKILL_NAME.test(value);

/**
 * Whose a skill is. A name that starts with `ap-` is Autopilot's; a repository's skill by such a
 * name is left out. "imported": a skill from outside, added to the library and switched on for
 * the repository (skill-import.ts); only the run's choice says so, never the name.
 */
export type SkillOwner = "autopilot" | "repository" | "imported";

export const skillOwnerOf = (name: string): "autopilot" | "repository" => (name.startsWith("ap-") ? "autopilot" : "repository");

/** The skill a repository falls to when it names none of its own: the general form of a feature ticket. */
export const DEFAULT_LIBRARY_SKILL = "ap-feature";

/** The three roles of a skill. The author writes; the two reviewers judge, and never wrote what they judge. */
export const SKILL_ROLES = ["author", "planReviewer", "codeReviewer"] as const;
export type SkillRole = (typeof SKILL_ROLES)[number];

/** The two reviewing roles, which a manifest gives a rubric. */
export const REVIEW_ROLES = ["planReviewer", "codeReviewer"] as const;
export type ReviewRole = (typeof REVIEW_ROLES)[number];

/** Each role as people say it. */
export const SKILL_ROLE_NAMES: Readonly<Record<SkillRole, string>> = {
  author: "Author",
  planReviewer: "Plan reviewer",
  codeReviewer: "Code reviewer",
};

/** What kind of ticket a skill suits. */
export const SKILL_SUITS = ["feature", "bug", "chore", "security"] as const;
export type SkillSuit = (typeof SKILL_SUITS)[number];

/**
 * A repository's own values a skill or rubric may name as `{{name}}`, filled in when the skill is
 * placed into a run (fillPlaceholders).
 * - `invariants`: the file of the repository's invariants, as Settings → Skills names it.
 * - `test`: the command that runs the repository's whole test suite, as Autopilot knows it.
 */
export const SKILL_PLACEHOLDERS = ["invariants", "test"] as const;
export type SkillPlaceholder = (typeof SKILL_PLACEHOLDERS)[number];

/** What a placeholder becomes when the repository has no value for it. Written to read well in a sentence. */
export const PLACEHOLDER_FALLBACKS: Readonly<Record<SkillPlaceholder, string>> = {
  invariants:
    "the repository's rules file (no file of invariants is set for this repository: take the rules file's own \"never\" and \"always\" rules as its invariants)",
  test: "the repository's own test command (none is set for this repository: find it in its README, its package or build files, or its CI)",
};

/**
 * A text with each known `{{name}}` filled in: a value set is shown as code, a value not set reads
 * as PLACEHOLDER_FALLBACKS says. An unknown `{{…}}` is left as it is.
 */
export function fillPlaceholders(text: string, values: Partial<Record<SkillPlaceholder, string | null>>): string {
  return text.replace(/\{\{([a-z]+)\}\}/g, (whole, name: string) => {
    if (!(SKILL_PLACEHOLDERS as readonly string[]).includes(name)) return whole;
    const value = values[name as SkillPlaceholder];
    if (typeof value === "string" && value.trim() !== "") return `\`${value.trim().replace(/`/g, "'")}\``;
    return PLACEHOLDER_FALLBACKS[name as SkillPlaceholder];
  });
}

/** The placeholders a text names, known or not, each once, in the order they first appear. */
export function placeholdersIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{([^{}\s]{1,40})\}\}/g)].map((match) => match[1]!))];
}

/**
 * A library skill's manifest, `skills/<name>/autopilot.json`. JSON, so reading it needs no new
 * dependency, and read strictly: an unknown key or a value out of bounds makes it unreadable.
 */
export interface SkillManifest {
  /** The manifest's version. 1. */
  v: 1;
  /** The skill's name: its folder's, and its SKILL.md's. */
  name: string;
  /** One line for people: what it is for. Settings → Skills and the Send sheet show it. */
  summary: string;
  /** The kinds of ticket it suits, at least one. */
  suits: SkillSuit[];
  /** Each reviewing role the skill has, by the path of its rubric in the skill's folder. */
  roles: Partial<Record<ReviewRole, string>>;
  /** The placeholders its files use. */
  placeholders: SkillPlaceholder[];
}

export const MANIFEST_FILE = "autopilot.json";
export const MANIFEST_LIMITS = { bytes: 4_096, summary: 160 } as const;

/** A rubric's path in a skill's folder. */
const RUBRIC_PATH = /^reviewers\/[a-z0-9][a-z0-9-]{0,39}\.md$/;
const MANIFEST_KEYS = ["v", "name", "summary", "suits", "roles", "placeholders"];

/** The manifest a file holds, or why it is not one. `folder` is the skill's folder name. */
export function readSkillManifest(text: string, folder: string): SkillManifest | string {
  if (new TextEncoder().encode(text).length > MANIFEST_LIMITS.bytes) return "the manifest is too large";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "the manifest is not JSON";
  }
  if (!isRecord(value)) return "the manifest is not an object";
  const unknown = Object.keys(value).find((key) => !MANIFEST_KEYS.includes(key));
  if (unknown !== undefined) return `the manifest has an unknown key, ${unknown.slice(0, 40)}`;
  const { v, name, summary, suits, roles, placeholders } = value;
  if (v !== 1) return "the manifest's version is not 1";
  if (!isLibraryName(name) || !SKILL_FILE_NAME.test(name)) return "the name is not a library skill's";
  if (name !== folder) return "the name is not the folder's";
  if (typeof summary !== "string" || summary.trim() === "" || summary.length > MANIFEST_LIMITS.summary || /[\r\n]/.test(summary)) {
    return "the summary is not one line of at most 160 characters";
  }
  if (!Array.isArray(suits) || suits.length === 0 || suits.length > SKILL_SUITS.length) return "suits is not a list of kinds";
  if (!suits.every((suit) => (SKILL_SUITS as readonly unknown[]).includes(suit)) || new Set(suits).size !== suits.length) {
    return "suits names a kind twice, or one that is not known";
  }
  if (!isRecord(roles)) return "roles is not an object";
  const read: Partial<Record<ReviewRole, string>> = {};
  for (const [role, path] of Object.entries(roles)) {
    if (!(REVIEW_ROLES as readonly string[]).includes(role)) return `roles names ${role.slice(0, 40)}, which is not a reviewing role`;
    if (typeof path !== "string" || !RUBRIC_PATH.test(path)) return `the rubric of ${role} is not a file under reviewers/`;
    read[role as ReviewRole] = path;
  }
  if (!Array.isArray(placeholders) || placeholders.length > SKILL_PLACEHOLDERS.length) return "placeholders is not a list";
  if (!placeholders.every((name) => (SKILL_PLACEHOLDERS as readonly unknown[]).includes(name)) || new Set(placeholders).size !== placeholders.length) {
    return "placeholders names one twice, or one that is not known";
  }
  return {
    v: 1,
    name,
    summary: summary.trim(),
    suits: suits as SkillSuit[],
    roles: read,
    placeholders: placeholders as SkillPlaceholder[],
  };
}

/** A library skill, as the control function and the web app know it without reading `skills/`. */
export interface LibrarySkill {
  name: string;
  summary: string;
  suits: SkillSuit[];
  /** The roles it has: always the author, then each reviewer it gives a rubric. */
  roles: SkillRole[];
}

/**
 * Every skill in `skills/`, the default first. Kept by hand beside the folder: a test reads the
 * folder and fails when they differ.
 */
export const LIBRARY_SKILLS: readonly LibrarySkill[] = [
  {
    name: "ap-feature",
    summary: "A feature or a fix: ask once, plan against the invariants, write alone, test with no new failures.",
    suits: ["feature", "bug", "chore"],
    roles: ["author", "planReviewer", "codeReviewer"],
  },
];

export const librarySkill = (name: string): LibrarySkill | undefined => LIBRARY_SKILLS.find((skill) => skill.name === name);

/** The index entry a manifest makes: what LIBRARY_SKILLS must hold for it. */
export const libraryEntryOf = (manifest: SkillManifest): LibrarySkill => ({
  name: manifest.name,
  summary: manifest.summary,
  suits: [...manifest.suits],
  roles: ["author", ...REVIEW_ROLES.filter((role) => manifest.roles[role] !== undefined)],
});

/* ------------------------------------------------------------------ models and bindings */

/** The kinds of model. A reviewer is never the author's kind, unless the repository allows it. */
export const MODEL_KINDS = ["claude", "codex"] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

export const MODEL_KIND_NAMES: Readonly<Record<ModelKind, string>> = { claude: "Claude", codex: "Codex" };

/** The Codex models a reviewer may be bound to: in codex-models.ts, which claude.ts reads too. */
export { CODEX_MODELS, isCodexModel, type CodexModel };

/** Codex's reasoning efforts, as its `model_reasoning_effort` takes them, the most first. */
export const CODEX_EFFORTS = ["xhigh", "high", "medium", "low"] as const;
export type CodexEffort = (typeof CODEX_EFFORTS)[number];

export const CODEX_EFFORT_NAMES: Readonly<Record<CodexEffort, string>> = {
  xhigh: "Extra high effort",
  high: "High effort",
  medium: "Medium effort",
  low: "Low effort",
};

export const isCodexEffort = (value: unknown): value is CodexEffort => (CODEX_EFFORTS as readonly unknown[]).includes(value);

/** The kind a model is, by the lists it is in. Null for a model no list has. */
export function modelKind(model: string): ModelKind | null {
  if (isClaudeModel(model)) return "claude";
  if (isCodexModel(model)) return "codex";
  return null;
}

/** The kinds of model that can review today. Claude as a reviewer is not built. */
export const REVIEWER_KINDS_BUILT: readonly ModelKind[] = ["codex"];

/** A role's model and effort. Its kind follows from the model (modelKind). */
export interface RoleBinding {
  model: string;
  effort: string;
}

export interface RoleBindings {
  /** The Send sheet's Model and Effort before a person picks: a ticket's own pick wins. */
  author: RoleBinding;
  planReviewer: RoleBinding;
  codeReviewer: RoleBinding;
}

/** Out of the box: the author is Opus 5.6 at max, both reviewers Codex at high effort. */
export const DEFAULT_BINDINGS: Readonly<RoleBindings> = {
  author: { model: DEFAULT_CLAUDE.model, effort: DEFAULT_CLAUDE.effort },
  planReviewer: { model: "default", effort: "high" },
  codeReviewer: { model: "default", effort: "high" },
};

/** A copy of the defaults, safe to change. The author is the default Settings, Models keeps (defaultClaude). */
export const defaultBindings = (): RoleBindings => ({
  author: { ...defaultClaude() },
  planReviewer: { ...DEFAULT_BINDINGS.planReviewer },
  codeReviewer: { ...DEFAULT_BINDINGS.codeReviewer },
});

/** A binding whose model is known and whose effort is one its kind takes. The author is always a Claude model. */
export function readBinding(value: unknown, role: SkillRole): RoleBinding | null {
  if (!isRecord(value)) return null;
  const { model, effort } = value;
  if (typeof model !== "string" || typeof effort !== "string") return null;
  const kind = modelKind(model);
  if (kind === null || (role === "author" && kind !== "claude")) return null;
  if (kind === "claude" ? !isClaudeEffort(effort) : !isCodexEffort(effort)) return null;
  return { model, effort };
}

export function readBindings(value: unknown): RoleBindings | null {
  if (!isRecord(value)) return null;
  const author = readBinding(value.author, "author");
  const planReviewer = readBinding(value.planReviewer, "planReviewer");
  const codeReviewer = readBinding(value.codeReviewer, "codeReviewer");
  return author && planReviewer && codeReviewer ? { author, planReviewer, codeReviewer } : null;
}

/** A binding as a new choice takes it: an earlier Claude model is the one that took its place (core's claude.ts), its effort kept. */
export const currentBinding = (binding: RoleBinding): RoleBinding => ({
  model: modelKind(binding.model) === "claude" ? (currentClaudeModel(binding.model) ?? binding.model) : binding.model,
  effort: binding.effort,
});

/** Each role's binding as a new choice takes it (currentBinding). */
export const currentBindings = (bindings: RoleBindings): RoleBindings => ({
  author: currentBinding(bindings.author),
  planReviewer: currentBinding(bindings.planReviewer),
  codeReviewer: currentBinding(bindings.codeReviewer),
});

/** A binding as people say it: "Opus 5.6 · Max effort", "Opus 5.5 · Max effort" for one kept from before, "Codex · High effort". */
export function bindingName(binding: RoleBinding): string {
  const kind = modelKind(binding.model);
  if (kind === "claude") {
    const effort = isClaudeEffort(binding.effort) ? CLAUDE_EFFORT_NAMES[binding.effort] : binding.effort;
    return `${claudeModelName(binding.model)} · ${effort}`;
  }
  const model = CODEX_MODELS.find((known) => known.id === binding.model)?.name ?? binding.model;
  const effort = isCodexEffort(binding.effort) ? CODEX_EFFORT_NAMES[binding.effort] : binding.effort;
  return `${model} · ${effort}`;
}

/**
 * Why a set of bindings is refused, in a sentence for a person, or null when it is fine. The one
 * rule, checked when Settings → Skills is saved, when a ticket is sent, and in the worker before
 * each review: the judge is never the author.
 * - A reviewer of the author's kind is refused, unless the repository allows it
 *   (`sameKindAllowed`); even then, never the author's own model.
 * - A reviewer of a kind that cannot review yet is refused.
 */
export function bindingsRefusal(bindings: RoleBindings, sameKindAllowed: boolean): string | null {
  const author = modelKind(bindings.author.model);
  if (author !== "claude") return "The author must be a Claude model.";
  for (const role of REVIEW_ROLES) {
    const binding = bindings[role];
    const kind = modelKind(binding.model);
    const who = SKILL_ROLE_NAMES[role];
    if (kind === null) return `The ${who.toLowerCase()} is not a model Autopilot knows.`;
    if (kind === author && binding.model === bindings.author.model) {
      return `The ${who.toLowerCase()} is the same model as the author. A reviewer must never judge its own work: pick another model.`;
    }
    if (kind === author && !sameKindAllowed) {
      return `The ${who.toLowerCase()} is a ${MODEL_KIND_NAMES[kind]} model, like the author. A reviewer must be a different kind of model, unless this repository allows the same kind.`;
    }
    if (!REVIEWER_KINDS_BUILT.includes(kind)) {
      return `${MODEL_KIND_NAMES[kind]} cannot review yet: bind the ${who.toLowerCase()} to ${REVIEWER_KINDS_BUILT.map((built) => MODEL_KIND_NAMES[built]).join(" or ")}.`;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ a repository's settings */

/** A repository's file of invariants: a relative path of plain segments, never into `.git`. */
const INVARIANTS_SEGMENT = /^[A-Za-z0-9_.][A-Za-z0-9._-]{0,99}$/;
export const MAX_INVARIANTS_PATH = 200;

export function isInvariantsPath(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value.length > MAX_INVARIANTS_PATH) return false;
  const segments = value.split("/");
  return segments.length <= 8 && segments.every((part) => INVARIANTS_SEGMENT.test(part) && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

/** What Settings → Skills keeps for one repository. */
export interface RepoSkillSettings {
  /** Library skills switched off for the repository: not offered, not used. The default skill is never off. */
  off: string[];
  /** The library skill "Autopilot decides" falls to when the repository has no skill of its own; its rubrics judge every run. */
  defaultSkill: string;
  bindings: RoleBindings;
  /** The repository's file of invariants, from its root. Null: none is set. */
  invariants: string | null;
  /** A reviewer may be the author's kind of model (never its own model). Off by default. */
  sameKindAllowed: boolean;
  /**
   * The reviewers read a copy of the repository at the commit, beside the change. Off unless
   * true (absent is off; false is kept as absent; any other value is refused): with it on, the whole tree at that commit goes to the reviewer's model (today Codex's
   * provider), not only the change, and what is sent cannot be taken back. Settings and inputs
   * from before have no such field, and read as off.
   */
  reviewersReadRepository?: boolean;
  /**
   * Imported skills switched on for the repository, by name (core's skill-import.ts): off until
   * switched on, at most MAX_IMPORTED_ON. Left out when none is on, so settings from before read
   * the same. A name with no live record in the library is never offered or given.
   */
  imported?: string[];
  /**
   * For each import on, the record it was switched on for (core's importIdOf): a removal and a
   * later add of the same name never share it, so the later one is off until a person switches
   * it on. Written by the control function on each save, never taken from the browser as it is.
   * Left out by settings from before: their names then stand for importedUpTo's rule.
   */
  importedIds?: Record<string, string>;
  /**
   * Not kept: filled in as a repository's settings from before ids are read (repoSkillSettingsIn),
   * as when they were saved. Each name on stands for the record of that name added by then.
   */
  importedUpTo?: string;
  /**
   * The imported skill "Autopilot decides" falls to, by name: one of `imported`. Left out when
   * none, so settings from before read the same. It guides the writer only: `defaultSkill` stays,
   * its rubrics judge every run, and a run falls to it when the import cannot be given. An import
   * removed from the library is simply not given, and the run falls to `defaultSkill`.
   */
  defaultImport?: string;
}

export const defaultRepoSkillSettings = (): RepoSkillSettings => ({
  off: [],
  defaultSkill: DEFAULT_LIBRARY_SKILL,
  bindings: defaultBindings(),
  invariants: null,
  sameKindAllowed: false,
});

/** Where Settings → Skills is kept in the bucket: one document for every repository. */
export const SKILLS_SETTINGS_KEY = "config/skills/settings.json";

/** The kept document. A repository it does not name has the defaults. */
export interface SkillsSettingsDoc {
  v: 1;
  /** By repository, as `owner/name` in lower case (repoSkillsKey). */
  repos: Record<string, KeptRepoSkills>;
}

export interface KeptRepoSkills extends RepoSkillSettings {
  /** Who saved it last, a GitHub login, and when (ISO 8601). */
  by: string;
  at: string;
}

/** A repository's key in the document: `owner/name`, in lower case. */
export const repoSkillsKey = (repo: string): string => repo.toLowerCase();

const REPO_FULL_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** The most repositories the document keeps. */
export const MAX_SKILLS_REPOS = 200;

/**
 * What a person asked for one repository, checked: every library skill named exists, the default
 * is on, the path is plain, and the bindings are not refused (bindingsRefusal). The refusal is a
 * sentence for the person. A choice as it comes in, and the kept settings as a new start reads
 * them: an earlier Claude model is the one that took its place (currentBindings), and the
 * judge-and-author rule is checked on the models after that.
 */
export function checkRepoSkillSettings(value: unknown): { ok: true; value: RepoSkillSettings } | { ok: false; why: string } {
  return checkSettings(value, "current");
}

/**
 * checkRepoSkillSettings, with the bindings as a new choice takes them (`current`), or as they
 * were kept (`kept`: what a run was started with, read for that run or to say what it used).
 */
function checkSettings(value: unknown, models: "current" | "kept"): { ok: true; value: RepoSkillSettings } | { ok: false; why: string } {
  if (!isRecord(value)) return { ok: false, why: SKILLS_SAID.unreadable };
  const { off, defaultSkill, bindings, invariants, sameKindAllowed } = value;
  if (!Array.isArray(off) || off.length > LIBRARY_SKILLS.length || !off.every((name) => typeof name === "string")) {
    return { ok: false, why: SKILLS_SAID.unreadable };
  }
  const unknown = off.find((name) => librarySkill(name as string) === undefined);
  if (unknown !== undefined) return { ok: false, why: SKILLS_SAID.unknownSkill };
  if (typeof defaultSkill !== "string" || librarySkill(defaultSkill) === undefined) return { ok: false, why: SKILLS_SAID.unknownSkill };
  if (off.includes(defaultSkill)) return { ok: false, why: SKILLS_SAID.defaultOff };
  if (invariants !== null && !isInvariantsPath(invariants)) return { ok: false, why: SKILLS_SAID.invariants };
  if (typeof sameKindAllowed !== "boolean") return { ok: false, why: SKILLS_SAID.unreadable };
  const { reviewersReadRepository } = value;
  if (reviewersReadRepository !== undefined && typeof reviewersReadRepository !== "boolean") return { ok: false, why: SKILLS_SAID.unreadable };
  const { imported } = value;
  if (imported !== undefined) {
    if (!Array.isArray(imported) || !imported.every((name) => typeof name === "string" && SKILL_FILE_NAME.test(name) && !name.startsWith("ap-"))) {
      return { ok: false, why: SKILLS_SAID.unreadable };
    }
    if (new Set(imported).size > MAX_IMPORTED_ON) return { ok: false, why: SKILLS_SAID.importedTooMany };
  }
  const { importedIds, importedUpTo } = value;
  let ids: Record<string, string> | undefined;
  if (importedIds !== undefined) {
    if (!isRecord(importedIds) || Object.keys(importedIds).length > MAX_IMPORTED_ON) return { ok: false, why: SKILLS_SAID.unreadable };
    ids = {};
    for (const [name, id] of Object.entries(importedIds)) {
      if (typeof id !== "string" || !IMPORT_ID_TEXT.test(id)) return { ok: false, why: SKILLS_SAID.unreadable };
      // Only the names on: an id of one switched off is dropped.
      if (Array.isArray(imported) && imported.includes(name)) ids[name] = id;
    }
  }
  if (importedUpTo !== undefined && (typeof importedUpTo !== "string" || importedUpTo.length > 40 || Number.isNaN(Date.parse(importedUpTo)))) {
    return { ok: false, why: SKILLS_SAID.unreadable };
  }
  const { defaultImport } = value;
  if (defaultImport !== undefined) {
    if (typeof defaultImport !== "string") return { ok: false, why: SKILLS_SAID.unreadable };
    if (!Array.isArray(imported) || !imported.includes(defaultImport)) return { ok: false, why: SKILLS_SAID.defaultImportOff };
  }
  const given = readBindings(bindings);
  if (given === null) return { ok: false, why: SKILLS_SAID.bindings };
  const read = models === "current" ? currentBindings(given) : given;
  const refused = bindingsRefusal(read, sameKindAllowed);
  if (refused !== null) return { ok: false, why: refused };
  return {
    ok: true,
    value: {
      off: [...new Set(off as string[])].sort(),
      defaultSkill,
      bindings: read,
      invariants,
      sameKindAllowed,
      // Off is left out: settings and inputs from before read the same.
      ...(reviewersReadRepository === true ? { reviewersReadRepository: true } : {}),
      ...(Array.isArray(imported) && imported.length > 0 ? { imported: [...new Set(imported as string[])].sort() } : {}),
      ...(ids !== undefined && Object.keys(ids).length > 0 ? { importedIds: ids } : {}),
      ...(typeof importedUpTo === "string" && Array.isArray(imported) && imported.length > 0 ? { importedUpTo } : {}),
      ...(typeof defaultImport === "string" ? { defaultImport } : {}),
    },
  };
}

/** An import's id as a setting keeps it: an add's own (16 hex digits), or a record from before's addedAt. */
const IMPORT_ID_TEXT = /^[0-9A-Za-z:.+-]{1,40}$/;

/** The sentences a save of Settings → Skills is refused with, word for word. */
export const SKILLS_SAID = {
  unreadable: "These settings cannot be read. Reload the page and try again.",
  unknownSkill: "A skill named here is not in Autopilot's library.",
  defaultOff: "The default skill cannot be switched off. Pick another default first.",
  invariants: "The invariants file must be a path in the repository, such as docs/invariants.md.",
  bindings: "Pick a model and an effort for each role.",
  importedTooMany: `At most ${MAX_IMPORTED_ON} imported skills can be on for one repository.`,
  defaultImportOff: "The imported skill chosen as the default must be switched on for this repository.",
  noRepo: "Autopilot does not work on that repository.",
  noBucket: "Autopilot has nowhere to keep these settings yet.",
  /** A member reads the library and each repository's skills; only an admin changes them (Team, step 4). */
  adminsOnly: "Only an admin adds, removes or changes skills. You pick them for each ticket on the Send sheet.",
  /** Settings → Skills' line when what is kept cannot be read (SkillsSettingsData.unreadable). */
  keptUnreadable: "The saved settings could not be read, so every repository has the defaults until the next save.",
} as const;

/**
 * The kept document, or null when it cannot be read: then every repository has the defaults, and
 * the self-check says why. A repository whose settings would now be refused (a skill gone from
 * the library) is read with that part mended: a gone skill is no longer off, a gone default is
 * DEFAULT_LIBRARY_SKILL.
 */
export function readSkillsSettings(value: unknown): SkillsSettingsDoc | null {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.repos)) return null;
  const entries = Object.entries(value.repos);
  if (entries.length > MAX_SKILLS_REPOS) return null;
  const repos: Record<string, KeptRepoSkills> = {};
  for (const [key, kept] of entries) {
    if (!REPO_FULL_NAME.test(key) || key !== key.toLowerCase() || !isRecord(kept)) return null;
    if (typeof kept.by !== "string" || !LOGIN.test(kept.by) || typeof kept.at !== "string" || Number.isNaN(Date.parse(kept.at))) return null;
    const off = Array.isArray(kept.off) ? kept.off.filter((name): name is string => typeof name === "string" && librarySkill(name) !== undefined) : null;
    const defaultSkill = typeof kept.defaultSkill === "string" && librarySkill(kept.defaultSkill) ? kept.defaultSkill : DEFAULT_LIBRARY_SKILL;
    // A default import that is not on (which a save refuses) is read as none.
    const defaultImport = Array.isArray(kept.imported) && kept.imported.includes(kept.defaultImport) ? kept.defaultImport : undefined;
    // importedUpTo is never kept: it is filled in as the settings are read (repoSkillSettingsIn).
    const checked = checkRepoSkillSettings({ ...kept, off: (off ?? []).filter((name) => name !== defaultSkill), defaultSkill, defaultImport, importedUpTo: undefined });
    if (off === null || !checked.ok) return null;
    repos[key] = { ...checked.value, by: kept.by, at: kept.at };
  }
  return { v: 1, repos };
}

/** One repository's settings from the document: the defaults when it names none. */
export function repoSkillSettingsIn(doc: SkillsSettingsDoc | null, repo: string): RepoSkillSettings {
  const kept = doc?.repos[repoSkillsKey(repo)];
  if (!kept) return defaultRepoSkillSettings();
  const { by: _by, at, ...settings } = kept;
  return {
    ...settings,
    off: [...settings.off],
    bindings: readBindings(settings.bindings) ?? defaultBindings(),
    ...(settings.imported ? { imported: [...settings.imported] } : {}),
    ...(settings.importedIds ? { importedIds: { ...settings.importedIds } } : {}),
    // Saved before ids: each name stands for the record of that name in the library when it was saved.
    ...(settings.imported && settings.imported.length > 0 && settings.importedIds === undefined ? { importedUpTo: at } : {}),
  };
}

/**
 * A repository's settings with only the switches bound to the records they were turned on for
 * (core's boundImport): a name with no live record, or whose live record is a later add, is off,
 * and so is a default import that is. What the form shows and saves from, and where an import is
 * said to be on.
 */
export function boundSettings(settings: RepoSkillSettings, doc: ImportedDoc | null): RepoSkillSettings {
  const { imported: _imported, importedIds: _ids, importedUpTo: _upTo, defaultImport, ...rest } = settings;
  const on = boundImports(settings, doc);
  const names = on.map((record) => record.name);
  return {
    ...rest,
    off: [...settings.off],
    ...(names.length > 0 ? { imported: names, importedIds: Object.fromEntries(on.map((record) => [record.name, importIdOf(record)])) } : {}),
    ...(defaultImport !== undefined && names.includes(defaultImport) ? { defaultImport } : {}),
  };
}

/* ------------------------------------------------------------------ what a run is given */

/**
 * What a coding run's input carries about skills (RunInput.skills): the repository's settings as
 * they were when the run started, and the skill picked for the ticket. Left out by a control
 * function from before, and then the worker uses defaultRunSkills.
 */
export interface RunSkills extends RepoSkillSettings {
  /** The skill picked on the Send sheet, library or repository, by name. Null: Autopilot decides. */
  picked: string | null;
  /**
   * The imported skills on for the repository and live in the library when the run started, each
   * pinned to its commit and its copy (core's skill-import.ts). Left out when none: a run from
   * before has none, and the worker then behaves as it always did.
   */
  runImports?: RunImport[];
  /**
   * The imported skills switched on that the run could not be given, said as it started: its
   * default import gone from the library, or every one when the library could not be read. The
   * run's page says each as left out, and a run that goes on from this one says the same. Left out
   * when none: a run from before has none.
   */
  importsMissing?: ImportMissing[];
}

export const defaultRunSkills = (picked: string | null = null): RunSkills => ({ ...defaultRepoSkillSettings(), picked });

/**
 * RunInput.skills, when it is well formed. Otherwise undefined, and the worker goes by the
 * defaults. Read as they were kept: an earlier model in them stays as it is, for the run they
 * were kept for (a new start goes by currentRunSkills).
 */
export function readRunSkills(value: unknown): RunSkills | undefined {
  if (!isRecord(value)) return undefined;
  const { picked } = value;
  if (picked !== null && (typeof picked !== "string" || !SKILL_FILE_NAME.test(picked))) return undefined;
  const checked = checkSettings(value, "kept");
  if (!checked.ok) return undefined;
  const runImports = value.runImports === undefined ? [] : readRunImports(value.runImports);
  const importsMissing = value.importsMissing === undefined ? [] : readImportsMissing(value.importsMissing);
  if (runImports === null || importsMissing === null) return undefined;
  return { ...checked.value, picked, ...(runImports.length > 0 ? { runImports } : {}), ...(importsMissing.length > 0 ? { importsMissing } : {}) };
}

/** A run's kept skills as a new run that goes on from it takes them: its bindings as a new choice takes them (currentBindings). */
export const currentRunSkills = (skills: RunSkills): RunSkills => ({ ...skills, bindings: currentBindings(skills.bindings) });

/** The RunInput.skills of a run: the repository's settings and the ticket's pick. */
export const runSkillsOf = (
  settings: RepoSkillSettings,
  picked: string | null | undefined,
  runImports: readonly RunImport[] = [],
  importsMissing: readonly ImportMissing[] = [],
): RunSkills => ({
  ...settings,
  off: [...settings.off],
  ...(settings.imported ? { imported: [...settings.imported] } : {}),
  ...(runImports.length > 0 ? { runImports: runImports.map((one) => ({ ...one })) } : {}),
  ...(importsMissing.length > 0 ? { importsMissing: importsMissing.map((one) => ({ ...one })) } : {}),
  bindings: { author: { ...settings.bindings.author }, planReviewer: { ...settings.bindings.planReviewer }, codeReviewer: { ...settings.bindings.codeReviewer } },
  picked: picked ?? null,
});

/* ------------------------------------------------------------------ which skill a run uses */

/**
 * Why a run uses the skill it uses:
 * - `picked`: the skill picked on the Send sheet, which the run has.
 * - `repository`: Autopilot decides, and the repository has skills of its own: Claude uses the
 *   one that fits, or else the fallback (the default import when it was given, or else the
 *   default library skill).
 * - `default`: Autopilot decides, the repository has none: its default import when it was given,
 *   or else its default library skill.
 * - `none`: no skill (the default library skill is not in the library, which a test forbids).
 */
export type SkillWhy = "picked" | "repository" | "default" | "none";

/**
 * Why a picked skill was not used: gone from the run's skills, switched off, an imported skill
 * removed from the library, or one left out of the run (ImportLeftOut: the relay, its copy, an
 * `ap-` name).
 */
export type PickMissed = "gone" | "off" | "removed" | Exclude<ImportLeftOut, "repository">;

export const PICK_MISSED: readonly PickMissed[] = ["gone", "off", "removed", "relay", "copy", "autopilot", "unread"];

export interface SkillUse {
  /** The skill Claude loads first. Null under `repository` (Claude picks) and `none`. */
  skill: string | null;
  owner: SkillOwner | null;
  why: SkillWhy;
  /** Under `repository`: the skill Claude uses when none of the repository's fits. */
  fallback: string | null;
  /** True when the fallback is an imported skill (the default import); else it is a library skill. */
  fallbackImported?: true;
  /** The library skill whose rubrics the run's reviews use. Always one: an imported skill never judges. */
  rubric: string;
  /** Set when a skill was picked and is not used: which, and why. The run then goes as if none was picked. */
  missed?: { skill: string; why: PickMissed };
}

/** The imported skills a run staged, and those it left out with why (the worker's stageImported). */
export interface ImportsStaged {
  given: readonly string[];
  leftOut: readonly { name: string; why: ImportLeftOut }[];
}

const NO_IMPORTS: ImportsStaged = { given: [], leftOut: [] };

/**
 * Which skill a run uses, case by case (the design's table). `repoSkills` are the repository's
 * skills the run has, at the commit it works from; `library` the library's skills the image
 * carries; `imports` the imported skills it staged and left out. Pure: the worker calls it once
 * it has staged them all. A pick only chooses among what was staged: it never stages anything.
 */
export function chooseSkill(
  skills: Pick<RunSkills, "picked" | "off" | "defaultSkill"> & Partial<Pick<RunSkills, "imported" | "defaultImport">>,
  repoSkills: readonly string[],
  library: readonly string[] = LIBRARY_SKILLS.map((skill) => skill.name),
  imports: ImportsStaged = NO_IMPORTS,
): SkillUse {
  const on = library.filter((name) => !skills.off.includes(name));
  const defaultSkill = on.includes(skills.defaultSkill) ? skills.defaultSkill : on.includes(DEFAULT_LIBRARY_SKILL) ? DEFAULT_LIBRARY_SKILL : null;
  const rubricOf = (used: string | null) =>
    used !== null && library.includes(used)
      ? used
      : library.includes(skills.defaultSkill)
        ? skills.defaultSkill
        : DEFAULT_LIBRARY_SKILL;
  let missed: SkillUse["missed"];
  const { picked } = skills;
  if (picked !== null) {
    if (skillOwnerOf(picked) === "autopilot") {
      if (on.includes(picked)) return { skill: picked, owner: "autopilot", why: "picked", fallback: null, rubric: picked };
      missed = { skill: picked, why: library.includes(picked) ? "off" : "gone" };
    } else if (imports.given.includes(picked)) {
      return { skill: picked, owner: "imported", why: "picked", fallback: null, rubric: rubricOf(null) };
    } else if (repoSkills.includes(picked)) {
      // The repository's own skill by that name (an import by it is left out, and said apart).
      return { skill: picked, owner: "repository", why: "picked", fallback: null, rubric: rubricOf(null) };
    } else {
      const left = imports.leftOut.find((one) => one.name === picked);
      missed = {
        skill: picked,
        why: left !== undefined && left.why !== "repository" ? left.why : (skills.imported ?? []).includes(picked) ? "removed" : "gone",
      };
    }
  }
  const named = repoSkills.filter((name) => skillOwnerOf(name) === "repository");
  const defaultImport = skills.defaultImport !== undefined && imports.given.includes(skills.defaultImport) ? skills.defaultImport : null;
  const decided: SkillUse =
    named.length > 0
      ? defaultImport !== null
        ? { skill: null, owner: "repository", why: "repository", fallback: defaultImport, fallbackImported: true, rubric: rubricOf(defaultSkill) }
        : { skill: null, owner: "repository", why: "repository", fallback: defaultSkill, rubric: rubricOf(defaultSkill) }
      : defaultImport !== null
        ? { skill: defaultImport, owner: "imported", why: "default", fallback: null, rubric: rubricOf(defaultSkill) }
        : defaultSkill !== null
          ? { skill: defaultSkill, owner: "autopilot", why: "default", fallback: null, rubric: defaultSkill }
          : { skill: null, owner: null, why: "none", fallback: null, rubric: rubricOf(null) };
  return missed ? { ...decided, missed } : decided;
}
