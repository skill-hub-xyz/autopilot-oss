import { isClaudeEffort, isLibraryName, type ImportedSkillOption } from "@autopilot/core/screens";
import type { ModelPick } from "../../lib/models";
import { apiGet } from "../../api/client";
import type { LibrarySkillOption, RepoSkill, RepoSkills, TicketView } from "../../api/types";

export { useRepoName } from "../../lib/repos";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// Only the outline is checked: the screens cope with a readiness or a repository they do not know.
export function isTicketView(body: unknown): body is TicketView {
  return (
    isRecord(body) &&
    typeof body.key === "string" &&
    typeof body.title === "string" &&
    typeof body.description === "string" &&
    typeof body.url === "string" &&
    (body.repo === null || typeof body.repo === "string") &&
    typeof body.readiness === "string" &&
    typeof body.reason === "string" &&
    typeof body.closed === "boolean" &&
    typeof body.labelled === "boolean" &&
    typeof body.generatedAt === "string"
  );
}

/** A ticket's key as Linear writes it, from what a person typed. Null when it is not one. */
export function ticketKeyOf(typed: string | null | undefined): string | null {
  const key = (typed ?? "").trim().toUpperCase();
  return /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,7}$/.test(key) ? key : null;
}

export const ticketAddress = (key: string) => `/api/tickets/${encodeURIComponent(key)}`;

/** One of the team's tickets, read from Linear now. */
export function getTicket(key: string, signal?: AbortSignal): Promise<TicketView> {
  return apiGet(ticketAddress(key), isTicketView, signal, {
    "no such ticket": "Linear has no such ticket in the team.",
  });
}

export const skillsAddress = (repo: string) => `/api/repos/${encodeURIComponent(repo)}/skills`;

const isSkill = (value: unknown): value is RepoSkill =>
  isRecord(value) && typeof value.name === "string" && typeof value.description === "string";

export function isRepoSkills(body: unknown): body is RepoSkills {
  return isRecord(body) && typeof body.repo === "string" && Array.isArray(body.skills) && body.skills.every(isSkill);
}

/**
 * What the skill picker offers, in its groups: Autopilot's library skills switched on for the
 * repository, the imported skills on for it and live in the library, and the repository's own. `author` is the repository's author binding, which the
 * sheet's Model and Effort start from; null from a server from before, and then the default. A
 * server from before sends no library: its group is empty.
 */
export interface SkillGroups {
  library: LibrarySkillOption[];
  repo: RepoSkill[];
  /** Imported skills switched on for the repository and live in the library. Empty from a server from before. */
  imported: ImportedSkillOption[];
  /** The library skill Autopilot decides on when the repository has none of its own. */
  defaultSkill: string | null;
  /** The imported skill Autopilot decides on before defaultSkill: one of `imported`. */
  defaultImport: string | null;
  /** A model by its id, as kept: the sheet shows one no longer offered as the frame says (pickIn). */
  author: ModelPick | null;
}

const isLibraryOption = (value: unknown): value is LibrarySkillOption =>
  isRecord(value) && isLibraryName(value.name) && typeof value.summary === "string";

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SOURCE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

// The outside world's words: each checked for shape, and the summary kept to the library's bound.
const isImportedOption = (value: unknown): value is ImportedSkillOption =>
  isRecord(value) &&
  typeof value.name === "string" &&
  SKILL_NAME.test(value.name) &&
  !value.name.startsWith("ap-") &&
  typeof value.summary === "string" &&
  value.summary.length <= 300 &&
  typeof value.source === "string" &&
  SOURCE.test(value.source) &&
  typeof value.commit === "string" &&
  COMMIT.test(value.commit);

export function skillGroups(body: RepoSkills): SkillGroups {
  const library = Array.isArray(body.library) ? body.library.filter(isLibraryOption) : [];
  // An import by a name another group has is left out: the run would not use it.
  const imported = Array.isArray(body.imported)
    ? body.imported.filter((one) => isImportedOption(one) && !body.skills.some((skill) => skill.name === one.name))
    : [];
  // A starting value, as kept: the sheet shows an earlier model as the one that took its place,
  // and one no longer offered as the default, at the effort kept (lib/models.ts, pickIn).
  const authorModel = isRecord(body.author) && typeof body.author.model === "string" && body.author.model !== "" ? body.author.model : null;
  const author = isRecord(body.author) && authorModel !== null && isClaudeEffort(body.author.effort)
    ? { model: authorModel, effort: body.author.effort }
    : null;
  return {
    library,
    // A repository's skill never has a library skill's name: the server leaves those out too.
    repo: body.skills.filter((skill) => !skill.name.startsWith("ap-")),
    imported,
    defaultSkill: typeof body.defaultSkill === "string" && isLibraryName(body.defaultSkill) ? body.defaultSkill : null,
    defaultImport: imported.some((one) => one.name === body.defaultImport) ? body.defaultImport! : null,
    author,
  };
}

/** A repository's skills, as its default branch has them, and Autopilot's: what the skill picker offers. */
export function getSkills(repo: string, signal?: AbortSignal): Promise<RepoSkills> {
  return apiGet(skillsAddress(repo), isRepoSkills, signal, {
    "no such repository": "Autopilot does not know that repository.",
  });
}
