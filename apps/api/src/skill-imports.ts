import { createHash } from "node:crypto";
import {
  COPY_HASH,
  IMPORTED_KEY,
  copyCanonical,
  copyKey,
  liveImport,
  lookKey,
  readImportedDoc,
  readSkillCopy,
  readSkillLook,
  runImportOf,
  type ImportedDoc,
  type ReadCopyFile,
  type RepoSkillSettings,
  type RunImport,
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
  const objects = deps.ui?.objects ?? null;
  if (!objects) return null;
  try {
    const value = await objects.getJson(IMPORTED_KEY);
    if (value === null || value === undefined) return null;
    const doc = readImportedDoc(value);
    if (doc === null) deps.recent.note(where, `${IMPORTED_KEY} cannot be read, so no imported skill is given`);
    return doc;
  } catch (error) {
    deps.recent.note(where, `the imported skills could not be read, so none is given: ${safeReason(error)}`);
    return null;
  }
}

/** The imported skills a run of the repository is given: those switched on that are live, pinned. */
export function runImportsOf(settings: Pick<RepoSkillSettings, "imported">, doc: ImportedDoc | null): RunImport[] {
  const out: RunImport[] = [];
  for (const name of settings.imported ?? []) {
    const record = liveImport(doc, name);
    if (record) out.push(runImportOf(record));
  }
  return out;
}

/** A kept copy, checked against its key and read by the rules. Null when there is none, or it does not match. */
export async function readKeptCopy(deps: Deps, hash: string): Promise<ReadCopyFile[] | null> {
  const objects = deps.ui?.objects ?? null;
  if (!objects || !COPY_HASH.test(hash)) return null;
  const value = await objects.getJson(copyKey(hash));
  if (value === null || value === undefined) return null;
  const read = readSkillCopy(value);
  if ("why" in read) return null;
  return copyHashOf(read.files) === hash ? read.files : null;
}

/** The copy as kept, raw, when it reads and matches its key: what a run is handed. */
export async function keptCopyValue(deps: Deps, hash: string): Promise<unknown | null> {
  const objects = deps.ui?.objects ?? null;
  if (!objects || !COPY_HASH.test(hash)) return null;
  const value = await objects.getJson(copyKey(hash));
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
