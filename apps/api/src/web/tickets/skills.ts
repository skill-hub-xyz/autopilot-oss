import {
  LIBRARY_SKILLS,
  MAX_REPO_SKILLS,
  SKILL_FILE,
  currentBinding,
  repoByKey,
  repoFullName,
  skillHeader,
  boundImport,
  skillOwnerOf,
  type ImportedDoc,
  type ImportedSkillOption,
  type RepoKey,
  type RepoTarget,
  type RepoSkill,
  type RepoSkillSettings,
  type RepoSkills,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { keptRepoToken } from "../../repo-tokens";
import { importedNow } from "../../skill-imports";
import { skillsFor } from "../../skill-settings";
import { mapLimit } from "../ops/actions";
import type { WebCall } from "../route";

/** How long a repository's skills are kept before GitHub is asked again. */
export const SKILLS_TTL_MS = 5 * 60_000;
/** How many of a repository's SKILL.md files are asked of GitHub at once. */
export const SKILL_READS_AT_ONCE = 6;

/**
 * One read of a repository's default branch: its own skills, and what else it gives a run or
 * keeps for people (Settings → Skills shows them). Kept SKILLS_TTL_MS for each copy of the function.
 */
export interface OwnSkillsRead {
  /** When GitHub was read, in ms. */
  at: number;
  skills: RepoSkill[];
  /** The branch read: the repository's default. */
  branch: string;
  /** Each skill's SKILL.md, from the root, by the skill's name. */
  paths: Record<string, string>;
  /** A CLAUDE.md and an AGENTS.md at the root: every run reads them (the worker's prompt, rule 1). */
  claudeMd: boolean;
  agentsMd: boolean;
  /** The commands in `.claude/commands`, for people to call: runs do not use them. */
  commands: number;
}

/** A command Claude Code would offer a person: a Markdown file under `.claude/commands`. */
const COMMAND_FILE = /^\.claude\/commands\/(?:[^/]+\/)*[^/]+\.md$/;

const kept = new WeakMap<Deps, Map<RepoKey, OwnSkillsRead>>();

/**
 * The skills the Send sheet's picker offers for a repository, in two groups (docs/design/README.md,
 * "Skills: the library, roles and reviews"):
 * - Autopilot's: the library's skills switched on for the repository (Settings → Skills), with
 *   its default skill, and the author's binding the sheet's Model and Effort start from.
 * - Imported: the skills from outside switched on for the repository and live in the library,
 *   each with its source, commit and one line of what it is for; and the one "Autopilot
 *   decides" falls to, when it is among them. One whose name the repository's own skill has is
 *   not offered: a run would leave it out.
 * - The repository's own: each `.claude/skills/<folder>/SKILL.md` on its default branch that
 *   Claude Code would load, read the way the worker reads it (skillHeader in core). One named
 *   `ap-…` is Autopilot's name, and is left out, as the worker leaves it out.
 * The worker gives Claude the skills of the commit it works from, and says so when a picked one
 * is not among them. The repository's are kept for five minutes; the settings are read each time.
 */
export async function showSkills({ params, deps }: WebCall): Promise<HttpResponse> {
  const target = repoByKey(params.repo);
  if (!target) return json(404, { error: "no such repository" });
  const settings = await skillsFor(deps, repoFullName(target));
  try {
    const { skills, at } = await repoOwnSkills(deps, target);
    const imported = settings.imported && settings.imported.length > 0 ? await importedNow(deps, "GET /api/repos/:repo/skills") : null;
    return json(200, skillsView(target.key, skills, at, settings, imported));
  } catch (error) {
    deps.recent.note("GET /api/repos/:repo/skills", `GitHub failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "GitHub" });
  }
}

/**
 * The repository's own skills on its default branch, read as the worker reads them, kept five
 * minutes. Settings → Skills checks an imported skill's name against them when it is switched on,
 * and lists them with what else the branch gives a run. Every folder a run looks at is read
 * (MAX_REPO_SKILLS): one call for the tree and one for each SKILL.md, SKILL_READS_AT_ONCE at a
 * time. Throws when GitHub fails: the last read stays kept (keptOwnSkills).
 */
export async function repoOwnSkills(deps: Deps, target: RepoTarget): Promise<OwnSkillsRead> {
  let cache = kept.get(deps);
  if (!cache) kept.set(deps, (cache = new Map()));
  const now = deps.now();
  const hit = cache.get(target.key);
  if (hit && now - hit.at < SKILLS_TTL_MS) return hit;
  const token = await keptRepoToken(deps, target.owner, target.name, "read");
  const repo = deps.repo(token, target.owner, target.name);
  const { defaultBranch } = await repo.info();
  const { paths } = await repo.tree(defaultBranch);
  // In the worker's order: by folder, and the first folder to take a name keeps it. Every folder
  // a run looks at is read, a few at a time: a skill's name is its SKILL.md's, which may not be
  // its folder's, so a name is known to be free only when every one of them has been read.
  const files = paths
    .map((path) => SKILL_FILE.exec(path))
    .filter((found): found is RegExpExecArray => found !== null)
    .sort((a, b) => (a[1]! < b[1]! ? -1 : 1))
    .slice(0, MAX_REPO_SKILLS);
  const read = await mapLimit(files, SKILL_READS_AT_ONCE, async ([path, folder]) => {
    const text = await repo.fileText(path, defaultBranch);
    return text === null ? null : skillHeader(text, folder!);
  });
  const byName = new Map<string, RepoSkill>();
  const skillPaths: Record<string, string> = {};
  read.forEach((skill, at) => {
    if (skill && skillOwnerOf(skill.name) === "repository" && !byName.has(skill.name)) {
      byName.set(skill.name, { name: skill.name, description: skill.description });
      skillPaths[skill.name] = files[at]![0];
    }
  });
  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const entry: OwnSkillsRead = {
    at: now,
    skills,
    branch: defaultBranch,
    paths: skillPaths,
    claudeMd: paths.includes("CLAUDE.md"),
    agentsMd: paths.includes("AGENTS.md"),
    commands: paths.filter((path) => COMMAND_FILE.test(path)).length,
  };
  cache.set(target.key, entry);
  return entry;
}

/** The last read of the repository that worked, however old: null when none has, in this copy. */
export const keptOwnSkills = (deps: Deps, target: RepoTarget): OwnSkillsRead | null => kept.get(deps)?.get(target.key) ?? null;

/** The imported skills on for the repository and live in the library, less any name its own skills have. */
export function importedOffered(settings: Pick<RepoSkillSettings, "imported" | "importedIds" | "importedUpTo">, doc: ImportedDoc | null, own: readonly RepoSkill[]): ImportedSkillOption[] {
  const out: ImportedSkillOption[] = [];
  for (const name of settings.imported ?? []) {
    // The very record switched on here: a later add of the same name is not offered.
    const record = boundImport(settings, doc, name);
    if (!record || own.some((skill) => skill.name === name)) continue;
    out.push({ name, summary: record.description, source: `${record.source.owner}/${record.source.repo}`, commit: record.commit });
  }
  return out;
}

function skillsView(repo: RepoKey, skills: RepoSkill[], at: number, settings: RepoSkillSettings, doc: ImportedDoc | null): RepoSkills {
  const imported = importedOffered(settings, doc, skills);
  const defaultImport = imported.find((one) => one.name === settings.defaultImport)?.name;
  return {
    repo,
    skills,
    library: LIBRARY_SKILLS.filter((skill) => !settings.off.includes(skill.name)).map(({ name, summary }) => ({ name, summary })),
    ...(imported.length > 0 ? { imported } : {}),
    defaultSkill: settings.defaultSkill,
    ...(defaultImport !== undefined ? { defaultImport } : {}),
    // As a new start takes it (currentBinding): an earlier model is the one that took its place, and
    // one added in Settings, Models and since removed is the default, at the effort kept. A
    // repository nobody set has the default Settings, Models keeps (defaultBindings).
    author: currentBinding(settings.bindings.author),
    generatedAt: new Date(at).toISOString(),
  };
}
