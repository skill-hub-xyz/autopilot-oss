import { createHash } from "node:crypto";
import type { ScanClaims } from "@autopilot/core";
import {
  BASE_IMAGES,
  MAX_IMAGE_LIST_BYTES,
  SCAN_MATCH_AGAIN,
  SECURITY_KEYS,
  SECURITY_SOURCES,
  UPLOAD_NAMES,
  imageListKey,
  readImagesAsk,
  readInventory,
  readScanReport,
  readScanResult,
  readScanUpload,
  sourceIsOn,
  unlistedKey,
  type DataForWorker,
  type DataManifest,
  type ImagesAnswer,
  type Inventory,
  type KeptFinding,
  type KeptScan,
  type KeptSettings,
  type RepoSummary,
  type ScanInput,
  type ScanReport,
  type SignedUpload,
  type Uploaded,
} from "@autopilot/core/security";
import { safeReason } from "../errors";
import { json, type HttpResponse } from "../http";
import { TASK_MINUTES } from "../launch";
import type { Deps } from "../ports";
import { StalePass, applyPass, changeRepoSummary, type Applied } from "../web/security/apply";
import { lookAtAlerts } from "../web/security/github-alerts";
import { repositoriesSeen, repositoryById } from "../web/security/registry";
import { NoBucket, SecurityBusy, bucketOf, readManifest, readSettings, readSummary, saltFor } from "../web/security/store";
import type { SecurityTaskRoute, TaskCall } from "./index";

/**
 * A security scan: the worker's calls to the control function. What is said in each call is in
 * packages/core/src/security/tasks.ts.
 *
 * /runs/input   ScanInput: the repository at the token's commit, a token that reads that one
 *               repository and nothing else, the sources that are on, the vulnerability data
 *               as it stands with an address for each piece, and the repository's salt (saltFor).
 * /runs/upload  ScanUpload: an address for the report or the inventory, of exactly the size said,
 *               or for the list of what is inside one base image, kept by its digest
 *               (imageListKey). A digest's content never changes: one asked for again is signed
 *               again, and a second write of the same list is harmless.
 * /runs/security ImagesAsk: the digests a scan is about to read. The answer names a short-lived
 *               download address for each one whose list is kept, so it is not downloaded again.
 * /runs/result  ScanResult: what was uploaded is read once and checked against its size and
 *               its SHA-256, read as a report (readScanReport) of the token's own repository
 *               and commit, and merged (applyPass); the inventory is read (readInventory) and
 *               kept in its place. The scan is over in the summary in the same write.
 * /runs/token   refused: a scan pushes nothing.
 *
 * What the merge of a scan keeps to:
 * - The look speaks for the scanners that ended well, and for every source that is switched
 *   off: a source that is off is not run, and what only it reported is closed by the next scan.
 * - A report matched against an older build of the data than the manifest kept now is not
 *   merged: the answer is 409 with SCAN_MATCH_AGAIN, and the worker matches again. One whose
 *   matching did not run (its data is null) is merged: the matching is not spoken for.
 * - The base images the report came to (report.images) take the place of the last scan's in the
 *   repository's summary entry, read or not; a report with none clears them. Their findings are
 *   spoken for only when base-images ended well, as for any scanner; a report whose images could
 *   not all be read is merged for the rest, its shortfall said.
 * - GitHub's alerts are read after the merge, as a look of their own (lookAtAlerts).
 * - A merge that could not write the summary (Applied.summarised false) answers 503, so the
 *   worker hands its result in again: the same look merged twice changes nothing.
 * - A result for a scan that is not the repository's latest (it was given up as lost, and another
 *   was started after it: newerThan) is answered 200, merged false, and changes nothing: not the
 *   findings, the inventory, the images nor the summary. It is asked when the result comes in,
 *   and again at the merge's first write, so a newer scan started while the result was read
 *   stops it there. One whose scan nothing newer followed
 *   is merged, and does not end another going.
 *
 * The scan's worker ran scanners over code nobody has vetted. Nothing it says is taken as it
 * is: the readers check and clean every field, and the look's time is the function's own clock.
 */

/** How long a signed address holds, in seconds: the worker asks again for one that ran out. */
export const ADDRESS_SECONDS = 20 * 60;

/** What the worker said it uploaded, read once, and checked to be exactly that. A sentence when it is not. */
export async function readUploaded(deps: Deps, key: string, said: Uploaded): Promise<UploadRead> {
  const objects = bucketOf(deps);
  const size = await objects.sizeOf(key);
  if (size === null) return { refused: "nothing was uploaded where it was to be" };
  if (size !== said.bytes) return { refused: `what was uploaded is ${size} bytes, not the ${said.bytes} said` };
  const bytes = await objects.getBytes(key, said.bytes);
  if (bytes === null || bytes.length !== said.bytes) return { refused: "what was uploaded changed while it was read" };
  if (createHash("sha256").update(bytes).digest("hex") !== said.sha256) return { refused: "what was uploaded is not what was said: its SHA-256 differs" };
  try {
    return { value: JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown };
  } catch {
    return { refused: "what was uploaded is not JSON" };
  }
}

/** readUploaded's answer: the value, or why not. */
export type UploadRead = { value: unknown } | { refused: string };

/** The data as a worker gets it: the manifest, and a download address for each piece. */
export async function dataForWorker(deps: Deps, manifest: DataManifest | null): Promise<DataForWorker | null> {
  if (manifest === null) return null;
  const objects = bucketOf(deps);
  const urls: Record<string, string> = {};
  for (const piece of manifest.pieces) {
    urls[piece.name] = await objects.downloadUrl(SECURITY_KEYS.piece(piece.name), ADDRESS_SECONDS, { reader: "service" });
  }
  return { manifest, urls };
}

/** The keys of the sources that are on. */
export const sourcesOn = (settings: KeptSettings): string[] =>
  SECURITY_SOURCES.filter((source) => sourceIsOn(settings.sources, source.key)).map((source) => source.key);

/** Does the work of a worker's call, and answers what the store refuses: busy is tried again, no bucket is not. */
export async function workerAnswer(work: () => Promise<HttpResponse>): Promise<HttpResponse> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SecurityBusy) return json(503, { error: error.message });
    if (error instanceof NoBucket) return json(409, { error: error.message });
    throw error;
  }
}

export async function handleScanTask(call: TaskCall<ScanClaims, SecurityTaskRoute>): Promise<HttpResponse> {
  switch (call.route) {
    case "/runs/input":
      return await workerAnswer(() => scanInput(call));
    case "/runs/upload":
      return await workerAnswer(() => scanUpload(call));
    case "/runs/result":
      return await workerAnswer(() => scanResult(call));
    case "/runs/token":
      return json(403, { error: "a scan pushes nothing" });
    case "/runs/security":
      return await workerAnswer(() => imagesKept(call));
  }
}

async function scanInput(call: TaskCall<ScanClaims, SecurityTaskRoute>): Promise<HttpResponse> {
  const { deps, claims } = call;
  const repository = repositoryById(await repositoriesSeen(deps), claims.repoId);
  if (!repository) return json(404, { error: "the GitHub App does not see this repository any more" });
  const app = await deps.githubApp();
  const github = await app.createRepoToken(repository.installationId, repository.name, "read");
  const [settings, manifest, salt] = await Promise.all([readSettings(deps), readManifest(deps), saltFor(deps, claims.repoId)]);
  const input: ScanInput = {
    kind: "scan",
    repo: claims.repo,
    repoId: claims.repoId,
    commit: claims.commit,
    cloneUrl: `https://github.com/${repository.fullName}.git`,
    github: { token: github.token, expiresAt: github.expiresAt },
    sources: sourcesOn(settings),
    data: await dataForWorker(deps, manifest),
    salt,
  };
  return json(200, input);
}

async function scanUpload(call: TaskCall<ScanClaims, SecurityTaskRoute>): Promise<HttpResponse> {
  const asked = readScanUpload(call.body);
  if (asked === null) return json(400, { error: "say what is uploaded, report, inventory or an image's list, and its size in bytes" });
  const key = asked.what === "image" ? imageListKey(asked.digest) : SECURITY_KEYS.upload(call.claims.runId, UPLOAD_NAMES[asked.what]);
  const contentType = "application/json";
  const url = await bucketOf(call.deps).uploadUrl(key, contentType, ADDRESS_SECONDS, { bytes: asked.bytes });
  return json(200, { url, contentType, bytes: asked.bytes } satisfies SignedUpload);
}

/** How long an address to a kept image list holds, in seconds: the scan downloads it at once. */
export const IMAGE_LIST_SECONDS = 5 * 60;

/** The scan's ask before it downloads any image: which of these digests' lists are kept already. */
async function imagesKept(call: TaskCall<ScanClaims, SecurityTaskRoute>): Promise<HttpResponse> {
  const ask = readImagesAsk(call.body);
  if (ask === null) return json(400, { error: "say which image digests are about to be read" });
  const objects = bucketOf(call.deps);
  const sizes = await Promise.all(ask.digests.map((digest) => objects.sizeOf(imageListKey(digest))));
  const answer: ImagesAnswer = { kept: {} };
  for (const [at, digest] of ask.digests.entries()) {
    const bytes = sizes[at];
    // A list too large to be one was not written by a scan: it is read again, and written over.
    if (bytes == null || bytes <= 0 || bytes > MAX_IMAGE_LIST_BYTES) continue;
    answer.kept[digest] = { url: await objects.downloadUrl(imageListKey(digest), IMAGE_LIST_SECONDS, { reader: "service" }), bytes };
  }
  return json(200, answer);
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * What a scan left undone: `failed`, the line of what went wrong (null when nothing did), and
 * `unchecked`, what it could not check through nobody's failure (a scanner's partial ending,
 * said in its own plain words). Only `failed` makes the scan read Failed.
 */
export function shortfall(report: ScanReport, refused: readonly string[]): { failed: string | null; unchecked: string | null } {
  const parts: string[] = [];
  const unchecked: string[] = [];
  for (const scanner of report.scanners) {
    if (scanner.ok) continue;
    if (scanner.partial) {
      if (scanner.note) unchecked.push(scanner.note);
      continue;
    }
    parts.push(scanner.note ? `${scanner.key} did not finish: ${scanner.note}` : `${scanner.key} did not finish.`);
  }
  if (refused.length > 0) parts.push(`${refused.length} of its findings could not be read.`);
  // A cut for size is nobody's failure: the scan reads Scanned with a line, and nothing is closed on it (cutForSize).
  if (report.leftOut > 0 && !report.scanners.some((scanner) => scanner.partial)) unchecked.push(`${report.leftOut} findings were left out: there were more than a scan hands in.`);
  return {
    failed: parts.length > 0 ? parts.join(" ").slice(0, 600) : null,
    unchecked: unchecked.length > 0 ? unchecked.join(" ").slice(0, 600) : null,
  };
}

/**
 * Whether findings were cut for size and the worker did not say whose: an older worker. Then no
 * scanner speaks for the look, since any one of them may have lost findings to the cut.
 */
export function cutForSize(report: ScanReport): boolean {
  return report.leftOut > 0 && !report.scanners.some((scanner) => scanner.partial);
}

/**
 * The kept findings of base images that this look still saw, and no longer counts as findings
 * (a build stage's, or one with no fix): they leave what is kept without being called fixed, so
 * the trend's fixed count and the "fixed" notes do not count them.
 */
export function noLongerCounted(report: ScanReport, speaksFor: readonly string[]): ((finding: KeptFinding) => boolean) | undefined {
  if (!speaksFor.includes(BASE_IMAGES) || !report.unlisted || report.unlisted.length === 0) return undefined;
  const seen = new Map(report.unlisted.map((one) => [`${one.image}\u0000${one.platform}`, new Set(one.cves)]));
  return (finding) => {
    if (!finding.sources.some((source) => source.key === BASE_IMAGES) || !finding.base || !finding.vulnerability) return false;
    const cves = seen.get(`${finding.base.image}\u0000${finding.base.platform}`);
    return cves !== undefined && cves.has(unlistedKey(finding.vulnerability.package.name, finding.vulnerability.id));
  };
}

/** The summary's entry once this scan is over: it ends the scan that is going, or the one it was taken for. */
function ended(scan: KeptScan, runId: string): (entry: RepoSummary) => RepoSummary {
  return (entry) => {
    if (entry.going?.runId === runId) return { ...entry, going: null, lastScan: { ...entry.going, ...scan, startedAt: entry.going.startedAt, trigger: entry.going.trigger, by: entry.going.by } };
    if (entry.lastScan?.runId === runId) return { ...entry, lastScan: { ...entry.lastScan, ...scan, startedAt: entry.lastScan.startedAt, trigger: entry.lastScan.trigger, by: entry.lastScan.by } };
    // A scan the summary has forgotten: it is the last scan only when none newer is over.
    const newer = entry.lastScan !== null && entry.lastScan.startedAt > scan.startedAt;
    return newer ? entry : { ...entry, lastScan: scan };
  };
}

/**
 * The base images this scan came to take the place of the last scan's; none leaves none. A scan
 * that did not become the last one (a newer one is over) changes nothing.
 */
function withImages(entry: RepoSummary, runId: string, images: NonNullable<ScanReport["images"]>): RepoSummary {
  if (entry.lastScan?.runId !== runId) return entry;
  const rest: RepoSummary = { ...entry };
  delete rest.images;
  return images.length > 0 ? { ...rest, images: [...images] } : rest;
}

/**
 * The run id of a scan of the repository started after this one, going or over, or null: then
 * this one's report is no longer the repository's latest word and is not merged. A newer scan
 * can only be claimed once this one counts as lost (isGoing), 45 minutes after it started, and
 * only changes what is kept once its own worker has cloned, scanned and handed in, minutes
 * later; this call reads the summary and merges within the function's own time limit. So a
 * scan that is newer and not yet seen here has nothing kept yet for this report to undo.
 */
export function newerThan(entry: RepoSummary | undefined, runId: string, startedAt: string): string | null {
  for (const scan of [entry?.going ?? null, entry?.lastScan ?? null]) {
    if (scan !== null && scan.runId !== runId && scan.startedAt > startedAt) return scan.runId;
  }
  return null;
}

/** When the scan's token was made: nothing it did is older. */
const startedOf = (claims: ScanClaims) => new Date((claims.exp - (TASK_MINUTES.scan + 30) * 60) * 1000).toISOString();

async function scanResult(call: TaskCall<ScanClaims, SecurityTaskRoute>): Promise<HttpResponse> {
  const { deps, claims } = call;
  const result = readScanResult(call.body);
  if (result === null) return json(400, { error: "the result says neither done nor failed" });
  // An upload it names that cannot be one (too large, no SHA-256) is refused, not taken for none.
  const raw = call.body as { report?: unknown; inventory?: unknown };
  if ((raw.report != null && result.report === null) || (raw.inventory != null && result.inventory === null)) {
    return json(400, { error: "what the result says was uploaded cannot be: too large, or without its size and SHA-256" });
  }
  // A scan given up as lost, after which another was started: what it says is older than what
  // is kept, so it is taken and changes nothing (newerThan).
  const newerNow = async () => newerThan((await readSummary(deps)).repositories[String(claims.repoId)], claims.runId, startedOf(claims));
  const stale = (newer: string) => {
    deps.recent.note("security", `the scan of ${claims.repo}, ${claims.runId}, reported after a newer scan, ${newer}, was started: nothing of it was kept`);
    return json(200, { ok: true, merged: false });
  };
  const newer = await newerNow();
  if (newer !== null) return stale(newer);
  const at = new Date(deps.now()).toISOString();
  const base: KeptScan = {
    runId: claims.runId,
    trigger: "schedule",
    by: null,
    commit: claims.commit,
    startedAt: startedOf(claims),
    endedAt: at,
    ok: false,
    detail: null,
    looked: [],
    data: null,
  };

  // A scan that failed, or handed in no report: it is over, and nothing is merged or closed.
  if (result.status === "failed" || result.report === null) {
    const detail = result.summary || (result.status === "failed" ? "The scan failed." : "The scan handed in no report.");
    await changeRepoSummary(deps, claims.repoId, claims.repo, (entry) => ended({ ...base, detail }, claims.runId)(entry));
    deps.recent.note("security", `the scan of ${claims.repo}, ${claims.runId}, ended without a report: ${detail}`);
    return json(200, { ok: true, merged: false });
  }

  const uploaded = await readUploaded(deps, SECURITY_KEYS.upload(claims.runId, UPLOAD_NAMES.report), result.report);
  if ("refused" in uploaded) return json(400, { error: `the report cannot be read: ${uploaded.refused}` });
  const read = readScanReport(uploaded.value);
  if (typeof read === "string") return json(400, { error: `the report cannot be read: ${read}` });
  const { report, refused } = read;
  if (!sameRepo(report.repo, claims.repo) || report.commit !== claims.commit) {
    return json(400, { error: "the report is of another repository or commit than the scan's" });
  }

  // Data gathered again while the worker matched: it matches again, against what is kept now.
  // Only a report whose matching ran names its data: one whose matching did not (data null) is
  // merged for the scanners that ended well, its shortfall said, as the pull request's check is.
  const manifest = await readManifest(deps);
  if (manifest !== null && report.data !== null && report.data !== manifest.version) {
    return json(409, { error: SCAN_MATCH_AGAIN, data: manifest.version });
  }

  const inventory = await keptInventory(deps, claims, result.inventory);
  const settings = await readSettings(deps);
  const off = SECURITY_SOURCES.filter((source) => !sourceIsOn(settings.sources, source.key)).map((source) => source.key);
  const speaksFor = [...new Set([...report.scanners.filter((scanner) => scanner.ok && !cutForSize(report)).map((scanner) => scanner.key), ...off])];

  // A scanner that could not check everything through nobody's failure leaves the scan Scanned, its note said.
  const gap = shortfall(report, refused);
  const notes = [gap.failed, gap.unchecked, typeof inventory === "string" ? inventory : null].filter((one): one is string => one !== null);
  const scan: KeptScan = {
    ...base,
    ok: gap.failed === null,
    detail: notes.length > 0 ? notes.join(" ").slice(0, 600) : null,
    looked: report.looked,
    data: report.data,
  };
  let newerAtMerge: string | null = null;
  let applied: Applied;
  try {
    applied = await applyPass(
      deps,
      { repoId: claims.repoId, repo: claims.repo, at, commit: claims.commit, scan: claims.runId, speaksFor, findings: report.findings, forget: noLongerCounted(report, speaksFor) },
      {
        summary: (entry) => {
          const over = withImages(ended(scan, claims.runId)(entry), claims.runId, report.images ?? []);
          return typeof inventory === "string" ? over : { ...over, inventory: { commit: inventory.commit, at, bytes: result.inventory!.bytes } };
        },
        // Asked again at the merge's first write: a newer scan started while this result was
        // read leaves it stale, and nothing of it is kept, the inventory neither.
        holds: async () => {
          newerAtMerge = await newerNow();
          if (newerAtMerge !== null) return false;
          if (typeof inventory !== "string") await bucketOf(deps).putJson(SECURITY_KEYS.inventory(claims.repoId), inventory);
          return true;
        },
      },
    );
  } catch (error) {
    if (error instanceof StalePass && newerAtMerge !== null) return stale(newerAtMerge);
    throw error;
  }
  if (!applied.summarised) return json(503, { error: "the findings are kept and the summary is not: hand the result in again" });
  deps.recent.note(
    "security",
    `merged the scan of ${claims.repo} at ${claims.commit.slice(0, 7)}: ${applied.fresh.length} new, ${applied.back.length} back, ${applied.fixed.length} fixed${applied.forgotten && applied.forgotten.length > 0 ? `, ${applied.forgotten.length} in base images no longer counted` : ""}`,
  );

  // GitHub's alerts, as a look of their own. What stands in their way is said on the scan too.
  try {
    const repository = repositoryById(await repositoriesSeen(deps), claims.repoId);
    const note = repository ? await lookAtAlerts(deps, repository) : null;
    if (note !== null) {
      const line = /[.!?]$/.test(note) ? note : `${note}.`;
      await changeRepoSummary(deps, claims.repoId, claims.repo, (entry) =>
        entry.lastScan?.runId === claims.runId && !(entry.lastScan.detail ?? "").includes(line)
          ? { ...entry, lastScan: { ...entry.lastScan, detail: [entry.lastScan.detail, line].filter(Boolean).join(" ").slice(0, 600) } }
          : "nothing to add",
      );
    }
  } catch (error) {
    deps.recent.note("security", `GitHub's alerts for ${claims.repo} were not merged: ${safeReason(error)}`);
  }
  return json(200, { ok: true, merged: true, fresh: applied.fresh.length, fixed: applied.fixed.length });
}

/**
 * Reads the inventory the scan uploaded, to be kept in its place once the merge is sure to go
 * ahead. A sentence for the scan's detail when there is none to keep: the findings are merged
 * all the same.
 */
async function keptInventory(deps: Deps, claims: ScanClaims, said: Uploaded | null): Promise<Inventory | string> {
  if (said === null) return "It listed no packages to match against new data.";
  const uploaded = await readUploaded(deps, SECURITY_KEYS.upload(claims.runId, UPLOAD_NAMES.inventory), said);
  const read = "refused" in uploaded ? uploaded.refused : readInventory(uploaded.value);
  if (typeof read === "string") {
    deps.recent.note("security", `the inventory of ${claims.repo}, ${claims.runId}, was not kept: ${read}`);
    return "Its list of packages could not be read, so new data is not matched against it.";
  }
  if (!sameRepo(read.inventory.repo, claims.repo) || read.inventory.commit !== claims.commit) {
    return "Its list of packages was of another repository or commit, and was not kept.";
  }
  return read.inventory;
}
