import { DATA_VERSION, MAX_PIECE_BYTES, PIECE_NAME, readDataManifest, type DataManifest } from "./data";
import { isRecord } from "./guards";
import { MAX_IMAGE_LIST_BYTES, isDigest } from "./images";
import { MAX_FINDINGS } from "./model";
import {
  MAX_INVENTORY_BYTES,
  MAX_REPORT_BYTES,
  SCAN_COMMIT,
  SCAN_REPO,
  readReportedFinding,
  readUploaded,
  type ReportedFinding,
  type Uploaded,
} from "./report";
import { OSV } from "./sources";
import { cleanLine, cleanText, isoTime } from "./text";

/**
 * What the control function and a worker say to each other for Security's two tasks, neither of
 * which belongs to a ticket (run-token.ts):
 *
 * - `scan`: one repository at one commit. The worker clones it, runs the scanners as their own
 *   user, matches the packages against the gathered data, and uploads a report and an inventory.
 * - `advisories`: gathers the vulnerability data again, then matches every kept inventory
 *   against it, so a vulnerability published since the last scan shows without a clone.
 *
 * A worker's calls are small (100 KB at most) and the control function answers within a minute,
 * so what is large is uploaded to an address the function signs (/runs/upload), and what takes
 * long is said in steps (/runs/security): the advisories task hands in the data's manifest once
 * every piece is up, and then each repository's matches, one call a repository.
 *
 *   scan:        /runs/input  ->  /runs/upload (report, inventory)  ->  /runs/result
 *   advisories:  /runs/input  ->  /runs/upload (each piece)  ->  /runs/security (data)
 *                ->  /runs/input again (the inventories as they are now)
 *                ->  for each repository: /runs/upload (matches), /runs/security (matches)
 *                ->  /runs/result
 *
 * Browser-safe.
 */

/**
 * The titles of each task's first events: the Runners screen tells what a worker is doing from
 * them, so the worker and the control function share the words. A scan's first event has
 * SCAN_TITLE, for it does not know its repository yet; its second, once the input is read,
 * names it (scanTitle).
 */
export const SCAN_TITLE = "Starting the security scan";
export const scanTitle = (repo: string): string => `Scanning ${repo}`;
export const ADVISORIES_TITLE = "Gathering the vulnerability data";

/** The data as a worker gets it: the manifest, and an address to download each piece from, good for a few minutes. */
export interface DataForWorker {
  manifest: DataManifest;
  /** By piece name. Asked again through /runs/input when they have run out. */
  urls: Record<string, string>;
}

/** Where to upload something, as /runs/upload answers. The upload must send exactly these headers. */
export interface SignedUpload {
  url: string;
  contentType: string;
  bytes: number;
}

/** What /runs/input answers a scan with. */
export interface ScanInput {
  kind: "scan";
  /** owner/name */
  repo: string;
  repoId: number;
  commit: string;
  cloneUrl: string;
  /** A token that reads this repository and nothing else. */
  github: { token: string; expiresAt: string };
  /** The keys of the sources that are on (sources.ts). A scanner that is not among them does not run. */
  sources: string[];
  /**
   * Null when no data has been gathered yet: packages are listed, and none is matched. The
   * worker asks again right before it matches, so that it matches against the newest data.
   */
  data: DataForWorker | null;
  /** Mixed into the hash of each secret's value, so that the hash says nothing of the value. Hex, this repository's own. */
  salt: string;
}

/**
 * What a scan asks /runs/upload for: where to put its report or its inventory, of exactly this
 * size, or the list of what is inside a base image it read, kept by the image's digest.
 */
export type ScanUpload = { what: "report" | "inventory"; bytes: number } | { what: "image"; digest: string; bytes: number };

const sizeUpTo = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max ? value : null;

export function readScanUpload(value: unknown): ScanUpload | null {
  if (isRecord(value) && value.what === "image") {
    const bytes = sizeUpTo(value.bytes, MAX_IMAGE_LIST_BYTES);
    return isDigest(value.digest) && bytes !== null ? { what: "image", digest: value.digest, bytes } : null;
  }
  if (!isRecord(value) || (value.what !== "report" && value.what !== "inventory")) return null;
  const bytes = sizeUpTo(value.bytes, value.what === "report" ? MAX_REPORT_BYTES : MAX_INVENTORY_BYTES);
  return bytes === null ? null : { what: value.what, bytes };
}

/** What a scan sends to /runs/result. */
export interface ScanResult {
  status: "done" | "failed";
  /** A few words for the screen: what was found, or why it failed. */
  summary: string;
  /** What it uploaded. Null when it uploaded none: then nothing is merged. */
  report: Uploaded | null;
  inventory: Uploaded | null;
}

/**
 * What /runs/result answers a scan with, as the `error` of a 409, when its report was matched
 * against an older build of the data than the one kept by then: the data was gathered again
 * while the scan ran. Nothing is merged. The worker asks for its input again, matches against
 * the new build and hands in its result again, so no scan leaves a repository a build behind.
 */
export const SCAN_MATCH_AGAIN = "the vulnerability data changed, match again";

export function readScanResult(value: unknown): ScanResult | null {
  if (!isRecord(value) || (value.status !== "done" && value.status !== "failed")) return null;
  return {
    status: value.status,
    summary: cleanText(value.summary, 600),
    report: readUploaded(value.report, MAX_REPORT_BYTES),
    inventory: readUploaded(value.inventory, MAX_INVENTORY_BYTES),
  };
}

/** One kept inventory, for the advisories task to match against the new data. */
export interface InventoryForWorker {
  repoId: number;
  /** owner/name */
  repo: string;
  commit: string;
  /** An address to download it from, good for a few minutes. */
  url: string;
  bytes: number;
}

/** What /runs/input answers the advisories task with. Asked again before the matching, for the inventories as they are then. */
export interface AdvisoriesInput {
  kind: "advisories";
  /** The keys of the data sources that are on (sources.ts). One that is not among them is not gathered. */
  sources: string[];
  /** The data as it stands, to build on: a piece that did not change is not uploaded again. Null: gather everything. */
  data: DataForWorker | null;
  /** The inventory of every repository that is scanned on a schedule. */
  inventories: InventoryForWorker[];
}

/** What the advisories task asks /runs/upload for: where to put one piece of the data, or one repository's matches. */
export type AdvisoriesUpload =
  | { what: "piece"; name: string; bytes: number }
  | { what: "matches"; repoId: number; bytes: number };

const repoIdOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

export function readAdvisoriesUpload(value: unknown): AdvisoriesUpload | null {
  if (!isRecord(value)) return null;
  if (value.what === "piece") {
    const bytes = sizeUpTo(value.bytes, MAX_PIECE_BYTES);
    return typeof value.name === "string" && PIECE_NAME.test(value.name) && bytes !== null
      ? { what: "piece", name: value.name, bytes }
      : null;
  }
  if (value.what === "matches") {
    const repoId = repoIdOf(value.repoId);
    const bytes = sizeUpTo(value.bytes, MAX_REPORT_BYTES);
    return repoId !== null && bytes !== null ? { what: "matches", repoId, bytes } : null;
  }
  return null;
}

/**
 * What the advisories task says to /runs/security as it goes:
 *
 * - `data`: every piece is uploaded, and this is the data as it now stands: each piece,
 *   uploaded in this task or kept from before. The function checks that each is where the
 *   manifest says, at that size, and from then on hands this manifest to every scan.
 * - `matches`: one repository's matches are uploaded (Rematch). The function merges them.
 */
export type AdvisoriesNote = { what: "data"; data: DataManifest } | { what: "matches"; repoId: number; matches: Uploaded };

/** A note, checked. A sentence when it cannot be read. */
export function readAdvisoriesNote(value: unknown): AdvisoriesNote | string {
  if (!isRecord(value)) return "it is not a note";
  if (value.what === "data") {
    const data = readDataManifest(value.data);
    return typeof data === "string" ? `the data's manifest cannot be read: ${data}` : { what: "data", data };
  }
  if (value.what === "matches") {
    const repoId = repoIdOf(value.repoId);
    const matches = readUploaded(value.matches, MAX_REPORT_BYTES);
    return repoId === null || matches === null ? "it does not say which matches were uploaded" : { what: "matches", repoId, matches };
  }
  return "it does not say what it is about";
}

/** What the advisories task sends to /runs/result, when it is over. */
export interface AdvisoriesResult {
  status: "done" | "failed";
  /** A few words for the screen: what was gathered and matched, or why it failed. */
  summary: string;
}

export function readAdvisoriesResult(value: unknown): AdvisoriesResult | null {
  if (!isRecord(value) || (value.status !== "done" && value.status !== "failed")) return null;
  return { status: value.status, summary: cleanText(value.summary, 600) };
}

/**
 * One repository's kept packages, matched against the new data: what the advisories task
 * uploads for it. It only ever adds: a match that is gone is closed by the next scan of the
 * repository, which sees the code, and never by this (merge.ts).
 */
export interface Rematch {
  v: 1;
  /** The version of the data matched against. */
  data: string;
  /** ISO 8601 */
  at: string;
  repoId: number;
  /** owner/name */
  repo: string;
  /**
   * The commit of the inventory that was matched. When the repository was scanned again
   * meanwhile, its inventory is another commit's, and these matches are not merged.
   */
  commit: string;
  /** Whether the whole inventory was matched. */
  ok: boolean;
  note: string;
  /** Every vulnerability the data now holds for the inventory's packages, new or not. */
  findings: ReportedFinding[];
  leftOut: number;
}

/**
 * A repository's matches, checked. A sentence when they cannot be read. A finding that is no
 * package's vulnerability, or that speaks in another source's name than the matcher's, is left
 * out, and the matches then count as not whole.
 */
export function readRematch(value: unknown): Rematch | string {
  if (!isRecord(value) || value.v !== 1) return "it is not a repository's matches";
  if (typeof value.data !== "string" || !DATA_VERSION.test(value.data)) return "it names no data version";
  const at = isoTime(value.at);
  if (at === null) return "it does not say when it was made";
  const repoId = repoIdOf(value.repoId);
  if (repoId === null) return "it has no repository number";
  if (typeof value.repo !== "string" || !SCAN_REPO.test(value.repo)) return "it names no repository";
  if (typeof value.commit !== "string" || !SCAN_COMMIT.test(value.commit)) return "it names no commit";
  if (!Array.isArray(value.findings) || value.findings.length > MAX_FINDINGS) return "its findings cannot be read";
  const findings: ReportedFinding[] = [];
  let ok = value.ok === true;
  for (const one of value.findings) {
    const finding = readReportedFinding(one);
    if (typeof finding === "string" || !finding.vulnerability || finding.source.key !== OSV) {
      ok = false;
      continue;
    }
    findings.push(finding);
  }
  const leftOut = value.leftOut;
  return {
    v: 1,
    data: value.data,
    at,
    repoId,
    repo: value.repo,
    commit: value.commit,
    ok,
    note: cleanLine(value.note, 300),
    findings,
    leftOut: typeof leftOut === "number" && Number.isInteger(leftOut) && leftOut > 0 ? leftOut : 0,
  };
}
