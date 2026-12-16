import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { isRecord } from "@autopilot/core";
import { isoDay, isoTime, type CveRecord, type Cvss } from "@autopilot/core/security";
import { saveBody, type Download, type Hashed } from "./data-files";

/**
 * The gathering of the vulnerability data from its publishers, each at its own address and
 * nowhere else, all open to anyone and needing no key:
 *
 * - OSV: https://osv-vulnerabilities.storage.googleapis.com/<ecosystem>/all.zip, OSV's own
 *   export of every record of an ecosystem (https://google.github.io/osv.dev/data/).
 * - NVD: the CVE JSON 2.0 feeds, one a year from 2002,
 *   https://nvd.nist.gov/feeds/json/cve/2.0/nvdcve-2.0-<year>.json.gz.
 * - CISA's catalogue of Known Exploited Vulnerabilities,
 *   https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json.
 * - FIRST's EPSS scores, https://epss.empiricalsecurity.com/epss_scores-current.csv.gz.
 *
 * Each is read as data: a record that cannot be read is skipped, and nothing in any of them is
 * run. The last three are combined into one index by CVE id (CveRecord, one a line).
 */

export const OSV_BUCKET = "https://osv-vulnerabilities.storage.googleapis.com";
export const NVD_FEED = (year: number): string => `https://nvd.nist.gov/feeds/json/cve/2.0/nvdcve-2.0-${year}.json.gz`;
export const NVD_FIRST_YEAR = 2002;
export const KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
export const EPSS_URL = "https://epss.empiricalsecurity.com/epss_scores-current.csv.gz";

/**
 * The ecosystems gathered from OSV: the ones a repository's packages are listed in (Trivy's
 * SBOM of manifests and lockfiles, and GitHub Actions). A distribution's packages are an
 * image's, and an image is not pulled, so none is gathered.
 */
export const OSV_ECOSYSTEMS = [
  "npm",
  "PyPI",
  "Go",
  "Maven",
  "crates.io",
  "RubyGems",
  "NuGet",
  "Packagist",
  "Pub",
  "Hex",
  "SwiftURL",
  "Hackage",
  "CRAN",
  "Bitnami",
  "GitHub Actions",
] as const;

/** The largest any one download may be. */
const MAX_DOWNLOAD = 4_000_000_000;

/** A publisher answered 404: it publishes no such file. Any other answer that is not a whole file is a plain Error. */
export class NotPublished extends Error {}

/** Downloads a public file to `file`. Throws on anything but a whole answer (NotPublished for a 404). */
export async function downloadTo(download: Download, url: string, file: string, timeoutMs: number): Promise<Hashed> {
  const answer = await download(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (answer.status === 404) throw new NotPublished(`${new URL(url).host} answered 404`);
  if (!answer.ok || !answer.body) throw new Error(`${new URL(url).host} answered ${answer.status}`);
  const part = `${file}.part`;
  try {
    const got = await saveBody(answer.body, part, MAX_DOWNLOAD);
    await rename(part, file);
    return got;
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/** A public download follows the publisher's own redirects (EPSS moves its file); a signed one never does. */
export const publicDownload: Download = (url, init) => fetch(url, { signal: init.signal, redirect: "follow" });

/**
 * Splits the `vulnerabilities` array of an NVD feed into its elements as the text streams in,
 * so that a feed of hundreds of megabytes is never one string. Each element is handed over as
 * its JSON text.
 */
export class ArraySplitter {
  private depth = 0;
  private inString = false;
  private escaped = false;
  /** The text of the string being read at the top level, and of the last one read there. */
  private keyText = "";
  private lastKey = "";
  private inArray = false;
  private arrayDepth = 0;
  private capturing = false;
  private parts: string[] = [];

  constructor(
    private readonly field: string,
    private readonly each: (text: string) => void,
  ) {}

  push(chunk: string): void {
    let from = this.capturing ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i]!;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === "\\") this.escaped = true;
        else if (c === '"') {
          this.inString = false;
          if (this.depth === 1) this.lastKey = this.keyText;
          continue;
        }
        if (this.depth === 1) this.keyText += c;
        continue;
      }
      if (c === '"') {
        this.inString = true;
        this.keyText = "";
      } else if (c === "{" || c === "[") {
        if (!this.inArray && c === "[" && this.depth === 1 && this.lastKey === this.field) {
          this.inArray = true;
          this.arrayDepth = this.depth + 1;
        } else if (this.inArray && !this.capturing && this.depth === this.arrayDepth) {
          this.capturing = true;
          from = i;
        }
        this.depth += 1;
      } else if (c === "}" || c === "]") {
        this.depth -= 1;
        if (this.capturing && this.depth === this.arrayDepth) {
          this.parts.push(chunk.slice(from, i + 1));
          this.each(this.parts.join(""));
          this.parts = [];
          this.capturing = false;
          from = -1;
        } else if (this.inArray && this.depth < this.arrayDepth) {
          this.inArray = false;
        }
      }
    }
    if (this.capturing && from >= 0) this.parts.push(chunk.slice(from));
  }
}

const cvssOf = (metric: unknown): Cvss | null => {
  if (!isRecord(metric) || !isRecord(metric.cvssData)) return null;
  const data = metric.cvssData;
  const score = data.baseScore;
  if (typeof score !== "number" || score < 0 || score > 10 || typeof data.vectorString !== "string") return null;
  const version = String(data.version ?? "");
  if (!["2.0", "3.0", "3.1", "4.0"].includes(version)) return null;
  return { score, vector: data.vectorString, version, by: metric.source === "nvd@nist.gov" ? "nvd" : "cna" };
};

/** NVD writes its times in UTC with no zone: read as such, not as the worker's local time. */
const utc = (value: unknown): string | null =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value) ? isoTime(`${value}Z`) : isoTime(value);

/** One NVD record as the index keeps it. Null for one that is rejected or cannot be read. */
export function readNvdRecord(raw: unknown): Pick<CveRecord, "id" | "cvss" | "cwes" | "published" | "modified"> | null {
  if (!isRecord(raw) || !isRecord(raw.cve)) return null;
  const cve = raw.cve;
  if (typeof cve.id !== "string" || !/^CVE-\d{4}-\d{4,7}$/.test(cve.id) || cve.vulnStatus === "Rejected") return null;
  const metrics = isRecord(cve.metrics) ? cve.metrics : {};
  const cvss: Cvss[] = [];
  for (const name of ["cvssMetricV31", "cvssMetricV30", "cvssMetricV40", "cvssMetricV2"]) {
    const list = metrics[name];
    if (!Array.isArray(list)) continue;
    for (const metric of list) {
      const one = cvssOf(metric);
      if (one && !cvss.some((had) => had.by === one.by && had.version === one.version)) cvss.push(one);
    }
  }
  const cwes = new Set<string>();
  for (const weakness of Array.isArray(cve.weaknesses) ? cve.weaknesses : []) {
    if (!isRecord(weakness) || !Array.isArray(weakness.description)) continue;
    for (const said of weakness.description) if (isRecord(said) && typeof said.value === "string" && /^CWE-\d{1,6}$/.test(said.value)) cwes.add(said.value);
  }
  return { id: cve.id, cvss, cwes: [...cwes].slice(0, 10), published: utc(cve.published), modified: utc(cve.lastModified) };
}

/** Reads one NVD feed file (gzipped JSON) and hands over each record. */
export async function readNvdFeed(file: string, each: (record: NonNullable<ReturnType<typeof readNvdRecord>>) => void): Promise<number> {
  let count = 0;
  const splitter = new ArraySplitter("vulnerabilities", (text) => {
    try {
      const record = readNvdRecord(JSON.parse(text));
      if (record) {
        count += 1;
        each(record);
      }
    } catch {
      // A record that cannot be read is skipped.
    }
  });
  const stream = createReadStream(file).pipe(createGunzip());
  stream.setEncoding("utf8");
  for await (const chunk of stream) splitter.push(chunk as string);
  return count;
}

/** CISA's catalogue: each CVE on it, with the day it was put there and whether ransomware uses it. */
export function readKev(raw: unknown): Map<string, NonNullable<CveRecord["exploited"]>> | null {
  if (!isRecord(raw) || !Array.isArray(raw.vulnerabilities)) return null;
  const list = new Map<string, NonNullable<CveRecord["exploited"]>>();
  for (const one of raw.vulnerabilities) {
    if (!isRecord(one) || typeof one.cveID !== "string" || !/^CVE-\d{4}-\d{4,7}$/.test(one.cveID)) continue;
    list.set(one.cveID, { since: isoDay(one.dateAdded), ransomware: one.knownRansomwareCampaignUse === "Known" });
  }
  return list;
}

/** FIRST's EPSS file (gzipped CSV): each CVE's score and percentile, and the day they are for. */
export async function readEpss(file: string): Promise<{ scores: Map<string, NonNullable<CveRecord["epss"]>>; at: string | null }> {
  const scores = new Map<string, NonNullable<CveRecord["epss"]>>();
  let at: string | null = null;
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.startsWith("#")) {
      const day = /score_date:(\d{4}-\d{2}-\d{2})/.exec(line)?.[1];
      if (day) at = isoTime(`${day}T00:00:00Z`);
      continue;
    }
    const [id, score, percentile] = line.split(",");
    if (!id || !/^CVE-\d{4}-\d{4,7}$/.test(id)) continue;
    const s = Number(score);
    const p = Number(percentile);
    if (Number.isFinite(s) && Number.isFinite(p) && s >= 0 && s <= 1 && p >= 0 && p <= 1) scores.set(id, { score: s, percentile: p });
  }
  return { scores, at };
}

/** Reads a CVE index (gzipped, a record a line) into a map. */
export async function readIndex(file: string): Promise<Map<string, CveRecord>> {
  const records = new Map<string, CveRecord>();
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of lines) {
    try {
      const record = JSON.parse(line) as CveRecord;
      if (isRecord(record) && typeof record.id === "string") records.set(record.id, record);
    } catch {
      // Skipped.
    }
  }
  return records;
}

/**
 * Writes the index, sorted by CVE id, one record a line with its id first (a reader finds the
 * lines it wants without parsing the rest), gzipped. The same records give the same bytes, so
 * an index that did not change is not uploaded again.
 */
export async function writeIndex(records: Map<string, CveRecord>, file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const ids = [...records.keys()].sort();
  function* lines() {
    for (const id of ids) {
      const r = records.get(id)!;
      yield `${JSON.stringify({ id: r.id, cvss: r.cvss, cwes: r.cwes, exploited: r.exploited, epss: r.epss, published: r.published, modified: r.modified })}\n`;
    }
  }
  await pipeline(Readable.from(lines()), createGzip({ level: 9 }), createWriteStream(file, { mode: 0o644 }));
}
