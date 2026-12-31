import { createHash } from "node:crypto";
import {
  COPY_HASH,
  COPY_JSON_BYTES,
  IMPORTED_KEY,
  jsonBytes,
  boundImports,
  isLibraryName,
  copyCanonical,
  copyKey,
  lookKey,
  readImportedDoc,
  readSkillCopy,
  readSkillLook,
  runImportOf,
  type ImportedDoc,
  type ImportMissing,
  type ReadCopyFile,
  type RepoSkillSettings,
  type RunImport,
  type RunSkills,
  type SkillCopy,
  type SkillLook,
} from "@autopilot/core";
import { safeReason } from "./errors";
import type { Deps } from "./ports";
import type { ConditionalObjects } from "./web/settings/lease";

/**
 * The library's imported skills, as the control function keeps them (docs/skills-from-outside.md):
 * the record (IMPORTED_KEY), the copies (copyKey, by a hash of what they hold) and what each Look
 * read (lookKey, by a hash of itself). Under config/ nothing expires, and the function cannot
 * delete: a copy never added just stays; a removed skill is a mark on its record.
 *
 * Whoever reads a copy or a look checks it against its key, so a key always gives what was
 * written at it.
 */

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A value as JSON with its keys in order: the same value gives the same text however it was read. */
export const canonicalJson = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonicalJson).join(",")}]`
    : typeof value === "object" && value !== null
      ? `{${Object.keys(value)
          .sort()
          .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
          .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
          .join(",")}}`
      : JSON.stringify(value);

/** A copy's hash: SHA-256 over its fixed form (copyCanonical). */
export const copyHashOf = (files: readonly { path: string; program: boolean; data: Uint8Array }[]): string => sha256(copyCanonical(files));
/** A look's hash: SHA-256 over its JSON with its keys in order. */
export const lookHashOf = (look: SkillLook): string => sha256(canonicalJson(look));

/** The record as kept, with its version, for a write over it. */
export interface KeptImported {
  doc: ImportedDoc;
  etag: string | null;
  /** Something is kept and it cannot be read: nothing is written over it. */
  unreadable: boolean;
}

export async function readKeptImported(objects: ConditionalObjects): Promise<KeptImported> {
  const there = await objects.getJsonTagged(IMPORTED_KEY);
  if (there === null || there.value === null || there.value === undefined) return { doc: { v: 1, skills: [] }, etag: there?.etag ?? null, unreadable: false };
  const doc = readImportedDoc(there.value);
  return doc === null ? { doc: { v: 1, skills: [] }, etag: there.etag, unreadable: true } : { doc, etag: there.etag, unreadable: false };
}

/** The record as it is now, for reading only (no version): Settings → Skills lists it and checks a switch by it. Throws when the bucket fails. */
export async function readImportedOnly(objects: Pick<ConditionalObjects, "getJsonTagged">): Promise<KeptImported> {
  const value = (await objects.getJsonTagged(IMPORTED_KEY))?.value;
  if (value === null || value === undefined) return { doc: { v: 1, skills: [] }, etag: null, unreadable: false };
  const doc = readImportedDoc(value);
  return doc === null ? { doc: { v: 1, skills: [] }, etag: null, unreadable: true } : { doc, etag: null, unreadable: false };
}

/** The record now, or null when there is none to read, it cannot be read, or the bucket fails: then no import is offered or given. Never throws. */
export async function importedNow(deps: Deps, where: string): Promise<ImportedDoc | null> {
  const now = await importedState(deps, where);
  return now === "unread" || now.skills.length === 0 ? null : now;
}

/**
 * The record now, told apart from one that could not be read: none kept (or no bucket) is an
 * empty library; a record that cannot be read, or a bucket that fails, is "unread". Never throws.
 */
export async function importedState(deps: Deps, where: string): Promise<ImportedDoc | "unread"> {
  const objects = deps.ui?.objects ?? null;
  if (!objects) return { v: 1, skills: [] };
  try {
    const value = await objects.getJson(IMPORTED_KEY);
    if (value === null || value === undefined) return { v: 1, skills: [] };
    const doc = readImportedDoc(value);
    if (doc === null) deps.recent.note(where, `${IMPORTED_KEY} cannot be read, so no imported skill is given`);
    return doc ?? "unread";
  } catch (error) {
    deps.recent.note(where, `the imported skills could not be read, so none is given: ${safeReason(error)}`);
    return "unread";
  }
}

/**
 * Whether a skill's name is an imported skill's: one the run's settings name as imported, or one
 * the library has a record of, live or removed. A name of Autopilot's own never is. Said so, the
 * ticket's note never names it (messages.ts, startedComment).
 */
export async function namesAnImport(deps: Deps, name: string, skills: Pick<RunSkills, "imported" | "runImports"> | undefined, where: string): Promise<boolean> {
  if (isLibraryName(name)) return false;
  if ((skills?.imported ?? []).includes(name) || (skills?.runImports ?? []).some((one) => one.name === name)) return true;
  const doc = await importedState(deps, where);
  return doc !== "unread" && doc.skills.some((one) => one.name === name);
}

/**
 * The imported skills switched on that a run cannot be given, said on its page: every one when the
 * library could not be read; else its default import when that is gone (removed, or added again
 * after it was switched on). Others removed are not said: a removed skill is meant to be gone.
 */
export function importsMissingOf(
  settings: Pick<RepoSkillSettings, "imported" | "defaultImport">,
  doc: ImportedDoc | "unread",
  given: readonly RunImport[],
): ImportMissing[] {
  const on = settings.imported ?? [];
  if (doc === "unread") return on.map((name) => ({ name, why: "unread" as const }));
  const gone = settings.defaultImport;
  return gone !== undefined && on.includes(gone) && !given.some((one) => one.name === gone) ? [{ name: gone, why: "removed" }] : [];
}

/**
 * The imported skills a run of the repository is given: those switched on that are live, pinned,
 * each the very record it was switched on for (boundImport): never a later add of the same name.
 */
export function runImportsOf(settings: Pick<RepoSkillSettings, "imported" | "importedIds" | "importedUpTo">, doc: ImportedDoc | null): RunImport[] {
  return boundImports(settings, doc).map(runImportOf);
}

/**
 * A copy's JSON, read up to COPY_JSON_BYTES: a copy may be larger than the bucket's usual read
 * (its files in base64), and is never written larger (keepCopy).
 */
async function copyJson(deps: Deps, hash: string): Promise<unknown> {
  const objects = (deps.ui?.objects ?? null) as (Deps["ui"]["objects"] & Partial<ConditionalObjects>) | null;
  if (!objects) return null;
  if (typeof objects.getJsonTagged !== "function") return await objects.getJson(copyKey(hash));
  return (await objects.getJsonTagged(copyKey(hash), { maxBytes: COPY_JSON_BYTES }))?.value ?? null;
}

/**
 * Keeps a copy at its key, once: one already there holds the same. False, and nothing written,
 * when it would be larger than its readers read (which a folder inside the limits never is).
 */
export async function keepCopy(objects: ConditionalObjects, hash: string, copy: SkillCopy): Promise<boolean> {
  if (jsonBytes(copy) > COPY_JSON_BYTES) return false;
  await objects.putJsonIf(copyKey(hash), copy, { ifNoneMatch: "*" }, { maxBytes: COPY_JSON_BYTES });
  return true;
}

/** A kept copy, checked against its key and read by the rules. Null when there is none, or it does not match. */
export async function readKeptCopy(deps: Deps, hash: string): Promise<ReadCopyFile[] | null> {
  const objects = deps.ui?.objects ?? null;
  if (!objects || !COPY_HASH.test(hash)) return null;
  const value = await copyJson(deps, hash);
  if (value === null || value === undefined) return null;
  const read = readSkillCopy(value);
  if ("why" in read) return null;
  return copyHashOf(read.files) === hash ? read.files : null;
}

/** The copy as kept, raw, when it reads and matches its key: what a run is handed. */
export async function keptCopyValue(deps: Deps, hash: string): Promise<unknown | null> {
  const objects = deps.ui?.objects ?? null;
  if (!objects || !COPY_HASH.test(hash)) return null;
  const value = await copyJson(deps, hash);
  if (value === null || value === undefined) return null;
  const read = readSkillCopy(value);
  if ("why" in read || copyHashOf(read.files) !== hash) return null;
  return value;
}

/** A kept look, checked against its key. */
export async function readKeptLook(deps: Deps, hash: string): Promise<SkillLook | null> {
  const objects = deps.ui?.objects ?? null;
  if (!objects || !COPY_HASH.test(hash)) return null;
  const look = readSkillLook(await objects.getJson(lookKey(hash)));
  return look !== null && lookHashOf(look) === hash ? look : null;
}
