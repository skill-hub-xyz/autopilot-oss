import { createReadStream, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import type { FindingKind, Severity } from "@autopilot/core";
import {
  CVE_INDEX,
  KEPT_LIMITS,
  OSV,
  bestCvss,
  ecosystemName,
  isCveId,
  osvPieceName,
  packageKey,
  severityOfScore,
  type CveRecord,
  type Cvss,
  type DataManifest,
  type InventoryPackage,
  type ReportedFinding,
} from "@autopilot/core/security";
import { isRecord } from "@autopilot/core";
import { cvssOfVector } from "./cvss";
import { compareFor, isAffected, type OsvRange } from "./versions";
import { eachZipFile } from "./zip";

/**
 * The match: every package found, against OSV's records in the gathered data, and each match
 * told more of by the CVE index (NVD's scores, CISA's list, EPSS). It runs in the worker and
 * sends nothing anywhere: the packages a repository uses never leave it.
 *
 * Its findings speak in OSV's name (the source a matched vulnerability carries), one per
 * vulnerability, package and file, with every version of the package that file holds.
 */

/** What is kept of an OSV record once it is known to touch a package found. */
interface OsvRecord {
  id: string;
  aliases: string[];
  summary: string;
  details: string;
  published: string | null;
  modified: string | null;
  references: string[];
  cwes: string[];
  /** GitHub's word for its severity, for a record nobody has scored. */
  severityWord: string | null;
  vectors: string[];
  affected: { key: string; ecosystem: string; versions: string[]; ranges: OsvRange[] }[];
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const strs = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : []);

/** An OSV record as kept here. Null for one that is withdrawn or cannot be read. */
export function readOsvRecord(raw: unknown): OsvRecord | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.withdrawn !== undefined) return null;
  const affected: OsvRecord["affected"] = [];
  const vectors: string[] = [];
  const severities = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const one of value) if (isRecord(one) && typeof one.score === "string") vectors.push(one.score);
  };
  severities(raw.severity);
  for (const entry of Array.isArray(raw.affected) ? raw.affected : []) {
    if (!isRecord(entry) || !isRecord(entry.package)) continue;
    const ecosystem = str(entry.package.ecosystem);
    const name = str(entry.package.name);
    if (!ecosystem || !name) continue;
    severities(entry.severity);
    const ranges: OsvRange[] = [];
    for (const range of Array.isArray(entry.ranges) ? entry.ranges : []) {
      if (!isRecord(range) || typeof range.type !== "string" || !Array.isArray(range.events)) continue;
      ranges.push({
        type: range.type,
        events: range.events.filter(isRecord).map((event) => Object.fromEntries(Object.entries(event).map(([k, v]) => [k, String(v)]))),
      });
    }
    affected.push({ key: packageKey(ecosystem, name), ecosystem: ecosystemName(ecosystem), versions: strs(entry.versions), ranges });
  }
  const specific = isRecord(raw.database_specific) ? raw.database_specific : {};
  return {
    id: raw.id,
    aliases: [...strs(raw.aliases), ...strs(raw.upstream)].slice(0, 60),
    summary: str(raw.summary),
    details: str(raw.details).slice(0, KEPT_LIMITS.text),
    published: str(raw.published) || null,
    modified: str(raw.modified) || null,
    references: (Array.isArray(raw.references) ? raw.references : [])
      .map((ref) => (isRecord(ref) ? str(ref.url) : ""))
      .filter((url) => url.startsWith("https://"))
      .slice(0, KEPT_LIMITS.references),
    cwes: strs(specific.cwe_ids),
    severityWord: typeof specific.severity === "string" ? specific.severity.toUpperCase() : null,
    vectors,
    affected,
  };
}

const WORD_SEVERITY: Readonly<Record<string, Severity>> = {
  CRITICAL: "critical",
  HIGH: "high",
  MODERATE: "medium",
  MEDIUM: "medium",
  LOW: "low",
};

/** The packages found in one place: one file (and image), one package, every version it holds there. */
interface Held {
  key: string;
  ecosystem: string;
  name: string;
  path: string;
  image: string | null;
  versions: Set<string>;
}

export interface Matched {
  findings: ReportedFinding[];
  /** Whether every package was matched against data that could be read. */
  ok: boolean;
  /** What could not be matched, in a line. Empty when all of it was. */
  note: string;
}

/** The base ecosystem a piece of the data covers: "Alpine:v3.18" is in Alpine's archive. */
const baseOf = (ecosystem: string): string => ecosystemName(ecosystem).split(":")[0] ?? ecosystem;

/**
 * OSV's records for a set of packages, read once from the data and kept, then matched against
 * as many inventories as asked: a scan matches one, the advisories task every kept one.
 */
/**
 * What the CVE index says of these CVEs (NVD's scores, CISA's list, EPSS): every finding with a
 * CVE id is told more by it, whatever matched it, so OSV's matches and the base images' read
 * the same facts by the same code. `note` says why nothing was read, when that is so.
 */
export async function readCveIndex(
  dataDir: string,
  manifest: DataManifest,
  wanted: ReadonlySet<string>,
): Promise<{ records: Map<string, CveRecord>; note: string }> {
  const records = new Map<string, CveRecord>();
  if (wanted.size === 0) return { records, note: "" };
  const file = path.join(dataDir, CVE_INDEX);
  if (!manifest.pieces.some((piece) => piece.name === CVE_INDEX) || !existsSync(file)) {
    return { records, note: "the CVE index was not there, so the matches have no NVD score, KEV or EPSS" };
  }
  try {
    const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of lines) {
      // The id is the first field of every line: most lines are skipped unparsed.
      const id = /^\{"id":"(CVE-\d{4}-\d{4,7})"/.exec(line)?.[1];
      if (id === undefined || !wanted.has(id)) continue;
      try {
        const record = JSON.parse(line) as CveRecord;
        if (isRecord(record) && record.id === id) records.set(id, record);
      } catch {
        // A line that cannot be read tells nothing more.
      }
    }
  } catch {
    return { records, note: "the CVE index could not be read, so the matches have no NVD score, KEV or EPSS" };
  }
  return { records, note: "" };
}

/** Whether CISA's list was ever gathered into this data: only then is "not on it" known. */
export const kevListRead = (manifest: DataManifest): boolean =>
  manifest.sources.some((source) => source.name === "cisa-kev" && source.records > 0);

export class OsvMatcher {
  private readonly records = new Map<string, OsvRecord[]>();
  private readonly cves = new Map<string, CveRecord>();
  private readonly notes: string[] = [];
  private ok = true;

  constructor(
    private readonly dataDir: string,
    private readonly manifest: DataManifest,
  ) {}

  /** Whether CISA's list was ever gathered into this data: only then is "not on it" known. */
  private get listRead(): boolean {
    return kevListRead(this.manifest);
  }

  private pieceFor(ecosystem: string): string | null {
    const base = baseOf(ecosystem).toLowerCase();
    const piece =
      this.manifest.pieces.find((one) => one.ecosystem !== null && one.ecosystem.toLowerCase() === base) ??
      this.manifest.pieces.find((one) => one.name === osvPieceName(base));
    return piece ? piece.name : null;
  }

  /** Reads the records that touch any of these packages, and what the index says of their CVEs. */
  async prepare(packages: readonly InventoryPackage[]): Promise<void> {
    const wanted = new Map<string, Set<string>>();
    for (const pack of packages) {
      const base = baseOf(pack.ecosystem);
      const keys = wanted.get(base) ?? new Set<string>();
      keys.add(packageKey(pack.ecosystem, pack.name));
      wanted.set(base, keys);
    }
    for (const [base, keys] of wanted) {
      const piece = this.pieceFor(base);
      if (piece === null) {
        this.notes.push(`OSV has no data for ${base}`);
        continue;
      }
      const file = path.join(this.dataDir, piece);
      if (!existsSync(file)) {
        this.ok = false;
        this.notes.push(`OSV's data for ${base} was not downloaded`);
        continue;
      }
      try {
        await eachZipFile(file, (_name, bytes) => {
          let record: OsvRecord | null;
          try {
            record = readOsvRecord(JSON.parse(bytes.toString("utf8")));
          } catch {
            return;
          }
          if (record === null) return;
          const touched = new Set(record.affected.filter((entry) => keys.has(entry.key)).map((entry) => entry.key));
          for (const key of touched) {
            const list = this.records.get(key) ?? [];
            list.push(record);
            this.records.set(key, list);
          }
        });
      } catch {
        this.ok = false;
        this.notes.push(`OSV's data for ${base} could not be read`);
      }
    }
    await this.readIndex();
  }

  private async readIndex(): Promise<void> {
    const wanted = new Set<string>();
    for (const list of this.records.values()) {
      for (const record of list) for (const id of [record.id, ...record.aliases]) if (isCveId(id.toUpperCase())) wanted.add(id.toUpperCase());
    }
    const read = await readCveIndex(this.dataDir, this.manifest, wanted);
    for (const [id, record] of read.records) this.cves.set(id, record);
    if (read.note) this.notes.push(read.note);
  }

  /** The findings for one inventory's packages, as OSV's. */
  match(packages: readonly InventoryPackage[]): Matched {
    const held = new Map<string, Held>();
    for (const pack of packages) {
      const key = packageKey(pack.ecosystem, pack.name);
      const at = `${key}\n${pack.path}\n${pack.image ?? ""}`;
      const one = held.get(at) ?? { key, ecosystem: ecosystemName(pack.ecosystem), name: pack.name, path: pack.path, image: pack.image, versions: new Set() };
      one.versions.add(pack.version);
      held.set(at, one);
    }
    const findings: ReportedFinding[] = [];
    for (const one of held.values()) {
      for (const record of this.records.get(one.key) ?? []) {
        const found: string[] = [];
        let fixedIn: string | null = null;
        let fixedEach = true;
        for (const version of one.versions) {
          let hit = false;
          let fix: string | null = null;
          for (const entry of record.affected) {
            if (entry.key !== one.key) continue;
            const said = isAffected(one.ecosystem, version, entry.versions, entry.ranges);
            if (said.affected) {
              hit = true;
              fix ??= said.fixedIn;
            }
          }
          if (!hit) continue;
          found.push(version);
          if (fix === null) fixedEach = false;
          // The version that fixes every version found: the highest of each one's fix.
          else if (fixedIn === null || (compareFor(one.ecosystem)(fix, fixedIn) ?? 0) > 0) fixedIn = fix;
        }
        if (found.length > 0) findings.push(this.findingOf(record, one, found.sort(), fixedEach ? fixedIn : null));
      }
    }
    return { findings, ok: this.ok, note: [...new Set(this.notes)].join("; ").slice(0, 280) };
  }

  private findingOf(record: OsvRecord, held: Held, versions: string[], fixedIn: string | null): ReportedFinding {
    const ids = [record.id, ...record.aliases];
    const cveIds = ids.map((id) => id.toUpperCase()).filter(isCveId);
    const known = cveIds.map((id) => this.cves.get(id)).filter((one): one is CveRecord => one !== undefined);
    const by = record.id.startsWith("GHSA-") ? "ghsa" : OSV;
    const scores: Cvss[] = [
      ...known.flatMap((one) => (Array.isArray(one.cvss) ? one.cvss : [])),
      ...record.vectors.map((vector) => cvssOfVector(vector, by)).filter((one): one is Cvss => one !== null),
    ];
    const best = bestCvss(scores);
    const malicious = ids.some((id) => id.startsWith("MAL-"));
    const severity: Severity = best
      ? severityOfScore(best.score)
      : malicious
        ? "critical"
        : (WORD_SEVERITY[record.severityWord ?? ""] ?? "medium");
    const onList = known.find((one) => one.exploited !== null)?.exploited ?? null;
    const epss = known.find((one) => one.epss !== null)?.epss ?? null;
    const kind: FindingKind = held.image ? "image" : held.ecosystem === "GitHub Actions" ? "workflow" : "dependency";
    return {
      kind,
      severity,
      title: record.summary.slice(0, KEPT_LIMITS.title),
      detail: record.details,
      why: null,
      place: { path: held.path, line: null, commit: null, note: `${held.name} ${versions.join(", ")}`, lines: null },
      image: held.image,
      vulnerability: {
        id: record.id,
        cve: cveIds[0] ?? null,
        aliases: record.aliases,
        cvss: best,
        exploited: cveIds.length === 0 ? null : (onList ?? (this.listRead ? false : null)),
        epss,
        package: { ecosystem: held.ecosystem, name: held.name },
        versions,
        fixedIn,
        cwes: [...new Set([...record.cwes, ...known.flatMap((one) => one.cwes ?? [])])],
        published: record.published,
        modified: record.modified,
        references: record.references,
      },
      rule: null,
      anchor: "",
      fix: null,
      source: { key: OSV, ref: record.id, url: `https://osv.dev/vulnerability/${encodeURIComponent(record.id)}` },
    };
  }
}
