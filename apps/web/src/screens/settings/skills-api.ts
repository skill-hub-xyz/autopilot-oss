import type { RepoOwnSkillsData, SaveSkillsSettingsRequest, SkillsSettingsData } from "@autopilot/core/screens";
import { ApiError, apiGet, apiPut } from "../../api/client";

/** Settings → Skills' calls to the server, and the outline each answer must have. */

export const SKILLS_SETTINGS_KEY = "/api/settings/skills";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((one) => typeof one === "string");
const isBinding = (value: unknown) => isRecord(value) && typeof value.model === "string" && typeof value.effort === "string";

function isRow(value: unknown): boolean {
  if (!isRecord(value) || typeof value.repo !== "string" || !isRecord(value.settings)) return false;
  const { off, defaultSkill, bindings, invariants, sameKindAllowed } = value.settings;
  return (
    (typeof value.key === "string" || value.key === null) &&
    (typeof value.savedBy === "string" || value.savedBy === null) &&
    (typeof value.savedAt === "string" || value.savedAt === null) &&
    (value.revision === undefined || typeof value.revision === "string") &&
    isStrings(off) &&
    typeof defaultSkill === "string" &&
    isRecord(bindings) &&
    isBinding(bindings.author) &&
    isBinding(bindings.planReviewer) &&
    isBinding(bindings.codeReviewer) &&
    (typeof invariants === "string" || invariants === null) &&
    typeof sameKindAllowed === "boolean" &&
    (value.settings.reviewersReadRepository === undefined || typeof value.settings.reviewersReadRepository === "boolean")
  );
}

export const isSkillsSettingsData = (body: unknown): body is SkillsSettingsData =>
  isRecord(body) &&
  Array.isArray(body.library) &&
  body.library.every(
    (skill) => isRecord(skill) && typeof skill.name === "string" && typeof skill.summary === "string" && isStrings(skill.suits) && isStrings(skill.roles),
  ) &&
  Array.isArray(body.repos) &&
  body.repos.every(isRow) &&
  typeof body.canSave === "boolean" &&
  (typeof body.whyNot === "string" || body.whyNot === null);

export const getSkillsSettings = (signal?: AbortSignal) => apiGet(SKILLS_SETTINGS_KEY, isSkillsSettingsData, signal);

/** A repository's own skills and rules files, by the web app's name for it. */
export const repoOwnAddress = (repo: string) => `/api/settings/skills/repos/${encodeURIComponent(repo)}`;

const isLink = (value: unknown) => value === null || (typeof value === "string" && value.startsWith("https://"));

export const isRepoOwnSkillsData = (body: unknown): body is RepoOwnSkillsData => {
  if (!isRecord(body) || typeof body.repo !== "string" || (body.failed !== undefined && body.failed !== true)) return false;
  const { read } = body;
  if (read === null) return true;
  return (
    isRecord(read) &&
    typeof read.at === "string" &&
    typeof read.branch === "string" &&
    Array.isArray(read.skills) &&
    read.skills.every(
      (skill) =>
        isRecord(skill) &&
        typeof skill.name === "string" &&
        typeof skill.description === "string" &&
        typeof skill.path === "string" &&
        typeof skill.url === "string" &&
        skill.url.startsWith("https://"),
    ) &&
    isLink(read.claudeMd) &&
    isLink(read.agentsMd) &&
    typeof read.commands === "number"
  );
};

/** A repository's own part, or `before` from a server from before it, which has no such route. */
export type RepoOwnAnswer = RepoOwnSkillsData | { before: true };

export async function getRepoOwnSkills(repo: string, signal?: AbortSignal): Promise<RepoOwnAnswer> {
  try {
    return await apiGet(repoOwnAddress(repo), isRepoOwnSkillsData, signal);
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return { before: true };
    throw cause;
  }
}

/**
 * Saves one repository's settings, whole. It answers the tab, read again. A refusal is the
 * server's own sentence, written for the person (SKILLS_SAID, bindingsRefusal), shown as it is.
 */
export async function saveSkillsSettings(request: SaveSkillsSettingsRequest): Promise<SkillsSettingsData> {
  try {
    return await apiPut(SKILLS_SETTINGS_KEY, request, isSkillsSettingsData);
  } catch (cause) {
    if (cause instanceof ApiError && (cause.status === 400 || cause.status === 409) && cause.said) {
      throw new ApiError(cause.said, cause.status, cause.said);
    }
    throw cause;
  }
}
