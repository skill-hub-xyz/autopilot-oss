import { createHash } from "node:crypto";
import {
  LIBRARY_SKILLS,
  IMPORT_SAID,
  repositories,
  boundImport,
  boundSettings,
  importIdOf,
  liveImport,
  repoByKey,
  SKILLS_SAID,
  SKILLS_SETTINGS_KEY,
  SKILLS_STALE,
  checkRepoSkillSettings,
  isRecord,
  repoFullName,
  repoSkillSettingsIn,
  repoSkillsKey,
  type ImportedRow,
  newerOf,
  type KeptRepoSkills,
  type RepoSkillSettings,
  type RepoSkillsRow,
  type SkillsSettingsData,
  type SkillsSettingsDoc,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import { UNREADABLE_NOTE, readKeptSkills, skillsObjects } from "../../skill-settings";
import type { Deps } from "../../ports";
import { keptReading } from "../../skill-readings";
import { readImportedOnly, type KeptImported } from "../../skill-imports";
import { repoOwnSkills } from "../tickets/skills";
import { onFor } from "./skill-import";
import { newerFor } from "./skill-newer";
import { moveStamp } from "../../stamp";
import type { WebCall } from "../route";
import { upstreamAws } from "./tools";

/**
 * Settings → Skills (docs/design/README.md, "Settings → Skills").
 *
 *   GET /api/settings/skills   SkillsSettingsData
 *   PUT /api/settings/skills   SaveSkillsSettingsRequest, answers SkillsSettingsData
 *
 * A save is one repository's settings, whole, checked with checkRepoSkillSettings: a refusal is
 * 400 with its sentence, word for word. Each repository's row carries a revision, which the page
 * sends back with a save: a save over a row saved since the page read it is refused (409,
 * SKILLS_STALE) and writes nothing, so two people changing one repository never lose a change
 * without knowing. It is written into the one document only over the version it read; when a
 * save of another repository came between, it is made again on the newer one, so saves of two
 * repositories at once both land. One that keeps losing is told to read again (409). A document
 * that cannot be read is written over by the next save: until then every repository has the
 * defaults, and the self-check says why (skill-settings.ts).
 */

/** What a save says when other saves kept coming between its read and its write. */
export const SKILLS_BUSY = "Another save of these settings came first. Read them again and save once more.";

/** How many times a save is made again on a newer version before it gives up. */
const TRIES = 4;

const WHAT = "PUT /api/settings/skills";

/** The repositories Autopilot works on, by full name, in the registry's order. */
const workedOn = () => repositories().map((target) => ({ repo: repoFullName(target), key: target.key }));

/** A value as JSON with its keys in order: the same row gives the same text however it was read. */
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : typeof value === "object" && value !== null
      ? `{${Object.keys(value)
          .sort()
          .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
          .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
          .join(",")}}`
      : JSON.stringify(value);

/** A row's revision: which save it is, opaque. A row never saved has one too. */
const revisionOf = (kept: KeptRepoSkills | undefined): string =>
  createHash("sha256").update(canonical(kept ?? null)).digest("base64url").slice(0, 16);

/** The library's imported part: each live record, with where it is on. */
function importedRows(imported: KeptImported, doc: SkillsSettingsDoc): ImportedRow[] {
  return imported.doc.skills
    .filter((skill) => skill.removed === undefined)
    .map((skill) => ({
      name: skill.name,
      id: importIdOf(skill),
      description: skill.description,
      source: { ...skill.source },
      commit: skill.commit,
      committedAt: skill.committedAt,
      addedBy: skill.addedBy,
      addedAt: skill.addedAt,
      on: onFor(skill.name, doc, imported.doc),
      programs: skill.counts.programs,
      ...(skill.moved ? { moved: { by: skill.moved.by, at: skill.moved.at } } : {}),
    }));
}

function dataOf(doc: SkillsSettingsDoc, canSave: boolean, unreadable = false, imported: KeptImported | null = null, whyNot: string = SKILLS_SAID.noBucket): SkillsSettingsData {
  const repos: RepoSkillsRow[] = workedOn().map(({ repo, key }) => {
    const kept = doc.repos[repoSkillsKey(repo)];
    // Only the switches on for the very record they were turned on for: a later add of the same
    // name shows off, and a save leaves it off. With the library unreadable, as kept.
    const settings = imported === null || imported.unreadable ? repoSkillSettingsIn(doc, repo) : boundSettings(repoSkillSettingsIn(doc, repo), imported.doc);
    return { repo, key, settings, savedBy: kept?.by ?? null, savedAt: kept?.at ?? null, revision: revisionOf(kept) };
  });
  return {
    library: LIBRARY_SKILLS.map((skill) => ({ ...skill, suits: [...skill.suits], roles: [...skill.roles] })),
    repos,
    canSave,
    whyNot: canSave ? null : whyNot,
    ...(unreadable ? { unreadable: true as const } : {}),
    ...(imported === null ? {} : imported.unreadable ? { imported: [], importedUnreadable: true as const } : { imported: importedRows(imported, doc) }),
  };
}

const refuse = (sentence: string, status = 400): HttpResponse => json(status, { error: sentence });

/**
 * Each imported row with how many ways outside Codex's kept reading names (the library's amber
 * mark), and a newer version the source has, as the checks learned it.
 */
async function withReaches(deps: Deps, data: SkillsSettingsData): Promise<SkillsSettingsData> {
  if (!data.imported || data.imported.length === 0) return data;
  const kept = await readImportedOnly(deps.ui.objects as never);
  const records = new Map(kept.doc.skills.filter((skill) => skill.removed === undefined).map((skill) => [skill.name, skill]));
  const checks = await newerFor(deps);
  const imported = await Promise.all(
    data.imported.map(async (row) => {
      const record = records.get(row.name);
      const reading = record === undefined ? null : await keptReading(deps, record.copy).catch(() => null);
      const newer = record === undefined ? null : newerOf(record, checks(record));
      return { ...row, ...(reading === null ? {} : { reaches: reading.reaches.length }), ...(newer === null ? {} : { newer }) };
    }),
  );
  return { ...data, imported };
}

/** GET /api/settings/skills */
export async function getSkillsSettings({ deps, who }: WebCall): Promise<HttpResponse> {
  const objects = skillsObjects(deps);
  if (!objects) return json(200, dataOf({ v: 1, repos: {} }, false));
  // A member reads it all and changes nothing: every change is an admin's on the server too.
  const admin = who.role === "admin";
  try {
    const kept = await readKeptSkills(objects);
    if (kept.unreadable) deps.recent.note("GET /api/settings/skills", UNREADABLE_NOTE);
    return json(200, await withReaches(deps, dataOf(kept.doc, admin, kept.unreadable, await readImportedOnly(objects), SKILLS_SAID.adminsOnly)));
  } catch (error) {
    deps.recent.note("GET /api/settings/skills", `the settings could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** The settings as kept: each import on with the id of its record, and nothing of the old rule. */
function savedOf(settings: RepoSkillSettings, ids: Record<string, string>): RepoSkillSettings {
  const { importedIds: _sent, importedUpTo: _upTo, ...rest } = settings;
  return { ...rest, ...(Object.keys(ids).length > 0 ? { importedIds: ids } : {}) };
}

/** PUT /api/settings/skills: one repository's settings, whole. It answers the tab, read again. */
export async function saveSkillsSettings({ body, who, deps }: WebCall): Promise<HttpResponse> {
  if (!isRecord(body) || typeof body.repo !== "string") return refuse(SKILLS_SAID.unreadable);
  const target = workedOn().find(({ repo }) => repoSkillsKey(repo) === repoSkillsKey(body.repo as string));
  if (!target) return refuse(SKILLS_SAID.noRepo);
  const checked = checkRepoSkillSettings(body.settings);
  if (!checked.ok) return refuse(checked.why);
  const objects = skillsObjects(deps);
  // Kept in one copy's memory, a setting would hold for some runs and not for others.
  if (!objects) return refuse(SKILLS_SAID.noBucket, 409);
  const at = new Date(deps.now()).toISOString();
  try {
    const imported = await readImportedOnly(objects);
    const switched = checked.value.imported ?? [];
    // Each switch on names the very record it is on for (importedIds), set here, never as sent.
    const ids: Record<string, string> = {};
    if (switched.length > 0) {
      if (imported.unreadable) return refuse(IMPORT_SAID.unreadable, 409);
      const bound = boundSettings(repoSkillSettingsIn((await readKeptSkills(objects)).doc, target.repo), imported.doc);
      for (const name of switched) {
        const record = liveImport(imported.doc, name);
        if (!record) return refuse(IMPORT_SAID.notLive);
        // The record the page showed: a switch the page turned on for an add since removed is not
        // carried over to a later add of the same name. A page that sends no id keeps only what was on.
        const shown = checked.value.importedIds?.[name];
        const was = boundImport(bound, imported.doc, name);
        if (shown === undefined ? was !== record : shown !== importIdOf(record)) return refuse(IMPORT_SAID.notLive);
        ids[name] = importIdOf(record);
      }
      // Newly on: not a name one of the repository's own skills has (the list the Send sheet reads).
      const before = bound.imported ?? [];
      const fresh = switched.filter((name) => !before.includes(name));
      const named = fresh.length > 0 ? repoByKey(target.key ?? "") : undefined;
      if (named) {
        let own: string[];
        try {
          own = (await repoOwnSkills(deps, named)).skills.map((skill) => skill.name);
        } catch (error) {
          deps.recent.note(WHAT, `the skills of ${target.repo} could not be read from GitHub: ${safeReason(error)}`);
          return refuse(IMPORT_SAID.ownUnknown, 502);
        }
        const clash = fresh.find((name) => own.includes(name));
        if (clash !== undefined) return refuse(IMPORT_SAID.ownName(clash));
      }
    }
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      const kept = await readKeptSkills(objects);
      if (kept.unreadable) deps.recent.note(WHAT, `${SKILLS_SETTINGS_KEY} could not be read and is written over`);
      // Saved since the page read it, by another person or another tab: theirs stands.
      if (body.revision !== revisionOf(kept.doc.repos[repoSkillsKey(target.repo)])) {
        deps.recent.note(WHAT, `${who.login}'s save of ${target.repo} was refused: it was saved since they read it`);
        return refuse(SKILLS_STALE, 409);
      }
      const next: SkillsSettingsDoc = {
        v: 1,
        repos: { ...kept.doc.repos, [repoSkillsKey(target.repo)]: { ...savedOf(checked.value, ids), by: who.login, at } },
      };
      const written = await objects.putJsonIf(SKILLS_SETTINGS_KEY, next, kept.etag === null ? { ifNoneMatch: "*" } : { ifMatch: kept.etag });
      if (written !== null) {
        deps.recent.note(WHAT, `${who.login} saved the skills of ${target.repo}`);
        // Another open page, and the Send sheet's first pick, go by it: the stamp tells them.
        await moveStamp(deps);
        return json(200, await withReaches(deps, dataOf(next, true, false, imported)));
      }
      // Somebody else wrote first. A short wait that grows, so the two do not meet again at once.
      if (attempt < TRIES) await deps.sleep(40 * attempt + Math.floor(Math.random() * 60));
    }
    deps.recent.note(WHAT, `${who.login}'s save of ${target.repo} kept losing to other saves`);
    return refuse(SKILLS_BUSY, 409);
  } catch (error) {
    deps.recent.note(WHAT, `the settings could not be saved: ${safeReason(error)}`);
    return upstreamAws();
  }
}
