import { randomBytes } from "node:crypto";
import {
  CHECK_EVERY_MS,
  CHECK_MS,
  COPY_HASH,
  NEWER_KEY,
  READING_WAIT_MS,
  changeKey,
  changeMarkerKey,
  changeViewOf,
  checkOf,
  dueChecks,
  freshCheck,
  newerOf,
  readChangeMarker,
  readKeptChange,
  readNewerDoc,
  readerName,
  type ChangeView,
  type ImportedSkillRecord,
  type KeptChange,
  type NewerCheck,
  type NewerDoc,
  type ReadingFailure,
  type ReadingMarker,
} from "@autopilot/core";
import { SkillReadRefused, SkillSourceReader, type NewestCommit } from "@autopilot/connectors/skill-source";
import { safeReason } from "./errors";
import { launchTask } from "./launch";
import type { Deps } from "./ports";
import { canonicalJson, readImportedOnly } from "./skill-imports";
import { moveStamp } from "./stamp";
import type { ConditionalObjects } from "./web/settings/lease";

/**
 * Newer versions of the skills from outside (docs/skills-from-outside.md, step 4).
 *
 * What the checks learn is kept in one document of its own (NEWER_KEY), apart from the record of
 * imported skills, which only a person's act writes. It is written over the version read, as
 * that record is; one that cannot be read is learned again from nothing (it holds nothing a
 * person decided but what they last read of a newer version, which opening its page reads again).
 *
 * The tick asks GitHub, once a day per source folder, for the newest commit on its branch that
 * touches the folder, with the last answer's ETag. It fetches no file and starts no reading.
 *
 * What Codex says changed between two copies is kept once per pair (changeKey), with a marker
 * while it is being written (changeMarkerKey), the reading's own shape.
 */

const WHERE = "skill newer";

/** How often one copy of the function looks at the imports at all: the tick runs every minute. */
export const NEWER_TICK_EVERY_MS = 10 * 60_000;
/** No check starts once the tick's share of its minute is used. */
export const NEWER_TICK_BUDGET_MS = 8_000;
/** A check that failed for no reason of the source's is asked again after this. */
const RETRY_MS = 60 * 60_000;

type Objects = ConditionalObjects & { getJson(key: string): Promise<unknown> };

export function newerObjects(deps: Deps): Objects | null {
  const objects = deps.ui?.objects ?? null;
  return objects && "putJsonIf" in objects && "getJsonTagged" in objects ? (objects as unknown as Objects) : null;
}

/** What the checks learned, with its version. Unreadable reads as nothing learned. */
export async function readKeptNewer(objects: Pick<ConditionalObjects, "getJsonTagged">): Promise<{ doc: NewerDoc; etag: string | null; unreadable: boolean }> {
  const there = await objects.getJsonTagged(NEWER_KEY);
  const empty: NewerDoc = { v: 1, pausedUntil: null, checks: [] };
  if (there === null || there.value === null || there.value === undefined) return { doc: empty, etag: there?.etag ?? null, unreadable: false };
  const doc = readNewerDoc(there.value);
  return doc === null ? { doc: empty, etag: there.etag, unreadable: true } : { doc, etag: there.etag, unreadable: false };
}

/**
 * Changes what the checks learned, over the version read: `change` is made again on a newer
 * version when another write came first. False when it kept losing, or when `change` says the
 * document moved on from what its result was worked out from (null): nothing is written then.
 */
export async function changeNewer(deps: Deps, objects: Objects, change: (doc: NewerDoc) => NewerDoc | null): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await deps.sleep(150 * attempt);
    const kept = await readKeptNewer(objects);
    const next = change(kept.doc);
    if (next === null) return false;
    // Never a document that would not read back.
    if (readNewerDoc(next) === null) {
      deps.recent.note(WHERE, "a change was not written: it would not read back");
      return false;
    }
    const written = await objects.putJsonIf(NEWER_KEY, next, kept.etag === null ? { ifNoneMatch: "*" } : { ifMatch: kept.etag });
    if (written !== null) return true;
  }
  return false;
}

/**
 * Whether an import's check in the document is still the one a result was worked out from: a
 * result is applied only then, so a slower reader or tick never writes over what another learned
 * meanwhile (a later commit, a person's read, a commit found to change nothing).
 */
export const sameCheck = (now: NewerCheck | undefined, from: NewerCheck | undefined): boolean => canonicalJson(now ?? null) === canonicalJson(from ?? null);

/** The doc with one check put in the place of its import's, and checks of imports no longer live dropped. */
export function withCheck(doc: NewerDoc, check: NewerCheck, live?: readonly Pick<ImportedSkillRecord, "name">[]): NewerDoc {
  const others = doc.checks.filter((one) => one.name !== check.name && (live === undefined || live.some((record) => record.name === one.name)));
  return { ...doc, checks: [...others, check] };
}

/* ------------------------------------------------------------------ the tick's part */

/**
 * The tick's part: a few imports a tick, each asked about once a day, each check bounded in
 * time, and nothing started after the tick's share of its minute. It never throws, and does
 * nothing more than one read of the bucket when nothing is due. Says what it did in counts, or "".
 */
export async function newerTick(deps: Deps, token: () => Promise<string | null>): Promise<string> {
  try {
    const memory = deps.webMemory;
    const now = deps.now();
    if (memory.skillNewerAt !== undefined && now - memory.skillNewerAt < NEWER_TICK_EVERY_MS) return "";
    memory.skillNewerAt = now;
    const objects = newerObjects(deps);
    if (!objects) return "";
    const imported = await readImportedOnly(objects);
    if (imported.unreadable) return "";
    const live = imported.doc.skills.filter((skill) => skill.removed === undefined);
    if (live.length === 0) return "";
    const kept = await readKeptNewer(objects);
    const due = dueChecks(live, kept.doc, now);
    if (due.length === 0) return "";
    const key = await token().catch(() => null);
    const began = deps.now();
    const results: { check: NewerCheck; from: NewerCheck | undefined }[] = [];
    let pausedUntil: string | null = null;
    let found = 0;
    for (const record of due) {
      if (deps.now() - began > NEWER_TICK_BUDGET_MS || pausedUntil !== null) break;
      const from = checkOf(kept.doc, record);
      const before = from ?? freshCheck(record);
      const asked = await askOnce(deps, record, before, key);
      if ("pause" in asked) {
        pausedUntil = new Date(deps.now() + asked.pause * 60_000).toISOString();
        break;
      }
      if (newerOf(record, asked.check) !== null && newerOf(record, before) === null) found++;
      results.push({ check: asked.check, from });
    }
    const written = await changeNewer(deps, objects, (doc) => {
      let next: NewerDoc = { ...doc, pausedUntil: pausedUntil ?? (doc.pausedUntil !== null && Date.parse(doc.pausedUntil) > deps.now() ? doc.pausedUntil : null) };
      for (const { check, from } of results) {
        // What a person read, or another learned, meanwhile stays: the tick writes what it learned
        // only over the check it asked from, and leaves one that changed since as it is.
        const theirs = next.checks.find((one) => one.name === check.name && one.source === check.source);
        if (!sameCheck(theirs, from)) continue;
        next = withCheck(next, check, live);
      }
      // Checks of imports no longer live go, as each write of a check drops them.
      return { ...next, checks: next.checks.filter((one) => live.some((record) => record.name === one.name)) };
    });
    if (!written) deps.recent.note(WHERE, "what the checks learned could not be written; they ask again next time");
    if (found > 0) await moveStamp(deps).catch(() => undefined);
    const said = [`asked about ${results.length} imported skill(s)`, ...(found > 0 ? [`${found} newer`] : []), ...(pausedUntil !== null ? ["GitHub's rate limit reached"] : [])];
    return results.length === 0 && pausedUntil === null ? "" : `skills: ${said.join(", ")}`;
  } catch (error) {
    deps.recent.note(WHERE, `the checks failed: ${safeReason(error)}`);
    return "";
  }
}

/** One import asked about: the check as it now stands, or a pause GitHub asked for. Never throws. */
async function askOnce(deps: Deps, record: ImportedSkillRecord, before: NewerCheck, token: string | null): Promise<{ check: NewerCheck } | { pause: number }> {
  const at = new Date(deps.now()).toISOString();
  const reader = new SkillSourceReader(token, deps.fetchGitHub, deps.now, CHECK_MS);
  try {
    let check = before;
    if (check.ref === null) {
      const kind = await reader.refKind(record.source);
      if (typeof kind === "object") return { pause: kind.rate };
      if (kind === "gone") return { check: { ...check, askedAt: at, gone: at } };
      check = { ...check, ref: kind };
      if (kind === "fixed") return { check: { ...check, askedAt: at, gone: null } };
    }
    const answer: NewestCommit = await reader.newestCommit(record.source, check.etag);
    switch (answer.kind) {
      case "rate":
        return { pause: answer.minutes };
      case "same":
        return { check: { ...check, askedAt: at, gone: null } };
      case "commit":
        return { check: { ...check, askedAt: at, etag: answer.etag, newest: { commit: answer.commit, at: answer.at }, gone: null } };
      case "none":
      case "gone":
        // Not an error: the copy is unchanged, and the page says when the source could not be read.
        return { check: { ...check, askedAt: at, etag: null, gone: at } };
    }
  } catch (error) {
    deps.recent.note(WHERE, `a check could not be made: ${error instanceof SkillReadRefused ? "GitHub did not answer as expected" : safeReason(error)}`);
    // Asked again in an hour rather than a day: the source did nothing wrong.
    return { check: { ...before, askedAt: new Date(deps.now() - CHECK_EVERY_MS + RETRY_MS).toISOString() } };
  }
}

/* ------------------------------------------------------------------ what Codex says changed */

async function readChange(objects: Objects, from: string, to: string): Promise<{ marker: ReadingMarker | null; etag: string | null; there: boolean }> {
  const got = await objects.getJsonTagged(changeMarkerKey(from, to));
  if (got === null || got.value === null || got.value === undefined) return { marker: null, etag: got?.etag ?? null, there: false };
  return { marker: readChangeMarker(got.value), etag: got.etag, there: true };
}

/** What Codex said changed from one copy to the other, as kept, or null. */
export async function keptChange(deps: Deps, from: string, to: string): Promise<KeptChange | null> {
  const objects = newerObjects(deps);
  if (!objects || !COPY_HASH.test(from) || !COPY_HASH.test(to)) return null;
  return readKeptChange(await objects.getJson(changeKey(from, to)), from, to);
}

/** What the page is told of it. */
export async function changeView(deps: Deps, from: string, to: string): Promise<ChangeView> {
  const objects = newerObjects(deps);
  if (!objects) return { state: "none" };
  const kept = await keptChange(deps, from, to);
  const marker = kept === null ? (await readChange(objects, from, to)).marker : null;
  return changeViewOf(kept, marker, deps.now(), READING_WAIT_MS, readerName);
}

/** The marker of this pair's task, when it is still this task's. */
export async function changeMarkerOf(deps: Deps, from: string, to: string): Promise<ReadingMarker | null> {
  const objects = newerObjects(deps);
  if (!objects) return null;
  return (await readChange(objects, from, to)).marker;
}

/**
 * Starts Codex on what changed between two copies, unless it is kept or being written: the marker
 * first, over nothing or the one read, so two cannot start two. The task is the skill reading's
 * own kind, given both copies' keys: no new kind of task, no new permission.
 */
export async function startChange(deps: Deps, from: string, to: string, by: string): Promise<"started" | "kept" | "reading" | "lost" | ReadingFailure> {
  const objects = newerObjects(deps);
  if (!objects || !COPY_HASH.test(from) || !COPY_HASH.test(to) || from === to) return "start";
  if ((await keptChange(deps, from, to)) !== null) return "kept";
  const { marker, etag, there } = await readChange(objects, from, to);
  const now = deps.now();
  if (marker !== null && !marker.failed && now - Date.parse(marker.at) <= READING_WAIT_MS) return "reading";
  if (!deps.publicBaseUrl) return "start";
  const runId = randomBytes(6).toString("hex");
  const next: ReadingMarker = { v: 1, runId, at: new Date(now).toISOString(), by };
  const written = await objects.putJsonIf(changeMarkerKey(from, to), next, there && etag !== null ? { ifMatch: etag } : { ifNoneMatch: "*" });
  if (written === null) return "lost";
  let failed: ReadingFailure | null = null;
  try {
    const started = await launchTask({ deps, claims: { v: 1, kind: "skill-reading", runId, copy: to, from }, baseUrl: deps.publicBaseUrl });
    if (started.outcome === "busy") failed = "busy";
  } catch (error) {
    deps.recent.note(WHERE, `the task for what changed could not be started: ${safeReason(error)}`);
    failed = "start";
  }
  if (failed !== null) {
    await changeFailed(deps, from, to, runId, failed);
    return failed;
  }
  await moveStamp(deps).catch(() => undefined);
  return "started";
}

/** Marks this task's marker failed, when it is still this task's. */
export async function changeFailed(deps: Deps, from: string, to: string, runId: string, why: ReadingFailure): Promise<void> {
  const objects = newerObjects(deps);
  if (!objects) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { marker, etag } = await readChange(objects, from, to);
    if (marker === null || marker.runId !== runId || marker.failed || etag === null) return;
    const written = await objects.putJsonIf(changeMarkerKey(from, to), { ...marker, failed: { why, at: new Date(deps.now()).toISOString() } }, { ifMatch: etag });
    if (written !== null) {
      await moveStamp(deps).catch(() => undefined);
      return;
    }
  }
}

/** Keeps what changed once: one already there stays. */
export async function keepChange(deps: Deps, change: KeptChange): Promise<"kept" | "there"> {
  const objects = newerObjects(deps);
  if (!objects) throw new Error("no bucket");
  const written = await objects.putJsonIf(changeKey(change.from, change.to), change, { ifNoneMatch: "*" });
  await moveStamp(deps).catch(() => undefined);
  return written === null ? "there" : "kept";
}
