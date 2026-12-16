import { isRecord } from "./guards";
import type { Cvss, Epss, Exploited } from "./model";
import { cleanLine, isoTime } from "./text";

/**
 * The vulnerability data Autopilot gathers itself, so that every repository is matched against
 * one set of facts, and a scan sends nothing about the code to anyone.
 *
 * What is gathered, from sources that are open to all and need no key:
 *
 * - `osv`: OSV.dev's export, one archive per ecosystem. It holds GitHub's advisory database,
 *   PyPA's, Go's, RustSec's, the distributions' trackers and the list of malicious packages,
 *   each record with its aliases (the CVE id among them) and the versions affected and fixed.
 *   This is what packages are matched against.
 * - `nvd`: NVD's CVE feed: the CVSS scores and vectors, and the weaknesses (CWE).
 * - `cisa-kev`: CISA's catalogue of vulnerabilities known to be exploited.
 * - `epss`: FIRST's EPSS scores: how likely each CVE is to be exploited soon.
 *
 * The last three are combined into one index by CVE id (CveRecord, one a line). A match found
 * in OSV's data is looked up there by its CVE id, and so one finding carries all of it.
 *
 * Where it is kept: the bucket, under config/security/data/, one object a piece, and the
 * manifest below at config/security/data.json. The `advisories` task builds it in a worker,
 * which has no AWS access of its own: it uploads each piece to an address the control function
 * signs, then reports the manifest. A scan gets the manifest and an address to download each
 * piece from, and checks every piece against its SHA-256: a piece that changed under it means
 * the data was rebuilt meanwhile, and the scan asks again.
 *
 * Browser-safe.
 */

export const DATA_SOURCES = ["osv", "nvd", "cisa-kev", "epss", "trivy-db"] as const;
export type DataSourceName = (typeof DATA_SOURCES)[number];

/** One source's part in a build of the data. */
export interface DataSourceState {
  name: DataSourceName;
  /** Whether it was gathered in this build. When not, its pieces are the last good ones. */
  ok: boolean;
  /** The source's own date for what was gathered, when it gives one. ISO 8601. */
  at: string | null;
  /** How many records it holds. */
  records: number;
  /** Why it was not gathered, or what was left out. May be empty. */
  note: string;
}

/** One object of the data. */
export interface DataPiece {
  /** Its name, and its key under config/security/data/: "osv/npm.zip", "index/cve.jsonl.gz". */
  name: string;
  /** For an OSV archive: the ecosystem, as OSV names it. Null for the index. */
  ecosystem: string | null;
  bytes: number;
  /** SHA-256 of the object, in hex. */
  sha256: string;
  /** When this very content was uploaded. A piece that did not change is not uploaded again. ISO 8601. */
  at: string;
}

export interface DataManifest {
  v: 1;
  /** This build's name: its time, as 20261211T060000Z. A scan says which build it matched against. */
  version: string;
  /** ISO 8601 */
  builtAt: string;
  /** The task that built it. */
  runId: string;
  sources: DataSourceState[];
  pieces: DataPiece[];
}

/** A piece's name: a folder and a file, in small letters. */
export const PIECE_NAME = /^(?:osv|index|trivy)\/[a-z0-9][a-z0-9.-]{0,60}\.(?:zip|jsonl\.gz|json|tar\.gz)$/;
export const DATA_VERSION = /^\d{8}T\d{6}Z$/;
export const MAX_PIECES = 120;
/** The largest one piece may be: S3 takes no more in a single upload. */
export const MAX_PIECE_BYTES = 5_000_000_000;
/** The index of CVE records, among the pieces. */
export const CVE_INDEX = "index/cve.jsonl.gz";

/** Where a piece is kept in the bucket. */
export const pieceKey = (name: string): string => `config/security/data/${name}`;

/** The name of an OSV archive's piece: "GitHub Actions" is osv/github-actions.zip. */
export function osvPieceName(ecosystem: string): string {
  const slug = ecosystem
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `osv/${slug || "unnamed"}.zip`;
}

/** A build's name for a time. */
export const dataVersion = (at: number): string =>
  `${new Date(at).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;

/** One line of the index: what is known of one CVE beyond the advisory that matched. */
export interface CveRecord {
  /** CVE-… */
  id: string;
  /** Every score known, to pick from with bestCvss. */
  cvss: Cvss[];
  cwes: string[];
  /** Null: not on CISA's list. */
  exploited: Exploited | null;
  epss: Epss | null;
  /** ISO 8601 */
  published: string | null;
  modified: string | null;
}

const whole = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : null;

/** A manifest, checked: as kept in the bucket, or as a worker reports it. A sentence when it is none. */
export function readDataManifest(value: unknown): DataManifest | string {
  if (!isRecord(value) || value.v !== 1) return "it is not a data manifest";
  if (typeof value.version !== "string" || !DATA_VERSION.test(value.version)) return "it has no version";
  const builtAt = isoTime(value.builtAt);
  if (builtAt === null) return "it does not say when it was built";
  if (typeof value.runId !== "string" || !/^[0-9a-f]{12}$/.test(value.runId)) return "it does not name its task";
  if (!Array.isArray(value.sources) || !Array.isArray(value.pieces)) return "it lists no sources or no pieces";
  if (value.pieces.length > MAX_PIECES) return "it lists more pieces than the data has";

  const sources: DataSourceState[] = [];
  for (const entry of value.sources) {
    if (!isRecord(entry)) return "one of its sources cannot be read";
    const name = DATA_SOURCES.find((source) => source === entry.name);
    if (name === undefined || sources.some((one) => one.name === name)) return "one of its sources cannot be read";
    sources.push({
      name,
      ok: entry.ok === true,
      at: isoTime(entry.at),
      records: whole(entry.records, 1_000_000_000) ?? 0,
      note: cleanLine(entry.note, 300),
    });
  }
  const pieces: DataPiece[] = [];
  for (const entry of value.pieces) {
    if (!isRecord(entry)) return "one of its pieces cannot be read";
    const bytes = whole(entry.bytes, MAX_PIECE_BYTES);
    const at = isoTime(entry.at);
    if (
      typeof entry.name !== "string" ||
      !PIECE_NAME.test(entry.name) ||
      pieces.some((one) => one.name === entry.name) ||
      bytes === null ||
      bytes === 0 ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      at === null
    ) {
      return "one of its pieces cannot be read";
    }
    const ecosystem = entry.ecosystem === null || entry.ecosystem === undefined ? null : cleanLine(entry.ecosystem, 60);
    pieces.push({ name: entry.name, ecosystem: ecosystem || null, bytes, sha256: entry.sha256, at });
  }
  return { v: 1, version: value.version, builtAt, runId: value.runId, sources, pieces };
}

/** How old the data is, in whole hours. Null when there is none. */
export function dataAgeHours(manifest: Pick<DataManifest, "builtAt"> | null, now: number): number | null {
  if (!manifest) return null;
  const built = Date.parse(manifest.builtAt);
  return Number.isFinite(built) ? Math.max(0, Math.floor((now - built) / 3_600_000)) : null;
}

/** Past this many hours a look gathers the data again before it matches anything. */
export const DATA_FRESH_HOURS = 20;
/** Past this many days the data is said to be stale wherever it is shown. */
export const DATA_STALE_DAYS = 3;
