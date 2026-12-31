import {
  COPY_HASH,
  IMPORT_SAID,
  IMPORTED_KEY,
  NEWER_SAID,
  NO_SKILL_MD,
  READING_FAILED_WORDS,
  READING_SAID,
  READING_WAIT_MS,
  checkOf,
  compareCopies,
  freshCheck,
  headerOfCopy,
  isRecord,
  licenceOf,
  liveImport,
  fitImported,
  makeSkillCopy,
  newerOf,
  readImportedDoc,
  readSkillCopy,
  withQuiet,
  type ImportedDoc,
  type ImportedSkillRecord,
  type NewerCheck,
  type NewerFetched,
  type NewerVersionData,
} from "@autopilot/core";
import { SkillRateRefused, SkillReadRefused, SkillSourceReader, type ReadSkillFolder } from "@autopilot/connectors/skill-source";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { copyHashOf, keepCopy, readKeptCopy, readKeptImported } from "../../skill-imports";
import { changeNewer, changeView, newerObjects, readKeptNewer, sameCheck, startChange, withCheck } from "../../skill-newer";
import { keptReading, readMarker, readingView, startReading } from "../../skill-readings";
import { skillsObjects } from "../../skill-settings";
import { moveStamp } from "../../stamp";
import { AGAIN, DraftBusy, untilWritten } from "../tickets/record";
import type { WebCall } from "../route";
import { lookToken, readsBack } from "./skill-import";
import { upstreamAws } from "./tools";

/**
 * A newer version of an imported skill (docs/skills-from-outside.md, step 4; docs/design/README.md,
 * "A newer version").
 *
 *   GET  /api/settings/skills/imported/:name/newer               NewerVersionData, from what is kept
 *   POST /api/settings/skills/imported/:name/newer/read          reads the newer version from GitHub, keeps its copy, starts Codex
 *   POST /api/settings/skills/imported/:name/newer/move          { copy }: moves the record to it
 *   POST /api/settings/skills/changes/:from/:to/read             Ask Codex again for what changed
 *
 * The GET never reads GitHub and never writes. The page reads the newer version when a person
 * opens it (the POST): at the commit the source has then, read and checked exactly as Look reads
 * a folder. Move is a person's act and needs the new copy's reading kept, as Add does. Nothing
 * of a skill goes into a note: counts and short commit ids only.
 */

const refuse = (sentence: string, status = 400): HttpResponse => json(status, { error: sentence });

/** The refusals that say a rule of a skill's folder: kept and shown. Any other (GitHub, time, rate) is said once and not kept. */
const PASSING: readonly string[] = [
  IMPORT_SAID.github,
  IMPORT_SAID.slow,
  IMPORT_SAID.tooBig,
  IMPORT_SAID.pickGone,
  IMPORT_SAID.noRepo,
  IMPORT_SAID.publicOnly,
  "GitHub sent the read to another address, which Autopilot does not follow.",
];
const isPassing = (error: SkillReadRefused) => error instanceof SkillRateRefused || PASSING.includes(error.said) || error.said.endsWith("did not come back as GitHub listed it. Try again.");

/** A source that cannot be read now: said, and the copy unchanged. */
const goneWords = (at: string) => `Its source could not be read on ${new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}. Autopilot's copy is unchanged.`;

/** The live record and what the checks learned of it. */
async function current(deps: Deps, name: string): Promise<{ record: ImportedSkillRecord; check: NewerCheck | undefined } | HttpResponse> {
  const objects = skillsObjects(deps);
  if (!objects) return refuse(IMPORT_SAID.noBucket, 409);
  const kept = await readKeptImported(objects);
  if (kept.unreadable) return refuse(IMPORT_SAID.unreadable, 409);
  const record = liveImport(kept.doc, name);
  if (!record) return refuse(IMPORT_SAID.notImported, 404);
  const newer = newerObjects(deps);
  const learned = newer ? await readKeptNewer(newer) : null;
  return { record, check: learned === null ? undefined : checkOf(learned.doc, record) };
}

/** What the checks learned, read for the page: the mark and the source's state. */
export async function newerFor(deps: Deps): Promise<(record: ImportedSkillRecord) => NewerCheck | undefined> {
  const objects = newerObjects(deps);
  if (!objects) return () => undefined;
  try {
    const { doc } = await readKeptNewer(objects);
    return (record) => checkOf(doc, record);
  } catch (error) {
    deps.recent.note("skill newer", `what the checks learned could not be read: ${safeReason(error)}`);
    return () => undefined;
  }
}

/** GET /api/settings/skills/imported/:name/newer */
export async function getNewer({ params, deps }: WebCall): Promise<HttpResponse> {
  try {
    const found = await current(deps, params.name ?? "");
    if ("statusCode" in found) return found;
    const { record, check } = found;
    const newer = newerOf(record, check);
    const fetched = check?.fetched ?? null;
    const base: NewerVersionData = {
      name: record.name,
      source: { ...record.source },
      from: { commit: record.commit, at: record.committedAt, copy: record.copy },
      to: newer,
      state: "none",
      refused: null,
      comparison: null,
      reading: null,
      change: null,
      copy: null,
    };
    // The newest commit known has not been read yet: the page reads it when it opens.
    if (newer !== null && (fetched === null || fetched.commit !== newer.commit)) return json(200, { ...base, state: "unread" });
    if (fetched === null || fetched.commit === record.commit) {
      const quiet = check?.newest !== null && check?.newest !== undefined && check.quiet.includes(check.newest.commit) && check.newest.commit !== record.commit;
      return json(200, { ...base, state: quiet ? "same" : "none", to: quiet ? check!.newest : null });
    }
    const to = { commit: fetched.commit, at: fetched.committedAt };
    const files = fetched.copy === null ? null : await readKeptCopy(deps, fetched.copy);
    const old = await readKeptCopy(deps, record.copy);
    if (fetched.copy !== null && files === null) return json(200, { ...base, to, state: "unread" });
    const comparison = files !== null && old !== null ? compareCopies(old, files) : null;
    if (fetched.refused !== null) return json(200, { ...base, to, state: "refused", refused: fetched.refused, comparison });
    const data: NewerVersionData = {
      ...base,
      to,
      state: "read",
      comparison,
      reading: await readingView(deps, fetched.copy!, files),
      change: await changeView(deps, record.copy, fetched.copy!),
      copy: fetched.copy,
    };
    return json(200, data);
  } catch (error) {
    deps.recent.note("GET /api/settings/skills/imported/:name/newer", `the newer version could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/**
 * POST /api/settings/skills/imported/:name/newer/read: a person opened the newer version's page.
 * The source's newest commit is asked again; the folder is read at it as Look reads one; the copy
 * is kept as any copy is; Codex reads it, and says what changed. A newest commit whose copy is
 * the kept one is marked as changing nothing, and is not marked again.
 */
export async function readNewer({ params, deps, who }: WebCall): Promise<HttpResponse> {
  const where = "POST /api/settings/skills/imported/:name/newer/read";
  const objects = newerObjects(deps);
  if (!objects) return refuse(IMPORT_SAID.noBucket, 409);
  try {
    const found = await current(deps, params.name ?? "");
    if ("statusCode" in found) return found;
    const { record } = found;
    // What this read works from: its result is written only over this very check (sameCheck).
    const from = found.check;
    let check = from ?? freshCheck(record);
    if (newerOf(record, check) === null) return refuse(NEWER_SAID.none, 409);
    const reader = new SkillSourceReader(await lookToken(deps), deps.fetchGitHub, deps.now);
    const at = new Date(deps.now()).toISOString();
    const newest = await reader.newestCommit(record.source, check.etag);
    if (newest.kind === "rate") return refuse(IMPORT_SAID.rateLimit(newest.minutes), 409);
    if (newest.kind === "gone" || newest.kind === "none") {
      check = { ...check, gone: at, etag: null };
      if (!(await changeNewer(deps, objects, (doc) => (sameCheck(checkOf(doc, record), from) ? withCheck(doc, check) : null)))) return refuse(IMPORT_SAID.busy, 409);
      await moveStamp(deps);
      return refuse(goneWords(at), 409);
    }
    if (newest.kind === "commit") check = { ...check, newest: { commit: newest.commit, at: newest.at }, etag: newest.etag, gone: null };
    const commit = check.newest!.commit;
    let read: ReadSkillFolder | null = null;
    let refused: string | null = null;
    try {
      read = await reader.readAt(record.source, commit);
    } catch (error) {
      if (!(error instanceof SkillReadRefused) || isPassing(error)) throw error;
      refused = error.said === NO_SKILL_MD ? "The newer version has no SKILL.md, so it is not a skill any more." : error.said;
    }
    if (read?.withoutToken) deps.recent.note(where, "GitHub refused a read with the App's token and took it without one");

    let fetched: NewerFetched = {
      commit,
      committedAt: check.newest!.at,
      copy: null,
      refused,
      description: null,
      asksToUse: null,
      licence: null,
      counts: null,
      by: who.login,
      at,
    };
    let quiet = false;
    if (read !== null) {
      fetched = { ...fetched, committedAt: new Date(Date.parse(read.committedAt)).toISOString() };
      const copy = makeSkillCopy(read.files);
      const checked = readSkillCopy(copy);
      if ("why" in checked) fetched = { ...fetched, refused: checked.why };
      else {
        const hash = copyHashOf(checked.files);
        if (hash === record.copy) quiet = true;
        else if (!(await keepCopy(objects, hash, copy))) fetched = { ...fetched, refused: IMPORT_SAID.tooLargeToKeep };
        else {
          const folder = record.source.path === "" ? record.source.repo : record.source.path.split("/").pop()!;
          const header = headerOfCopy(checked.files, folder);
          const counts = {
            files: checked.files.length,
            bytes: checked.files.reduce((sum, file) => sum + file.data.length, 0),
            programs: checked.files.filter((file) => file.program).length,
          };
          fetched = { ...fetched, copy: hash, counts };
          if ("why" in header) fetched = { ...fetched, refused: header.why };
          else if (header.name !== record.name) fetched = { ...fetched, refused: NEWER_SAID.otherName(header.name, record.name) };
          else fetched = { ...fetched, description: header.description, asksToUse: header.asksToUse, licence: licenceOf(checked.files, header.text, read.repoLicence) };
        }
      }
    }
    const next: NewerCheck = quiet ? { ...withQuiet(check, commit), fetched: null } : { ...check, fetched };
    // Another read, or the tick, learned more meanwhile (a later commit, a read, a quiet one): this
    // one's result is not written over it, and the page is asked to read again.
    const written = await changeNewer(deps, objects, (doc) => (sameCheck(checkOf(doc, record), from) ? withCheck(doc, next) : null));
    if (!written) return refuse(IMPORT_SAID.busy, 409);
    deps.recent.note(where, `${who.login} read a newer version at ${commit.slice(0, 7)}${quiet ? ": it changes nothing" : fetched.refused !== null ? ": it cannot be moved to" : ""}`);
    if (!quiet && fetched.refused === null && fetched.copy !== null) {
      // Codex reads the new copy as it reads any, and says what changed. One that cannot start says so on the page.
      for (const start of [() => startReading(deps, fetched.copy!, who.login), () => startChange(deps, record.copy, fetched.copy!, who.login)]) {
        try {
          await start();
        } catch (error) {
          deps.recent.note(where, `Codex could not be started: ${safeReason(error)}`);
        }
      }
    }
    await moveStamp(deps);
    return json(200, { ok: true, ...(quiet ? { same: true } : {}) });
  } catch (error) {
    if (error instanceof SkillReadRefused) return refuse(error.said, 409);
    deps.recent.note(where, `the newer version could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** A change refused because the record it would write could not be read back. */
function wouldNotRead(deps: Deps, what: string): HttpResponse {
  deps.recent.note(what, "refused: the record it would write could not be read back");
  return refuse(IMPORT_SAID.wouldNotRead, 409);
}

/**
 * POST /api/settings/skills/imported/:name/newer/move: the record names the new commit and copy,
 * and who moved it and when. It stays on wherever it was. Needs the new copy's reading kept;
 * what the reading says never stops it. Written over the version read. A run started before keeps
 * the copy its input pinned; one started after is given the new one.
 */
export async function moveNewer({ params, body, deps, who }: WebCall): Promise<HttpResponse> {
  const where = "POST /api/settings/skills/imported/:name/newer/move";
  const name = params.name ?? "";
  const copy = isRecord(body) && typeof body.copy === "string" ? body.copy : "";
  if (!COPY_HASH.test(copy)) return refuse(NEWER_SAID.changed);
  const objects = skillsObjects(deps);
  const newer = newerObjects(deps);
  if (!objects || !newer) return refuse(IMPORT_SAID.noBucket, 409);
  const at = new Date(deps.now()).toISOString();
  try {
    if ((await keptReading(deps, copy)) === null) {
      const { marker } = await readMarker(newer as never, copy);
      const reading = marker !== null && !marker.failed && deps.now() - Date.parse(marker.at) <= READING_WAIT_MS;
      return refuse(reading ? NEWER_SAID.reading : NEWER_SAID.readingNeeded, 409);
    }
    const files = await readKeptCopy(deps, copy);
    if (files === null) return refuse(READING_SAID.noCopy, 404);
    let from = "";
    const answer = await untilWritten(deps, async () => {
      const kept = await readKeptImported(objects);
      if (kept.unreadable) return refuse(IMPORT_SAID.unreadable, 409);
      const record = liveImport(kept.doc, name);
      if (!record) return refuse(IMPORT_SAID.notImported, 404);
      const check = checkOf((await readKeptNewer(newer)).doc, record);
      const fetched = check?.fetched ?? null;
      if (fetched === null || fetched.copy !== copy || fetched.commit === record.commit) return refuse(NEWER_SAID.changed, 409);
      // Still the newest known: a check that learned of a later commit since the page was read
      // never lets an older one be moved to.
      if (newerOf(record, check)?.commit !== fetched.commit) return refuse(NEWER_SAID.changed, 409);
      if (fetched.refused !== null) return refuse(fetched.refused, 409);
      // The copy's own name, read again: what it moves to is what was read.
      const folder = record.source.path === "" ? record.source.repo : record.source.path.split("/").pop()!;
      const header = headerOfCopy(files, folder);
      if ("why" in header) return refuse(header.why, 409);
      if (header.name !== record.name) return refuse(NEWER_SAID.otherName(header.name, record.name), 409);
      const moved: ImportedSkillRecord = {
        ...record,
        commit: fetched.commit,
        committedAt: fetched.committedAt,
        copy,
        description: header.description,
        asksToUse: header.asksToUse,
        licence: fetched.licence ?? record.licence,
        counts: {
          files: files.length,
          bytes: files.reduce((sum, file) => sum + file.data.length, 0),
          programs: files.filter((file) => file.program).length,
        },
        moved: { by: who.login, at, from: record.commit },
      };
      const next: ImportedDoc = { v: 1, skills: fitImported(kept.doc.skills.map((skill) => (skill === record ? moved : skill))) };
      if (!readsBack(next)) return wouldNotRead(deps, where);
      const written = await objects.putJsonIf(IMPORTED_KEY, next, kept.etag === null ? { ifNoneMatch: "*" } : { ifMatch: kept.etag });
      from = record.commit;
      return written === null ? AGAIN : json(200, { ok: true });
    });
    if (answer.statusCode === 200) {
      deps.recent.note(where, `${who.login} moved an imported skill from ${from.slice(0, 7)} to a newer version`);
      // What was read of it is done with; the mark goes with the record's new commit.
      await changeNewer(deps, newer, (doc) => ({ ...doc, checks: doc.checks.map((one) => (one.name === name && one.fetched?.copy === copy ? { ...one, fetched: null } : one)) })).catch(() => false);
      await moveStamp(deps);
    }
    return answer;
  } catch (error) {
    if (error instanceof DraftBusy) return refuse(IMPORT_SAID.busy, 409);
    deps.recent.note(where, `the skill could not be moved: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** POST /api/settings/skills/changes/:from/:to/read: Ask Codex again what changed, after it could not be written. */
export async function askChange({ params, deps, who }: WebCall): Promise<HttpResponse> {
  const from = params.from ?? "";
  const to = params.to ?? "";
  if (!COPY_HASH.test(from) || !COPY_HASH.test(to) || from === to) return refuse(READING_SAID.noCopy, 404);
  try {
    // Only the pair a live import's page shows: its own copy, and the copy read as its newer version.
    const objects = skillsObjects(deps);
    const newer = newerObjects(deps);
    if (!objects || !newer) return refuse(READING_SAID.noCopy, 404);
    const kept = await readKeptImported(objects);
    const learned = (await readKeptNewer(newer)).doc;
    const shown = (kept.doc?.skills ?? []).some((record) => record.removed === undefined && record.copy === from && checkOf(learned, record)?.fetched?.copy === to);
    if (!shown) return refuse(READING_SAID.noCopy, 404);
    if ((await readKeptCopy(deps, from)) === null || (await readKeptCopy(deps, to)) === null) return refuse(READING_SAID.noCopy, 404);
    const outcome = await startChange(deps, from, to, who.login);
    if (outcome === "busy" || outcome === "start") return refuse(READING_FAILED_WORDS[outcome], 409);
    if (outcome === "started") deps.recent.note("POST /api/settings/skills/changes/:from/:to/read", `${who.login} asked Codex what changed`);
    return json(200, { ok: true });
  } catch (error) {
    deps.recent.note("POST /api/settings/skills/changes/:from/:to/read", `Codex could not be started: ${safeReason(error)}`);
    return upstreamAws();
  }
}
