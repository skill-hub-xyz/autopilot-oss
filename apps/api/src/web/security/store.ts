import { SECURITY_SAID, hmacSha256 } from "@autopilot/core";
import {
  READ_FINDINGS_BYTES,
  READ_SUMMARY_BYTES,
  SECURITY_KEYS,
  emptyFindings,
  readDataManifest,
  readFindingsDoc,
  readKeptSettings,
  readSaltDoc,
  readSummaryDoc,
  repoIdOfFinding,
  type DataManifest,
  type FindingsDoc,
  type KeptFinding,
  type KeptSettings,
  type SaltDoc,
  type SummaryDoc,
} from "@autopilot/core/security";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import type { SecurityObjects } from "./port";

/**
 * Security's documents in the bucket, read and changed in one way. Where each is kept, and what it
 * holds, is in packages/core/src/security/kept.ts.
 *
 * A document that more than one caller may change is written only on the condition that it is
 * still the version that was read, and the change is made again on the new version when it is
 * not (changeDoc). So two scans that end in the same second, or a person and a scan, both
 * leave their mark.
 */

/** There is no bucket to keep anything in. Answered in the contract's words (refuse). */
export class NoBucket extends Error {
  constructor() {
    super(SECURITY_SAID.noBucket);
    this.name = "NoBucket";
  }
}

/** A change that kept losing to others. Answered in the contract's words (refuse). */
export class SecurityBusy extends Error {
  constructor() {
    super(SECURITY_SAID.busy);
    this.name = "SecurityBusy";
  }
}

/** The status each of the contract's sentences is answered with. */
const STATUS: ReadonlyMap<string, number> = new Map([
  [SECURITY_SAID.noFinding, 404],
  [SECURITY_SAID.noRepo, 404],
  [SECURITY_SAID.scanning, 409],
  [SECURITY_SAID.hasTicket, 409],
  [SECURITY_SAID.notOpen, 409],
  [SECURITY_SAID.notSetAside, 409],
  [SECURITY_SAID.noBucket, 409],
  [SECURITY_SAID.busy, 409],
  [SECURITY_SAID.slotsFull, 409],
  [SECURITY_SAID.nothingToScan, 409],
  [SECURITY_SAID.lostStopping, 409],
  [SECURITY_SAID.noAddress, 409],
]);

/**
 * A refusal, in the words the web app knows (SECURITY_SAID), each with its status. Any other
 * sentence is what a person sent wrong, and is said to them as it is.
 */
export const refuse = (sentence: string): HttpResponse => json(STATUS.get(sentence) ?? 400, { error: sentence });

/**
 * Does a handler's work, and answers what the store refuses in the contract's words. Anything
 * else that fails is the door's to answer (web.ts).
 */
export async function answering(work: () => Promise<HttpResponse>): Promise<HttpResponse> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof NoBucket || error instanceof SecurityBusy) return refuse(error.message);
    throw error;
  }
}

/** The bucket, as Security uses it. Throws NoBucket when there is none. */
export function bucketOf(deps: Deps): SecurityObjects {
  const objects = deps.ui.security.objects;
  if (!objects) throw new NoBucket();
  return objects;
}

/** How often a change is made again before it gives up. */
const TRIES = 6;

/**
 * Changes a document on the condition that nobody changed it meanwhile.
 *
 * `read` makes the document of what is at the key, and of null when nothing is there. `change`
 * is given the document as it is and gives it as it should be, or null to leave it as it is. It
 * may be called more than once, each time on a newer version, so it must only work out the new
 * document: nothing it does may be something that cannot be done twice.
 *
 * Throws SecurityBusy when the document kept changing under it.
 */
/**
 * What Security keeps that no page shows: the schedule's and the fix loop's own notes, the
 * tickets the rule has still to make, and copies kept for speed. Writing them moves no stamp.
 */
const UNSHOWN: ReadonlySet<string> = new Set([
  SECURITY_KEYS.schedule,
  SECURITY_KEYS.fixLoop,
  SECURITY_KEYS.ticketRule,
  SECURITY_KEYS.repositories,
  SECURITY_KEYS.salt,
]);

/** How many times this copy has written something Security's pages show: compare before and after a call or a tick. */
export const securityWrites = (deps: { webMemory?: { securityWrites?: number } }): number => deps.webMemory?.securityWrites ?? 0;

/**
 * Notes a write that changes what a page shows, so that the call or the tick that made it moves
 * the change stamp (stamp.ts) once it is over. Counting only: the write waits for nothing.
 */
export function wroteShown(deps: { webMemory?: { securityWrites?: number } }, key: string): void {
  if (UNSHOWN.has(key) || key.startsWith("config/security/inventory/") || key.startsWith("config/security/data")) return;
  if (deps.webMemory) deps.webMemory.securityWrites = securityWrites(deps) + 1;
}

/**
 * Changes one document by a conditional write over the version read, trying again when another
 * wrote first. `change` gives the document as it should be, or null for no change. `holds`, when
 * given, is asked on every try after the read and before the write: false writes nothing.
 */
export async function changeDoc<T>(
  deps: Deps,
  key: string,
  read: (value: unknown) => T,
  change: (doc: T) => T | null,
  options: { maxBytes?: number; holds?: () => Promise<boolean> } = {},
): Promise<{ doc: T; changed: boolean }> {
  const objects = bucketOf(deps);
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const there = await objects.getJsonTagged(key, { maxBytes: options.maxBytes });
    const doc = read(there === null ? null : there.value);
    if (options.holds && !(await options.holds())) return { doc, changed: false };
    const next = change(doc);
    if (next === null) return { doc, changed: false };
    const written = await objects.putJsonIf(key, next, there === null ? { ifNoneMatch: "*" } : { ifMatch: there.etag });
    if (written !== null) {
      wroteShown(deps, key);
      return { doc: next, changed: true };
    }
    // Somebody else wrote first. A short wait that grows, so the two do not meet again at once.
    await deps.sleep(40 * attempt + Math.floor(Math.random() * 60));
  }
  throw new SecurityBusy();
}

/** A document as it is now. `read` is given null when nothing is there. */
export async function readDoc<T>(deps: Deps, key: string, read: (value: unknown) => T, maxBytes?: number): Promise<T> {
  const there = await bucketOf(deps).getJsonTagged(key, { maxBytes });
  return read(there === null ? null : there.value);
}

export const readSettings = (deps: Deps): Promise<KeptSettings> => readDoc(deps, SECURITY_KEYS.settings, readKeptSettings);

export const readSummary = (deps: Deps): Promise<SummaryDoc> =>
  readDoc(deps, SECURITY_KEYS.summary, readSummaryDoc, READ_SUMMARY_BYTES);

/**
 * How a repository's findings are read: nothing kept is no findings, and a document that is
 * there and cannot be read fails, so that it is never taken for empty and written over.
 */
export const findingsReader =
  (repoId: number, repo: string, at: string) =>
  (value: unknown): FindingsDoc => {
    if (value === null) return emptyFindings(repoId, repo, at);
    const doc = readFindingsDoc(value, repoId);
    if (doc === null) throw new Error(`The findings kept for repository ${repoId} cannot be read`);
    return doc;
  };

/** One repository's findings, as kept. `repo` is what an empty document is named. */
export const readFindings = (deps: Deps, repoId: number, repo = ""): Promise<FindingsDoc> =>
  readDoc(
    deps,
    SECURITY_KEYS.findings(repoId),
    findingsReader(repoId, repo, new Date(deps.now()).toISOString()),
    READ_FINDINGS_BYTES,
  );

/** One finding by its id, with its repository's document. Null when there is no such finding. */
export async function findFinding(deps: Deps, id: string): Promise<{ doc: FindingsDoc; finding: KeptFinding } | null> {
  const repoId = repoIdOfFinding(id);
  if (repoId === null) return null;
  const doc = await readFindings(deps, repoId);
  const finding = doc.findings.find((one) => one.id === id);
  return finding ? { doc, finding } : null;
}

/** The vulnerability data's manifest. Null when no data has been gathered yet, or what is kept is no manifest. */
export async function readManifest(deps: Deps): Promise<DataManifest | null> {
  return await readDoc(deps, SECURITY_KEYS.data, (value) => {
    const manifest = value === null ? null : readDataManifest(value);
    return manifest === null || typeof manifest === "string" ? null : manifest;
  });
}

/**
 * What is mixed into the hash of each secret's value in one repository, in hex. It is made of
 * a salt that is made once and never changed, so a secret keeps its finding from scan to scan,
 * and of the repository's number, so a worker that scans one repository learns nothing that
 * holds for another.
 */
export async function saltFor(deps: Deps, repoId: number): Promise<string> {
  const objects = bucketOf(deps);
  let kept = await readDoc(deps, SECURITY_KEYS.salt, readSaltDoc);
  if (kept === null) {
    const made: SaltDoc = { v: 1, salt: deps.ui.security.randomHex(32), at: new Date(deps.now()).toISOString() };
    // Whoever writes first makes it: the other reads theirs.
    const written = await objects.putJsonIf(SECURITY_KEYS.salt, made, { ifNoneMatch: "*" });
    kept = written !== null ? made : await readDoc(deps, SECURITY_KEYS.salt, readSaltDoc);
    if (kept === null) throw new Error("The salt of the secrets' hashes could not be kept");
  }
  return hmacSha256(Buffer.from(kept.salt, "hex"), `repository ${repoId}`).toString("hex");
}
