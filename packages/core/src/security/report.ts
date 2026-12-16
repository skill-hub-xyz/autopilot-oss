import {
  FINDING_KINDS,
  SEVERITIES,
  SOURCE_KEY,
  type EvidenceLine,
  type FindingKind,
  type FixStep,
  type Severity,
} from "../screens/security";
import { isRecord } from "./guards";
import { readImageReads, readImageUnlisted, readKeptBase, safeImageVulnerability, type ImageRead, type ImageUnlisted, type KeptBase } from "./images";
import {
  KEPT_LIMITS,
  MAX_FINDINGS,
  bestCvss,
  severityOfScore,
  type Cvss,
  type Epss,
  type Exploited,
  type KeptFix,
  type KeptPlace,
  type Rule,
  type Vulnerability,
} from "./model";
import { advisoryId, ecosystemName, isCveId, orderIds, repoPath } from "./names";
import { GITHUB_ALERTS } from "./sources";
import { cleanCodeLine, cleanLine, cleanName, cleanText, httpsUrl, isoDay, isoTime } from "./text";

/**
 * What a look at a repository reports: a scan's findings as its worker hands them in, and the
 * packages it found (its inventory). Both come from a worker that ran scanners over code
 * nobody has vetted, so the control function reads them as it reads anything from outside:
 * every field is checked, every text cleaned and cut to what the screens take, and what does
 * not fit is refused.
 *
 * Browser-safe.
 */

/** A commit's full name: SHA-1 or SHA-256. */
export const SCAN_COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
export const SCAN_RUN = /^[0-9a-f]{12}$/;
/** owner/name, as GitHub writes one. */
export const SCAN_REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * What tells a finding from another of the same rule, and stays the same when lines move: a
 * hash of the offending text, a secret's salted hash, the resource's name. Empty when the rule
 * speaks of the whole file.
 */
const ANCHOR = /^[A-Za-z0-9:._/@+-]{0,200}$/;

export interface ReportedSource {
  /** The source's key (sources.ts). */
  key: string;
  /** What the source calls it: the advisory's id, the rule's, "Alert 12". */
  ref: string | null;
  /** Its page at the source. https only. */
  url: string | null;
}

/** One finding as one source reports it, at one place. The merge makes one finding of every report of the same thing. */
export interface ReportedFinding {
  kind: FindingKind;
  severity: Severity;
  title: string;
  detail: string;
  /** Why it matters in this repository, when Claude has looked. */
  why: string | null;
  place: KeptPlace;
  /** For a package of an image: the image, as the Dockerfile names it. */
  image: string | null;
  /** For a CVE in a base image: its base, and whether a newer build fixes it. Left out otherwise. */
  base?: KeptBase | null;
  /**
   * For a CVE in a base image: the other FROMs that name the same base, at most
   * KEPT_LIMITS.places. One report, one finding, every place: a base named in ten Dockerfiles
   * spends one finding of the report, not ten.
   */
  alsoAt?: KeptPlace[];
  /**
   * Set for a known vulnerability in a package: always for `dependency`; for a package of an
   * `image`; for an action a `workflow` uses.
   */
  vulnerability: Vulnerability | null;
  /** Set for everything else. */
  rule: Rule | null;
  /** See ANCHOR. Not read for a vulnerability: its package and ids tell it apart. */
  anchor: string;
  fix: KeptFix | null;
  source: ReportedSource;
}

/** One scanner's part in a scan. */
export interface ScannerRun {
  /** Its key as a source: the key its findings carry. */
  key: string;
  version: string;
  /**
   * Whether it ran to its end and all of its output was read. Only then does the scan speak for
   * it: what it reported before and does not report now is no longer open there. When in doubt
   * it is false, and nothing is closed on a doubt.
   */
  ok: boolean;
  /** Why not, or what it left out. May be empty. */
  note: string;
  /**
   * Set with ok false when it could not check everything, and that is nobody's failure: a base
   * image behind a sign-in, a registry's limit, data not gathered yet. The scan is not failed for
   * it, its note is said as it is, and it still does not speak for its findings: nothing of its
   * kind is closed on a look that did not see everything.
   */
  partial?: boolean;
  seconds: number;
}

/** A scan's report: one repository at one commit. */
export interface ScanReport {
  v: 1;
  /** owner/name */
  repo: string;
  commit: string;
  /** ISO 8601 */
  startedAt: string;
  endedAt: string;
  /** The version of the vulnerability data the packages were matched against. Null: there was none, and no package was matched. */
  data: string | null;
  scanners: ScannerRun[];
  /** The kinds it looked for: a repository without a Dockerfile has no image to look at. */
  looked: FindingKind[];
  findings: ReportedFinding[];
  /** How many findings the worker left out because there were too many: the least severe. */
  leftOut: number;
  /** The base images it came to, read or not (images.ts). Left out by a worker that reads none. */
  images?: ImageRead[];
  /** Each read image's CVEs that were counted and not listed (images.ts): read, never kept. */
  unlisted?: ImageUnlisted[];
}

export const MAX_SCANNERS = 20;
/** The most a scan's report and its inventory may weigh, in bytes. */
export const MAX_REPORT_BYTES = 8_000_000;
export const MAX_INVENTORY_BYTES = 16_000_000;
export const MAX_INVENTORY_PACKAGES = 100_000;

function wholeNumber(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function fraction(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

/** The entries of a list that read as something, each once, at most `max` of them. */
function listOf<T>(value: unknown, max: number, read: (entry: unknown) => T | null, keyOf: (entry: T) => string): T[] {
  if (!Array.isArray(value)) return [];
  const seen = new Map<string, T>();
  for (const entry of value.slice(0, max * 4)) {
    const one = read(entry);
    if (one !== null && !seen.has(keyOf(one))) seen.set(keyOf(one), one);
    if (seen.size >= max) break;
  }
  return [...seen.values()];
}

const cweId = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const text = raw.trim().toUpperCase();
  return /^CWE-\d{1,6}$/.test(text) ? text : null;
};

const cwesOf = (value: unknown): string[] => listOf(value, KEPT_LIMITS.cwes, cweId, (id) => id).sort();

const isKind = (value: unknown): value is FindingKind => (FINDING_KINDS as readonly unknown[]).includes(value);
const isSeverity = (value: unknown): value is Severity => (SEVERITIES as readonly unknown[]).includes(value);

function readLines(value: unknown): EvidenceLine[] | null {
  if (!Array.isArray(value)) return null;
  const lines: EvidenceLine[] = [];
  for (const entry of value.slice(0, KEPT_LIMITS.lines)) {
    const n = isRecord(entry) ? wholeNumber(entry.n, 0, 100_000_000) : null;
    if (!isRecord(entry) || n === null) return null;
    lines.push({ n, text: cleanCodeLine(entry.text, KEPT_LIMITS.line), hit: entry.hit === true });
  }
  return lines.length > 0 ? lines : null;
}

/**
 * A place, checked. A secret's place keeps where it is and nothing of what is there: no note
 * and no lines, whatever the worker sends. A sentence when it has no usable path.
 */
export function readPlace(value: unknown, kind: FindingKind): KeptPlace | string {
  if (!isRecord(value)) return "it has no place";
  const path = repoPath(value.path, KEPT_LIMITS.path);
  if (path === null) return "its place has no usable path";
  const secret = kind === "secret";
  return {
    path,
    line: wholeNumber(value.line, 1, 100_000_000),
    commit: typeof value.commit === "string" && SCAN_COMMIT.test(value.commit) ? value.commit : null,
    note: secret ? null : cleanLine(value.note, KEPT_LIMITS.note) || null,
    lines: secret ? null : readLines(value.lines),
  };
}

function readCvss(value: unknown): Cvss | null {
  if (!isRecord(value)) return null;
  const score = fraction(value.score, 10);
  const vector = cleanName(value.vector, KEPT_LIMITS.title);
  const by = cleanName(value.by, 40);
  if (score === null || vector === null || by === null) return null;
  if (value.version !== "2.0" && value.version !== "3.0" && value.version !== "3.1" && value.version !== "4.0") return null;
  return { score, vector, version: value.version, by: by.toLowerCase() };
}

function readExploited(value: unknown): Exploited | false | null {
  if (value === false) return false;
  if (!isRecord(value)) return null;
  return { since: isoDay(value.since), ransomware: value.ransomware === true };
}

function readEpss(value: unknown): Epss | null {
  if (!isRecord(value)) return null;
  const score = fraction(value.score, 1);
  const percentile = fraction(value.percentile, 1);
  return score === null || percentile === null ? null : { score, percentile };
}

/** A vulnerability as a source describes it, in one spelling. A sentence when it names no package or no id. */
export function readVulnerability(value: unknown): Vulnerability | string {
  if (!isRecord(value)) return "it is not a vulnerability";
  const ids = orderIds(
    [value.id, value.cve, ...(Array.isArray(value.aliases) ? value.aliases.slice(0, 100) : [])].filter(
      (id): id is string => typeof id === "string",
    ),
  );
  const id = ids[0];
  if (id === undefined) return "its vulnerability has no id";
  const pack = isRecord(value.package) ? value.package : null;
  const ecosystem = pack ? cleanLine(pack.ecosystem, KEPT_LIMITS.name) : "";
  const name = pack ? cleanName(pack.name, KEPT_LIMITS.packageName) : null;
  if (ecosystem === "" || name === null) return "its vulnerability names no package";
  const scores = Array.isArray(value.cvss) ? value.cvss : [value.cvss];
  return {
    id,
    cve: ids.find(isCveId) ?? null,
    aliases: ids.slice(1, 1 + KEPT_LIMITS.aliases),
    cvss: bestCvss(listOf(scores, 8, readCvss, (score) => `${score.by} ${score.version}`)),
    // Only a CVE can be on the list.
    exploited: ids.some(isCveId) ? readExploited(value.exploited) : null,
    epss: readEpss(value.epss),
    package: { ecosystem: ecosystemName(ecosystem).slice(0, KEPT_LIMITS.name), name },
    versions: listOf(value.versions, KEPT_LIMITS.versions, (version) => cleanName(version, KEPT_LIMITS.name), (version) => version).sort(),
    fixedIn: cleanName(value.fixedIn, KEPT_LIMITS.name),
    cwes: cwesOf(value.cwes),
    published: isoTime(value.published),
    modified: isoTime(value.modified),
    references: listOf(value.references, KEPT_LIMITS.references, (url) => httpsUrl(url), (url) => url),
  };
}

function readRule(value: unknown): Rule | null {
  if (!isRecord(value)) return null;
  const id = cleanName(value.id, KEPT_LIMITS.ruleId);
  if (id === null) return null;
  return { id, name: cleanLine(value.name, KEPT_LIMITS.title) || id, url: httpsUrl(value.url), cwes: cwesOf(value.cwes) };
}

/** The steps of a fix, checked. Null when there is no step with words in it. */
export function readFix(value: unknown): KeptFix | null {
  if (!isRecord(value) || !Array.isArray(value.steps)) return null;
  const steps: FixStep[] = [];
  for (const entry of value.steps.slice(0, KEPT_LIMITS.steps)) {
    const text = isRecord(entry) ? cleanText(entry.text, KEPT_LIMITS.step) : "";
    if (!isRecord(entry) || text === "") continue;
    steps.push({ text, command: cleanText(entry.command, KEPT_LIMITS.step) || null });
  }
  return steps.length > 0 ? { steps, by: value.by === "claude" ? "claude" : "source" } : null;
}

export function readSource(value: unknown): ReportedSource | string {
  if (!isRecord(value) || typeof value.key !== "string" || !SOURCE_KEY.test(value.key)) return "it names no source";
  return { key: value.key, ref: cleanLine(value.ref, KEPT_LIMITS.name) || null, url: httpsUrl(value.url) };
}

/**
 * One reported finding, checked and cleaned. A sentence when it cannot be one.
 *
 * A known vulnerability has its score's severity when it has a score, so the severity and the
 * score shown never disagree. A secret keeps nothing the scanner read from the file: its title
 * is its rule's name, it has no detail, and its place has no note and no lines.
 */
export function readReportedFinding(value: unknown): ReportedFinding | string {
  if (!isRecord(value)) return "it is not a finding";
  if (!isKind(value.kind)) return "it has no kind";
  if (!isSeverity(value.severity)) return "it has no severity";
  const kind = value.kind;
  const place = readPlace(value.place, kind);
  if (typeof place === "string") return place;
  const source = readSource(value.source);
  if (typeof source === "string") return source;

  const hasVulnerability = value.vulnerability !== null && value.vulnerability !== undefined;
  if (hasVulnerability && (kind === "code" || kind === "secret")) return `a ${kind} finding is not a package's vulnerability`;
  let vulnerability: Vulnerability | null = null;
  if (hasVulnerability) {
    const read = readVulnerability(value.vulnerability);
    if (typeof read === "string") return read;
    // A base image's packages are named by the image, which anybody may have built.
    vulnerability = kind === "image" ? safeImageVulnerability(read) : read;
  }
  const rule = vulnerability ? null : readRule(value.rule);
  if (kind === "dependency" && !vulnerability) return "a dependency finding names its vulnerability";
  if (!vulnerability && !rule) return "it names neither a vulnerability nor a rule";
  if (typeof value.anchor !== "string" || !ANCHOR.test(value.anchor)) return "its anchor is not usable";

  const secret = kind === "secret";
  let title = secret ? (rule?.name ?? "") : cleanLine(value.title, KEPT_LIMITS.title);
  if (title === "" && vulnerability) title = cleanLine(`${vulnerability.package.name}: ${vulnerability.id}`, KEPT_LIMITS.title);
  if (title === "") return "it has no title";

  return {
    kind,
    severity: vulnerability?.cvss ? severityOfScore(vulnerability.cvss.score) : value.severity,
    title,
    detail: secret ? "" : cleanText(value.detail, KEPT_LIMITS.text),
    why: secret ? null : cleanText(value.why, KEPT_LIMITS.text) || null,
    place,
    image: kind === "image" ? cleanName(value.image, KEPT_LIMITS.title) : null,
    vulnerability,
    rule,
    anchor: vulnerability ? "" : value.anchor,
    fix: readFix(value.fix),
    source,
    ...(kind === "image" && vulnerability
      ? {
          base: readKeptBase(value.base),
          alsoAt: (Array.isArray(value.alsoAt) ? value.alsoAt.slice(0, KEPT_LIMITS.places) : [])
            .map((one) => readPlace(one, kind))
            .filter((one): one is KeptPlace => typeof one !== "string"),
        }
      : {}),
  };
}

function readScanner(value: unknown): ScannerRun | null {
  if (!isRecord(value) || typeof value.key !== "string" || !SOURCE_KEY.test(value.key)) return null;
  // A worker cannot speak for GitHub.
  if (value.key === GITHUB_ALERTS) return null;
  return {
    key: value.key,
    version: cleanName(value.version, 60) ?? "",
    ok: value.ok === true,
    note: cleanLine(value.note, 300),
    ...(value.ok !== true && value.partial === true ? { partial: true } : {}),
    seconds: fraction(value.seconds, 86_400) ?? 0,
  };
}

/** A read report, and why any of its findings were refused. */
export interface ReadScanReport {
  report: ScanReport;
  /** One line for each finding that was refused, at most 20: its source and why. */
  refused: string[];
}

/**
 * A scan's report, checked and cleaned. A sentence when it is no report at all.
 *
 * A finding that cannot be read is left out, and its scanner then counts as not having ended
 * well: a finding that is not read is not seen, and what is not seen would otherwise be closed.
 * A finding from a source the report does not list as a scanner is refused the same way, and
 * then no scanner is spoken for.
 */
export function readScanReport(value: unknown): ReadScanReport | string {
  if (!isRecord(value) || value.v !== 1) return "it is not a scan report";
  if (typeof value.repo !== "string" || !SCAN_REPO.test(value.repo)) return "it names no repository";
  if (typeof value.commit !== "string" || !SCAN_COMMIT.test(value.commit)) return "it names no commit";
  const startedAt = isoTime(value.startedAt);
  const endedAt = isoTime(value.endedAt);
  if (startedAt === null || endedAt === null) return "it does not say when it ran";
  if (!Array.isArray(value.scanners) || value.scanners.length > MAX_SCANNERS) return "its scanners cannot be read";
  const scanners: ScannerRun[] = [];
  for (const entry of value.scanners) {
    const scanner = readScanner(entry);
    if (scanner === null) return "one of its scanners cannot be read";
    if (scanners.some((one) => one.key === scanner.key)) return `it lists ${scanner.key} twice`;
    scanners.push(scanner);
  }
  if (!Array.isArray(value.findings)) return "it has no list of findings";
  if (value.findings.length > MAX_FINDINGS) return "it has more findings than a scan may report";

  const findings: ReportedFinding[] = [];
  const refused: string[] = [];
  const doubt = (key: string | null, why: string) => {
    if (refused.length < 20) refused.push(`${key ?? "an unnamed source"}: ${why}`);
    const scanner = scanners.find((one) => one.key === key);
    if (scanner && scanner.ok) {
      scanner.ok = false;
      scanner.note = cleanLine(`${scanner.note} A finding of its could not be read.`, 300);
    }
    // A finding with no usable source could be anyone's: no scanner is spoken for.
    if (!scanner) for (const one of scanners) one.ok = false;
  };
  for (const entry of value.findings) {
    const finding = readReportedFinding(entry);
    const said = isRecord(entry) && isRecord(entry.source) && typeof entry.source.key === "string" ? entry.source.key : null;
    if (typeof finding === "string") {
      doubt(said !== null && SOURCE_KEY.test(said) ? said : null, finding);
      continue;
    }
    if (!scanners.some((one) => one.key === finding.source.key)) {
      doubt(null, `${finding.source.key} is not one of the report's scanners`);
      continue;
    }
    findings.push(finding);
  }
  return {
    report: {
      v: 1,
      repo: value.repo,
      commit: value.commit,
      startedAt,
      endedAt,
      data: cleanName(value.data, 40),
      scanners,
      looked: listOf(value.looked, FINDING_KINDS.length, (kind) => (isKind(kind) ? kind : null), (kind) => kind),
      findings,
      leftOut: wholeNumber(value.leftOut, 0, 10_000_000) ?? 0,
      images: readImageReads(value.images),
      unlisted: readImageUnlisted(value.unlisted),
    },
    refused,
  };
}

/** A package a repository uses, at the version it uses it. */
export interface InventoryPackage {
  /** As OSV names it (see ecosystemName). */
  ecosystem: string;
  name: string;
  version: string;
  /** The manifest or lockfile that names it, from the repository's root. */
  path: string;
  /** Whether the repository asks for it itself. Null when the file does not say. */
  direct: boolean | null;
  /** For a package of an image: the image, as the Dockerfile names it. */
  image: string | null;
}

/**
 * The packages a repository uses at one commit. It is kept so that a vulnerability published
 * tomorrow is found at the next look without the repository being cloned again: the new data
 * is matched against this.
 */
export interface Inventory {
  v: 1;
  /** owner/name */
  repo: string;
  commit: string;
  /** ISO 8601 */
  at: string;
  packages: InventoryPackage[];
}

/** An inventory, checked. `skipped` counts the entries that were no package. A sentence when it is no inventory. */
export function readInventory(value: unknown): { inventory: Inventory; skipped: number } | string {
  if (!isRecord(value) || value.v !== 1) return "it is not an inventory";
  if (typeof value.repo !== "string" || !SCAN_REPO.test(value.repo)) return "it names no repository";
  if (typeof value.commit !== "string" || !SCAN_COMMIT.test(value.commit)) return "it names no commit";
  const at = isoTime(value.at);
  if (at === null) return "it does not say when it was made";
  if (!Array.isArray(value.packages) || value.packages.length > MAX_INVENTORY_PACKAGES) return "its packages cannot be read";
  const packages: InventoryPackage[] = [];
  let skipped = 0;
  for (const entry of value.packages) {
    const ecosystem = isRecord(entry) ? cleanLine(entry.ecosystem, KEPT_LIMITS.name) : "";
    const name = isRecord(entry) ? cleanName(entry.name, KEPT_LIMITS.packageName) : null;
    const version = isRecord(entry) ? cleanName(entry.version, KEPT_LIMITS.name) : null;
    const path = isRecord(entry) ? repoPath(entry.path, KEPT_LIMITS.path) : null;
    if (!isRecord(entry) || ecosystem === "" || name === null || version === null || path === null) {
      skipped += 1;
      continue;
    }
    packages.push({
      ecosystem: ecosystemName(ecosystem).slice(0, KEPT_LIMITS.name),
      name,
      version,
      path,
      direct: typeof entry.direct === "boolean" ? entry.direct : null,
      image: cleanName(entry.image, KEPT_LIMITS.title),
    });
  }
  return { inventory: { v: 1, repo: value.repo, commit: value.commit, at, packages }, skipped };
}

/** What a worker says of something it uploaded: its size and its SHA-256, so exactly that is read. */
export interface Uploaded {
  bytes: number;
  /** In hex. */
  sha256: string;
}

export function readUploaded(value: unknown, maxBytes: number): Uploaded | null {
  if (!isRecord(value)) return null;
  const bytes = wholeNumber(value.bytes, 1, maxBytes);
  const sha256 = typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256) ? value.sha256 : null;
  return bytes === null || sha256 === null ? null : { bytes, sha256 };
}
