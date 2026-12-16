import { BUCKET_KEY_LENGTH, bucketKeyPartWithin } from "../bucket";
import { PULL_CARD_ROWS, SOURCE_KEY, isFindingRow, type FindingRow, type PullSecurityCheck, type PullSecurityRow } from "../screens/security";
import { readDataManifest } from "./data";
import { isRecord } from "./guards";
import type { ReportedFinding, ScannerRun } from "./report";
import { SCAN_COMMIT } from "./report";
import type { DataForWorker } from "./tasks";
import { MAX_IMAGES_SHOWN, type ImageRead } from "./images";
import { cleanLine, cleanName } from "./text";

/**
 * The check on each pull request Autopilot opens: what a coding run and the control function
 * say to each other, with the run's own token (POST /runs/security).
 *
 * A check is of the change, not of the repository: what the scan of the run's commit finds is
 * compared with the findings kept open for the repository (notKeptOpen in merge.ts), and only
 * what is not among them is the change's own. Nothing is merged into the repository's findings
 * by it: the pull request's branch is not the branch scans read. What it found is kept with
 * the run (SECURITY_KEYS.pull, KeptPullCheck), for the pull request and the run's page.
 *
 *   start   ->  PullCheckStart: whether this repository is checked, and what the scan needs
 *   found   ->  PullCheckAnswer: what of it the change brings in; 409 SCAN_MATCH_AGAIN when the
 *               data was gathered again meanwhile (the run asks "start" again and matches again)
 *   failed  ->  { ok: true }: the check could not be made, and the run says why in a line
 *
 * Nothing of it holds a pull request back. A coding run's calls carry 100 KB at most, so a
 * run sends its findings without their lines of code (they are not needed to tell what is
 * new), the most pressing first, as many as fit (PULL_CHECK_BYTES), and counts the rest.
 *
 * Browser-safe.
 */

/** The most a "found" call may weigh, in bytes: under the 100 KB of a worker's call. */
export const PULL_CHECK_BYTES = 90_000;
/** The most rows an answer lists: a pull request's description is no list of findings. */
export const PULL_CHECK_ROWS = 20;
/** The most notes an answer carries. */
export const PULL_CHECK_NOTES = 12;

/** What the run says: first that it is about to check, then what it found, or why it could not check. */
export type PullCheckAsk =
  | { what: "start" }
  | {
      what: "found";
      commit: string;
      /** The version of the vulnerability data the packages were matched against. Null: none were. */
      data: string | null;
      scanners: ScannerRun[];
      /** What the scan of the run's commit found, most pressing first, as many as fit a call. */
      findings: ReportedFinding[];
      /** How many more it found and did not send. */
      more: number;
      /** The base images the change's Dockerfiles name, and whether each ships: none are read in a check (pullBaseNotes). */
      bases?: PullBase[];
    }
  | { what: "failed"; commit: string; note: string };

/** A base image a change's Dockerfiles name, as a check sends it. */
export interface PullBase {
  image: string;
  platform: string;
  /** Whether a stage that ships starts from it. */
  ships: boolean;
}

export function readPullBases(value: unknown): PullBase[] {
  if (!Array.isArray(value)) return [];
  const out: PullBase[] = [];
  for (const entry of value.slice(0, MAX_IMAGES_SHOWN)) {
    if (!isRecord(entry)) continue;
    const image = cleanName(entry.image, 300);
    if (!image || typeof entry.platform !== "string" || !/^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9_]+)?$/.test(entry.platform)) continue;
    out.push({ image, platform: entry.platform, ships: entry.ships !== false });
  }
  return out;
}

/**
 * What a check says of the base images its change names, from the repository's last scan,
 * without reading any image: a shipping stage moved onto a base the last scan read with CVEs
 * that have a fix says so; one moved onto a base the last scan did not read says the next scan
 * reads it. A build stage says nothing: its packages do not ship.
 */
export function pullBaseNotes(bases: readonly PullBase[], last: readonly ImageRead[]): string[] {
  const notes: string[] = [];
  for (const base of bases) {
    if (!base.ships) continue;
    const before = last.find((one) => one.image === base.image && one.platform === base.platform);
    if (before && before.ships) continue; // Not moved: what it has is open in the repository already.
    if (before && before.read) {
      if (before.found > 0) notes.push(`This change ships ${base.image}, which the last scan read with ${before.found} ${before.found === 1 ? "CVE that has" : "CVEs that have"} a fix: an upgrade step in the Dockerfile, or a newer tag, removes ${before.found === 1 ? "it" : "them"}.`);
    } else {
      notes.push(`This change ships ${base.image}, which no scan has read yet: the repository's next scan reads it once this is merged.`);
    }
  }
  return notes;
}

/** The answer to "start". */
export type PullCheckStart =
  | { check: false }
  | {
      check: true;
      repoId: number;
      /** The keys of the sources that are on. */
      sources: string[];
      data: DataForWorker | null;
      /** Mixed into the hash of each secret's value: the repository's own. Hex. */
      salt: string;
    };

/** The answer to "found": what the change brings in, as rows the pull request's description lists. */
export interface PullCheckAnswer {
  /** What is not open in the repository already, most pressing first. */
  fresh: FindingRow[];
  /** How many more there are than `fresh` lists. */
  more: number;
  /** A scanner that did not end well, in a line: its kind of finding was not checked. */
  notes: string[];
}

/** config/security/pulls/<repoId>/<runId>.json: one run's check of its own change. Written by the run's calls alone. */
export interface KeptPullCheck {
  v: 1;
  repoId: number;
  /** owner/name */
  repo: string;
  runId: string;
  issueKey: string;
  branch: string;
  commit: string;
  /** ISO 8601 */
  at: string;
  /** False: the check could not be made, and `notes` says why. */
  checked: boolean;
  /** The version of the vulnerability data matched against. Null: none. */
  data: string | null;
  fresh: FindingRow[];
  more: number;
  notes: string[];
}

const SALT = /^[0-9a-f]{16,256}$/;

/** The answer to "start", checked: what steers the scan is never taken as it is. Null when it is none. */
export function readPullStart(value: unknown): PullCheckStart | null {
  if (!isRecord(value)) return null;
  if (value.check === false) return { check: false };
  if (value.check !== true) return null;
  const { repoId, sources, data, salt } = value;
  if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0) return null;
  if (!Array.isArray(sources) || typeof salt !== "string" || !SALT.test(salt)) return null;
  let forWorker: DataForWorker | null = null;
  if (data !== null && data !== undefined) {
    if (!isRecord(data) || !isRecord(data.urls)) return null;
    const manifest = readDataManifest(data.manifest);
    if (typeof manifest === "string") return null;
    const urls: Record<string, string> = {};
    for (const [name, url] of Object.entries(data.urls)) if (typeof url === "string" && url.startsWith("https://")) urls[name] = url;
    forWorker = { manifest, urls };
  }
  return {
    check: true,
    repoId,
    sources: sources.filter((key): key is string => typeof key === "string" && SOURCE_KEY.test(key)),
    data: forWorker,
    salt,
  };
}

const count = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0);

/** The answer to "found", checked. Null when it is none. */
export function readPullAnswer(value: unknown): PullCheckAnswer | null {
  if (!isRecord(value) || !Array.isArray(value.fresh) || !Array.isArray(value.notes)) return null;
  if (value.fresh.length > PULL_CHECK_ROWS || !value.fresh.every(isFindingRow)) return null;
  return {
    fresh: value.fresh,
    more: count(value.more),
    notes: value.notes.slice(0, PULL_CHECK_NOTES).map((note) => cleanLine(note, 300)).filter(Boolean),
  };
}

/** A "failed" note, checked. A sentence when it cannot be read. */
export function readPullFailed(value: Record<string, unknown>): { commit: string; note: string } | string {
  if (typeof value.commit !== "string" || !SCAN_COMMIT.test(value.commit)) return "it names no commit";
  return { commit: value.commit, note: cleanLine(value.note, 300) || "The check could not be made." };
}

// --- the ticket page -------------------------------------------------------------------------

/**
 * Where the newest check of a branch is kept, beside each run's own (SECURITY_KEYS.pull): the
 * ticket page finds a pull request's check from its repository and branch in one read, with
 * nothing to look up first. A run that checks again on the same branch writes over it.
 */
/** The ticket page's shapes (PullSecurityCheck) are in the web app's contract, screens/security.ts. */
export function pullCheckBranchKey(repo: string, branch: string): string {
  // A branch is named with a slash ("autopilot/eng-9-…"), and the bucket takes no "%": each
  // name is made a part of a key (bucketKeyPart), and cut where the key would grow too long.
  const [owner = "", name = ""] = repo.toLowerCase().split("/");
  const folder = `security/pulls/branches/${bucketKeyPartWithin(owner, 40)}/${bucketKeyPartWithin(name, 60)}/`;
  return `config/${folder}${bucketKeyPartWithin(branch, BUCKET_KEY_LENGTH - folder.length - ".json".length)}.json`;
}

const LEAKED_SECRET = "A leaked secret";

/** A kept check, as the ticket page shows it for a pull request whose head is `headSha`. */
export function toPullSecurity(kept: KeptPullCheck, headSha: string): PullSecurityCheck {
  const findings = kept.fresh.slice(0, PULL_CARD_ROWS).map((row): PullSecurityRow => {
    const secret = row.kind === "secret";
    const place = row.place ? (secret || row.place.line === null ? row.place.path : `${row.place.path}:${row.place.line}`) : null;
    return { severity: row.severity, title: secret ? LEAKED_SECRET : row.title, place };
  });
  const count = kept.checked ? kept.fresh.length + kept.more : 0;
  return {
    ran: kept.checked,
    commit: kept.commit,
    atHead: kept.commit === headSha,
    at: kept.at,
    count,
    findings: kept.checked ? findings : [],
    more: kept.checked && count > findings.length,
    note: kept.checked ? null : kept.notes[0] || "The check could not be made.",
  };
}

/** A kept check as read back from the bucket: what the card needs of it, checked. Null when it is none. */
export function readKeptPullCheck(value: unknown): KeptPullCheck | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.checked !== "boolean") return null;
  if (typeof value.commit !== "string" || !SCAN_COMMIT.test(value.commit) || typeof value.at !== "string") return null;
  if (!Array.isArray(value.fresh) || !value.fresh.every(isFindingRow) || !Array.isArray(value.notes)) return null;
  return value as unknown as KeptPullCheck;
}
