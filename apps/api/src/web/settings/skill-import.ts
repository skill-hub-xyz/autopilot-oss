import { randomBytes } from "node:crypto";
import {
  READING_FAILED_WORDS,
  READING_SAID,
  READING_WAIT_MS,
  boundImport,
  repoSkillSettingsIn,
  readImportedDoc,
  withRoom,
  fitImported,
  jsonBytes,
  IMPORTED_BYTES,
  COPY_HASH,
  IMPORTED_KEY,
  IMPORT_SAID,
  LISTING_SAID,
  MAX_IMPORTED,
  repositories,
  headerOfCopy,
  isRecord,
  licenceOf,
  liveImport,
  lookKey,
  makeSkillCopy,
  parseSkillAddress,
  readSkillCopy,
  repoFullName,
  textOf,
  type ImportedDoc,
  type ListedSkill,
  type SkillListing,
  type ImportedSkillRecord,
  type ReadCopyFile,
  type SkillLook,
  type SkillReadingData,
  type SkillsSettingsDoc,
} from "@autopilot/core";
import { SkillReadRefused, SkillSourceReader, type ReadSkillFolder, type ReadSkillListing, type SkillPick } from "@autopilot/connectors/skill-source";
import { keptOwnSkills } from "../tickets/skills";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { keptRepoToken } from "../../repo-tokens";
import { readKeptSkills, skillsObjects } from "../../skill-settings";
import { keptReading, readMarker, readingView, startReading } from "../../skill-readings";
import { copyHashOf, keepCopy, lookHashOf, readKeptCopy, readKeptImported, readKeptLook } from "../../skill-imports";
import { moveStamp } from "../../stamp";
import { AGAIN, DraftBusy, untilWritten } from "../tickets/record";
import type { WebCall } from "../route";
import { upstreamAws } from "./tools";
import { newerFor } from "./skill-newer";
import { newerOf, watchOf } from "@autopilot/core";

/**
 * Add a skill from outside, step 1 (docs/skills-from-outside.md; docs/design/README.md,
 * "Settings → Skills").
 *
 *   POST /api/settings/skills/look                    LookRequest, answers LookAnswer (a look, or a listing)
 *   GET  /api/settings/skills/looks/:look             SkillReadingData, from the kept copy
 *   POST /api/settings/skills/imported                AddImportRequest (two hashes), answers { name }
 *   GET  /api/settings/skills/imported/:name          SkillReadingData, with where it is on
 *   POST /api/settings/skills/imported/:name/remove   answers { ok }
 *
 * Look reads the folder from GitHub (skill-source.ts), keeps the copy and what was read, each at
 * a key made from what it holds, and answers the look's key: Read it shows that copy, so what is
 * added is what was read. Add sends the two keys and nothing of the content: the function reads
 * its own copy again, and never a list of files from the browser. The record is written only over
 * the version read (untilWritten), so two adds or removes at once both land. Names, descriptions
 * and files are the outside world's: never in a note.
 */

const refuse = (sentence: string, status = 400): HttpResponse => json(status, { error: sentence });

/** The App's token for Look's reads: one repository it is installed on, metadata alone. Null: read without one. */
export async function lookToken(deps: Deps): Promise<string | null> {
  for (const target of repositories()) {
    try {
      return await keptRepoToken(deps, target.owner, target.name, "meta");
    } catch {
      // Not installed there, or GitHub would not make one: the next, else none.
    }
  }
  return null;
}

/** A listing's pick from the browser: a folder and a commit, each checked by the reader before it is used. */
function pickOf(body: unknown): SkillPick | null | undefined {
  if (!isRecord(body) || body.pick === undefined) return undefined;
  const pick = body.pick;
  if (!isRecord(pick) || typeof pick.path !== "string" || typeof pick.commit !== "string" || pick.path.length > 800) return null;
  return { path: pick.path, commit: pick.commit };
}

/**
 * POST /api/settings/skills/look. A skill's folder is read whole and kept (keepLook). A folder
 * with no SKILL.md at its top answers the skill folders under it, at the pinned commit: nothing
 * of a listing is kept. Read it from a listing sends the folder and that commit as `pick`. A
 * skills.sh address reads the repository it names; with a skill named, exactly one listed skill
 * of that name goes straight to its reading.
 */
export async function lookAtSkill({ body, deps, who }: WebCall): Promise<HttpResponse> {
  const typed = isRecord(body) && typeof body.address === "string" ? body.address : "";
  const address = parseSkillAddress(typed);
  if (typeof address === "string") return refuse(address);
  const pick = pickOf(body);
  if (pick === null) return refuse(IMPORT_SAID.pickGone);
  const objects = skillsObjects(deps);
  if (!objects) return refuse(IMPORT_SAID.noBucket, 409);
  const reader = new SkillSourceReader(await lookToken(deps), deps.fetchGitHub, deps.now);
  let found;
  let listing: SkillListing | null = null;
  try {
    found = await reader.look(address, pick);
    if (found.kind === "listing") {
      listing = await listingOf(deps, objects, found, address.shelf !== undefined);
      const wanted = address.shelf?.skill ?? null;
      if (wanted !== null) {
        const named = listing.skills.filter((skill) => (skill.name ?? skill.path.split("/").pop()) === wanted);
        const one = named.length === 1 && named[0]!.why === null && !named[0]!.noName ? named[0]! : null;
        if (one === null) listing.lookedFor = { name: wanted, count: named.length };
        else found = await reader.look(address, { path: one.path, commit: listing.commit });
      }
    }
  } catch (error) {
    if (error instanceof SkillReadRefused) return refuse(error.said);
    deps.recent.note("POST /api/settings/skills/look", `GitHub could not be read: ${safeReason(error)}`);
    return refuse(IMPORT_SAID.github, 502);
  }
  if (found.withoutToken) deps.recent.note("POST /api/settings/skills/look", "GitHub refused a read with the App's token and took it without one");
  if (found.kind === "listing") {
    deps.recent.note("POST /api/settings/skills/look", `${who.login} listed ${found.found} skills in ${found.source.owner}/${found.source.repo} at ${found.commit.slice(0, 7)}`);
    return json(200, { listing });
  }
  const kept = await keepLook(deps, objects, found, who.login);
  if ("statusCode" in kept) return kept;
  return json(200, { look: kept.look, ...(address.shelf !== undefined ? { shelf: true } : {}) });
}

/**
 * The page's rows for a listing: each skill's name and line from its own top block (the reading
 * Read it uses), whether a live import has its source and folder, and, in amber, a name a
 * repository Autopilot works on already has or another listed skill has.
 */
async function listingOf(deps: Deps, objects: NonNullable<ReturnType<typeof skillsObjects>>, read: ReadSkillListing, shelf: boolean): Promise<SkillListing> {
  const library = await readKeptImported(objects);
  const live = library.unreadable ? [] : library.doc.skills.filter((skill) => skill.removed === undefined);
  const skills: ListedSkill[] = read.folders.map((folder) => {
    const name = folder.path.split("/").pop()!;
    let header: { name: string; description: string } | null = null;
    let noName = false;
    if (folder.why === null && folder.top !== null) {
      const top = headerOfCopy([{ path: "SKILL.md", program: false, data: folder.top, text: textOf(folder.top) }], name);
      if ("why" in top) noName = true;
      else header = { name: top.name, description: top.description };
    }
    const same = live.find((skill) => sameFolder(skill, { source: { ...read.source, path: folder.path, ref: null } }));
    return {
      path: folder.path,
      name: header?.name ?? null,
      description: header?.description ?? null,
      files: folder.files,
      programs: folder.programs,
      why: folder.why,
      noName,
      inLibrary: same ? { name: same.name, commit: same.commit } : null,
      warnings: [],
    };
  });
  const names = skills.map((skill) => skill.name).filter((name): name is string => name !== null);
  if (names.length > 0) {
    // The repositories' own skills as this copy of the function already keeps them (the Send
    // sheet's and the form's reads): nothing more is read from GitHub, so a listing costs no more
    // than its Look. One not kept is not said: the switch checks again when it is turned on.
    const own = repositories().map((target) => ({ repo: repoFullName(target), names: keptOwnSkills(deps, target)?.skills.map((skill) => skill.name) ?? [] }));
    for (const skill of skills) {
      if (skill.name === null) continue;
      if (names.filter((name) => name === skill.name).length > 1) skill.warnings.push(LISTING_SAID.sameName(skill.name));
      const having = own.filter((repo) => repo.names.includes(skill.name!)).map((repo) => repo.repo);
      if (having.length > 0) skill.warnings.push(LISTING_SAID.repoHas(having, skill.name));
    }
  }
  return {
    owner: read.source.owner,
    repo: read.source.repo,
    path: read.source.path,
    ref: read.source.ref,
    commit: read.commit,
    committedAt: new Date(Date.parse(read.committedAt)).toISOString(),
    found: read.found,
    skills,
    withoutSignIn: read.withoutToken,
    plugin: read.plugin,
    shelf,
    lookedFor: null,
  };
}

/** A skill's folder, read: its copy and what was read kept by what they hold, and Codex's reading started. */
async function keepLook(
  deps: Deps,
  objects: NonNullable<ReturnType<typeof skillsObjects>>,
  read: ReadSkillFolder,
  login: string,
): Promise<{ look: string } | HttpResponse> {
  const copy = makeSkillCopy(read.files);
  const checked = readSkillCopy(copy);
  if ("why" in checked) return refuse(checked.why);
  const folder = read.source.path === "" ? read.source.repo : read.source.path.split("/").pop()!;
  const header = headerOfCopy(checked.files, folder);
  if ("why" in header) return refuse(header.why);
  const hash = copyHashOf(checked.files);
  const look: SkillLook = {
    v: 1,
    name: header.name,
    description: header.description,
    source: read.source,
    commit: read.commit,
    committedAt: new Date(Date.parse(read.committedAt)).toISOString(),
    licence: licenceOf(checked.files, header.text, read.repoLicence),
    asksToUse: header.asksToUse,
    counts: {
      files: checked.files.length,
      bytes: checked.files.reduce((sum, file) => sum + file.data.length, 0),
      programs: checked.files.filter((file) => file.program).length,
    },
    copy: hash,
  };
  const lookHash = lookHashOf(look);
  try {
    // Kept by what they hold: one already there holds the same, so a write that finds one is done.
    // Never one its readers could not read back.
    if (!(await keepCopy(objects, hash, copy))) return refuse(IMPORT_SAID.tooLargeToKeep);
    await objects.putJsonIf(lookKey(lookHash), look, { ifNoneMatch: "*" });
  } catch (error) {
    deps.recent.note("POST /api/settings/skills/look", `the copy could not be kept: ${safeReason(error)}`);
    return upstreamAws();
  }
  deps.recent.note("POST /api/settings/skills/look", `${login} read a skill from ${read.source.owner}/${read.source.repo} at ${read.commit.slice(0, 7)}`);
  // Codex reads it once, before it can be added. A reading that cannot start says so on the page.
  try {
    await startReading(deps, hash, login);
  } catch (error) {
    deps.recent.note("POST /api/settings/skills/look", `Codex's reading could not be started: ${safeReason(error)}`);
  }
  return { look: lookHash };
}

const shownFiles = (files: readonly ReadCopyFile[]) =>
  files.map((file) => ({ path: file.path, program: file.program, bytes: file.data.length, text: file.text }));

const sameFolder = (a: Pick<SkillLook, "source">, b: Pick<SkillLook, "source">) =>
  a.source.owner.toLowerCase() === b.source.owner.toLowerCase() &&
  a.source.repo.toLowerCase() === b.source.repo.toLowerCase() &&
  a.source.path === b.source.path;

/** Why a look cannot be added to the library as it is, or null. The rules of a name, and the library's bounds. */
export function whyNotAdded(look: SkillLook, doc: ImportedDoc): string | null {
  if (look.name.startsWith("ap-")) return IMPORT_SAID.apName;
  const live = doc.skills.filter((skill) => skill.removed === undefined);
  const same = live.find((skill) => sameFolder(skill, look));
  if (same) return IMPORT_SAID.sameAt(same.commit);
  if (live.some((skill) => skill.name === look.name)) return IMPORT_SAID.taken(look.name);
  if (live.length >= MAX_IMPORTED) return IMPORT_SAID.full;
  return null;
}

/** Whether the record would read back as written: by its rules, and inside what the bucket reads of it. */
export const readsBack = (doc: ImportedDoc): boolean => readImportedDoc(doc) !== null && jsonBytes(doc) <= IMPORTED_BYTES;

/** A change refused because the record it would write could not be read back. Said with a note, never the record. */
function wouldNotRead(deps: Deps, what: string): HttpResponse {
  deps.recent.note(what, "refused: the record it would write could not be read back");
  return refuse(IMPORT_SAID.wouldNotRead, 409);
}

/**
 * POST /api/settings/skills/copies/:copy/read: Ask Codex to read a kept copy, again after a
 * reading that could not be made, or for a skill added before readings. One that is kept or
 * being made is not asked again.
 */
export async function askReading({ params, deps, who }: WebCall): Promise<HttpResponse> {
  const copy = params.copy ?? "";
  if (!COPY_HASH.test(copy)) return refuse(READING_SAID.noCopy, 404);
  const objects = skillsObjects(deps);
  if (!objects) return refuse(IMPORT_SAID.noBucket, 409);
  try {
    if ((await readKeptCopy(deps, copy)) === null) return refuse(READING_SAID.noCopy, 404);
    const outcome = await startReading(deps, copy, who.login);
    if (outcome === "busy" || outcome === "start") return refuse(READING_FAILED_WORDS[outcome], 409);
    if (outcome === "started") deps.recent.note("POST /api/settings/skills/copies/:copy/read", `${who.login} asked Codex to read a skill`);
    return json(200, { ok: true });
  } catch (error) {
    deps.recent.note("POST /api/settings/skills/copies/:copy/read", `Codex's reading could not be started: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** GET /api/settings/skills/looks/:look */
export async function getLook({ params, deps }: WebCall): Promise<HttpResponse> {
  const hash = params.look ?? "";
  if (!COPY_HASH.test(hash)) return refuse(IMPORT_SAID.gone, 404);
  const objects = skillsObjects(deps);
  if (!objects) return refuse(IMPORT_SAID.noBucket, 409);
  try {
    const look = await readKeptLook(deps, hash);
    if (look === null) return refuse(IMPORT_SAID.gone, 404);
    const files = await readKeptCopy(deps, look.copy);
    if (files === null) return refuse(IMPORT_SAID.copyGone, 404);
    const kept = await readKeptImported(objects);
    const same = kept.unreadable ? undefined : kept.doc.skills.find((skill) => skill.removed === undefined && sameFolder(skill, look));
    const { v: _v, ...rest } = look;
    const data: SkillReadingData = {
      ...rest,
      look: hash,
      files: shownFiles(files),
      inLibrary: same ? { name: same.name, commit: same.commit } : null,
      cannotAdd: kept.unreadable ? IMPORT_SAID.unreadable : whyNotAdded(look, kept.doc),
      reading: await readingView(deps, look.copy, files),
    };
    return json(200, data);
  } catch (error) {
    deps.recent.note("GET /api/settings/skills/looks/:look", `the reading could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** POST /api/settings/skills/imported: the look's key and the copy's, nothing else. */
export async function addImported({ body, deps, who }: WebCall): Promise<HttpResponse> {
  const lookHash = isRecord(body) && typeof body.look === "string" ? body.look : "";
  const copyHash = isRecord(body) && typeof body.copy === "string" ? body.copy : "";
  if (!COPY_HASH.test(lookHash) || !COPY_HASH.test(copyHash)) return refuse(IMPORT_SAID.gone);
  const objects = skillsObjects(deps);
  if (!objects) return refuse(IMPORT_SAID.noBucket, 409);
  try {
    const look = await readKeptLook(deps, lookHash);
    if (look === null || look.copy !== copyHash) return refuse(IMPORT_SAID.gone, 404);
    // Its own copy, read again: what is added is what was read, and the name is the copy's.
    const files = await readKeptCopy(deps, copyHash);
    if (files === null) return refuse(IMPORT_SAID.copyGone, 404);
    const folder = look.source.path === "" ? look.source.repo : look.source.path.split("/").pop()!;
    const header = headerOfCopy(files, folder);
    if ("why" in header || header.name !== look.name) return refuse(IMPORT_SAID.copyGone, 409);
    // Codex reads a skill before it can be added. What the reading says never stops Add; its
    // absence does.
    if ((await keptReading(deps, copyHash)) === null) {
      const { marker } = await readMarker(objects as never, copyHash);
      const reading = marker !== null && !marker.failed && deps.now() - Date.parse(marker.at) <= READING_WAIT_MS;
      return refuse(reading ? READING_SAID.reading : READING_SAID.needed, 409);
    }
    const at = new Date(deps.now()).toISOString();
    const answer = await untilWritten(deps, async () => {
      const kept = await readKeptImported(objects);
      if (kept.unreadable) return refuse(IMPORT_SAID.unreadable, 409);
      const why = whyNotAdded(look, kept.doc);
      if (why !== null) return refuse(why, 409);
      const { v: _v, ...rest } = look;
      // Its own id: a repository's switch names this add, so an add of the same name later is off there.
      const record: ImportedSkillRecord = { ...rest, id: randomBytes(8).toString("hex"), addedBy: who.login, addedAt: at };
      const next: ImportedDoc = { v: 1, skills: fitImported([...withRoom(kept.doc.skills), record]) };
      // Never a record that could not be read back: the library would lock itself.
      if (!readsBack(next)) return wouldNotRead(deps, "POST /api/settings/skills/imported");
      const written = await objects.putJsonIf(IMPORTED_KEY, next, kept.etag === null ? { ifNoneMatch: "*" } : { ifMatch: kept.etag });
      return written === null ? AGAIN : json(200, { name: look.name });
    });
    if (answer.statusCode === 200) {
      deps.recent.note("POST /api/settings/skills/imported", `${who.login} added a skill from ${look.source.owner}/${look.source.repo} at ${look.commit.slice(0, 7)}`);
      await moveStamp(deps);
    }
    return answer;
  } catch (error) {
    if (error instanceof DraftBusy) return refuse(IMPORT_SAID.busy, 409);
    deps.recent.note("POST /api/settings/skills/imported", `the skill could not be added: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** The repositories a skill is on for, by the settings as kept: owner/name. Only where it is this very record that was switched on (boundImport). */
export function onFor(name: string, settings: SkillsSettingsDoc, doc: ImportedDoc | null): string[] {
  return repositories()
    .map(repoFullName)
    .filter((repo) => boundImport(repoSkillSettingsIn(settings, repo), doc, name) !== undefined);
}

/** GET /api/settings/skills/imported/:name */
export async function getImported({ params, deps }: WebCall): Promise<HttpResponse> {
  const name = params.name ?? "";
  const objects = skillsObjects(deps);
  if (!objects) return refuse(IMPORT_SAID.noBucket, 409);
  try {
    const kept = await readKeptImported(objects);
    if (kept.unreadable) return refuse(IMPORT_SAID.unreadable, 409);
    const record = liveImport(kept.doc, name);
    if (!record) return refuse(IMPORT_SAID.notImported, 404);
    const files = await readKeptCopy(deps, record.copy);
    if (files === null) return refuse(IMPORT_SAID.copyGone, 404);
    const settings = await readKeptSkills(objects);
    const check = (await newerFor(deps))(record);
    const { addedBy, addedAt, removed: _removed, moved, id: _id, ...rest } = record;
    const data: SkillReadingData = {
      ...rest,
      look: null,
      files: shownFiles(files),
      kept: { addedBy, addedAt, on: onFor(record.name, settings.doc, kept.doc), ...(moved ? { moved } : {}) },
      newer: newerOf(record, check),
      watch: watchOf(record, check),
      reading: await readingView(deps, record.copy, files),
    };
    return json(200, data);
  } catch (error) {
    deps.recent.note("GET /api/settings/skills/imported/:name", `the skill could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** POST /api/settings/skills/imported/:name/remove: a mark. It is off everywhere from now; runs started keep it. */
export async function removeImported({ params, deps, who }: WebCall): Promise<HttpResponse> {
  const name = params.name ?? "";
  const objects = skillsObjects(deps);
  if (!objects) return refuse(IMPORT_SAID.noBucket, 409);
  const at = new Date(deps.now()).toISOString();
  try {
    const answer = await untilWritten(deps, async () => {
      const kept = await readKeptImported(objects);
      if (kept.unreadable) return refuse(IMPORT_SAID.unreadable, 409);
      if (!liveImport(kept.doc, name)) return refuse(IMPORT_SAID.notImported, 404);
      const next: ImportedDoc = {
        v: 1,
        skills: fitImported(kept.doc.skills.map((skill) => (skill.name === name && skill.removed === undefined ? { ...skill, removed: { by: who.login, at } } : skill))),
      };
      if (!readsBack(next)) return wouldNotRead(deps, "POST /api/settings/skills/imported/:name/remove");
      const written = await objects.putJsonIf(IMPORTED_KEY, next, kept.etag === null ? { ifNoneMatch: "*" } : { ifMatch: kept.etag });
      return written === null ? AGAIN : json(200, { ok: true });
    });
    if (answer.statusCode === 200) {
      deps.recent.note("POST /api/settings/skills/imported/:name/remove", `${who.login} removed an imported skill`);
      await moveStamp(deps);
    }
    return answer;
  } catch (error) {
    if (error instanceof DraftBusy) return refuse(IMPORT_SAID.busy, 409);
    deps.recent.note("POST /api/settings/skills/imported/:name/remove", `the skill could not be removed: ${safeReason(error)}`);
    return upstreamAws();
  }
}
