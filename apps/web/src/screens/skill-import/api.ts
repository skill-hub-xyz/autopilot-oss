import type { LookAnswer, NewerVersionData, SkillReadingData } from "@autopilot/core/screens";
import { ApiError, apiGet, apiPost, type Check } from "../../api/client";

/**
 * Add a skill from outside: the calls to the server (apps/api/src/web/settings/skill-import.ts)
 * and the outline each answer must have. A refusal is the server's own sentence, written for the
 * person, shown as it is.
 */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const lookPath = (look: string) => `/api/settings/skills/looks/${encodeURIComponent(look)}`;
export const importedPath = (name: string) => `/api/settings/skills/imported/${encodeURIComponent(name)}`;

const isFile = (value: unknown) =>
  isRecord(value) &&
  typeof value.path === "string" &&
  typeof value.program === "boolean" &&
  typeof value.bytes === "number" &&
  (typeof value.text === "string" || value.text === null);

export const isReading: Check<SkillReadingData> = (body): body is SkillReadingData =>
  isRecord(body) &&
  typeof body.name === "string" &&
  typeof body.description === "string" &&
  typeof body.commit === "string" &&
  typeof body.committedAt === "string" &&
  typeof body.copy === "string" &&
  (typeof body.look === "string" || body.look === null) &&
  isRecord(body.source) &&
  typeof body.source.owner === "string" &&
  typeof body.source.repo === "string" &&
  typeof body.source.path === "string" &&
  isRecord(body.licence) &&
  isRecord(body.counts) &&
  Array.isArray(body.files) &&
  body.files.every(isFile) &&
  (body.reading === undefined || (isRecord(body.reading) && ["kept", "reading", "failed", "none"].includes(String(body.reading.state))));

/** The server's sentence, when it sent one, in place of the general words. */
async function said<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    if (cause instanceof ApiError && (cause.status ?? 0) >= 400 && (cause.status ?? 0) < 500 && cause.said) throw new ApiError(cause.said, cause.status, cause.said);
    if (cause instanceof ApiError && cause.status === 502 && cause.said) throw new ApiError(cause.said, cause.status, cause.said);
    throw cause;
  }
}

export const getLook = (look: string, signal?: AbortSignal) => said(() => apiGet(lookPath(look), isReading, signal));
export const getImportedSkill = (name: string, signal?: AbortSignal) => said(() => apiGet(importedPath(name), isReading, signal));

const isListing = (value: unknown) =>
  isRecord(value) &&
  typeof value.owner === "string" &&
  typeof value.repo === "string" &&
  typeof value.path === "string" &&
  typeof value.commit === "string" &&
  typeof value.committedAt === "string" &&
  typeof value.found === "number" &&
  Array.isArray(value.skills) &&
  value.skills.every(
    (skill) =>
      isRecord(skill) &&
      typeof skill.path === "string" &&
      typeof skill.files === "number" &&
      typeof skill.programs === "number" &&
      (typeof skill.name === "string" || skill.name === null) &&
      (typeof skill.description === "string" || skill.description === null) &&
      (typeof skill.why === "string" || skill.why === null) &&
      Array.isArray(skill.warnings),
  );

/**
 * Look: the server reads the address from GitHub. A skill's folder is kept and answers its
 * reading's key; a folder of several skills answers the listing. `pick` is Read it from a
 * listing: that folder, at the listing's commit.
 */
export const lookAt = (address: string, pick?: { path: string; commit: string }) =>
  said(() =>
    apiPost(
      "/api/settings/skills/look",
      { address, ...(pick ? { pick } : {}) },
      (body): body is LookAnswer => isRecord(body) && (typeof body.look === "string" || isListing(body.listing)),
    ),
  );

/** Add to the library: the reading's key and the copy's, nothing of the content. */
export const addImported = (look: string, copy: string) =>
  said(() => apiPost("/api/settings/skills/imported", { look, copy }, (body): body is { name: string } => isRecord(body) && typeof body.name === "string"));

/** Ask Codex to read a kept copy: again, or for a skill added before readings. */
export const askReading = (copy: string) =>
  said(() => apiPost(`/api/settings/skills/copies/${encodeURIComponent(copy)}/read`, {}, (body): body is { ok: true } => isRecord(body) && body.ok === true));

export const removeImported = (name: string) =>
  said(() => apiPost(`${importedPath(name)}/remove`, {}, (body): body is { ok: true } => isRecord(body) && body.ok === true));

/* ------------------------------------------------------------------ a newer version (step 4) */

export const newerPath = (name: string) => `${importedPath(name)}/newer`;

const isNewer = (body: unknown): body is NewerVersionData =>
  isRecord(body) &&
  typeof body.name === "string" &&
  isRecord(body.source) &&
  isRecord(body.from) &&
  typeof body.from.commit === "string" &&
  (body.to === null || (isRecord(body.to) && typeof body.to.commit === "string" && typeof body.to.at === "string")) &&
  ["unread", "read", "refused", "same", "none"].includes(String(body.state)) &&
  (body.comparison === null || (isRecord(body.comparison) && Array.isArray(body.comparison.files) && Array.isArray(body.comparison.programsAdded) && Array.isArray(body.comparison.programsChanged))) &&
  (body.copy === null || typeof body.copy === "string");

export const getNewer = (name: string, signal?: AbortSignal) => said(() => apiGet(newerPath(name), isNewer, signal));

/** The page was opened: the server reads the newer version from GitHub. Made by the page itself, so the screens hear of it through the change stamp. */
export const readNewer = (name: string) =>
  said(() => apiPost(`${newerPath(name)}/read`, {}, (body): body is { ok: true } => isRecord(body) && body.ok === true, {}, undefined, true));

/** Move to this version: the new copy's key, the one the page shows. */
export const moveNewer = (name: string, copy: string) =>
  said(() => apiPost(`${newerPath(name)}/move`, { copy }, (body): body is { ok: true } => isRecord(body) && body.ok === true));

/** Ask Codex again what changed between the two copies. */
export const askChange = (from: string, to: string) =>
  said(() =>
    apiPost(`/api/settings/skills/changes/${encodeURIComponent(from)}/${encodeURIComponent(to)}/read`, {}, (body): body is { ok: true } => isRecord(body) && body.ok === true),
  );
