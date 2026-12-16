import { rm } from "node:fs/promises";
import path from "node:path";
import type { FindingKind } from "@autopilot/core";
import {
  BASE_IMAGES,
  IMAGE_LIMITS,
  SECURITY_SOURCES,
  MAX_FINDINGS,
  OSV,
  type ImageRead,
  type ImageUnlisted,
  severityRank,
  type Inventory,
  type InventoryPackage,
  type ReportedFinding,
  type ScannerRun,
} from "@autopilot/core/security";
import { localManifest } from "./data-files";
import { actionsOfTree, capPackages, packagesOfSbom } from "./inventory";
import { readBaseImages, type ImagesSupport } from "./images/read";
import { OsvMatcher } from "./osv";
import { opengrepErrors, readGitleaks, readOpengrep, readTrivyConfig, readZizmor, withEvidence, type Draft, type Parsed } from "./outputs";
import { cutOff, lastWords, readOut, runScanner, stopScanners, type ScanFolders, type ScannerHost } from "./scanner";
import {
  OPENGREP_RULES,
  OUT_FILES,
  OUT_MAX_BYTES,
  TRIVY_CONFIG_OFFLINE,
  TRIVY_FS_OFFLINE,
  pinOf,
  type ScannerPin,
} from "./scanners";

/**
 * One tree, scanned: every scanner that is on runs over it as the scanners' user, its packages
 * are listed, and the packages are matched against the vulnerability data.
 *
 * It is used twice, and knows nothing of either: by a scan of a repository (modes/scan.ts),
 * and by a coding run's check of its own change before the pull request (steps/pull-check.ts).
 * It reads no input, uploads nothing and calls nobody: a tree and the data go in, findings and
 * an inventory come out, as the shared package reads them (report.ts). The one thing it asks of
 * its caller, through `ready`, is to have the data's pieces for the ecosystems it found.
 *
 * What holds for every scanner here:
 * - it runs through runScanner and nothing else, with the switches that keep it offline: no
 *   scanner fetches rules or a database, and none sends anything out;
 * - one that is not among `sources` does not run, and is not listed in `scanners`;
 * - one that fails, or runs out of time, is listed with ok false and what went wrong: the
 *   control function then closes nothing that only it reported;
 * - a secret's value never leaves this file: it is hashed with the salt (secretHash) and
 *   dropped, and nothing of the line it stood on is kept.
 *
 * The packages are listed by Trivy's SBOM (which needs no database) and from the workflows'
 * actions, whatever sources are on: the inventory is kept for matching again when the data
 * changes. They are matched, in OSV's name, only while OSV is on; OSV is then listed among the
 * scanners with the data's version, ok only when every package was listed and matched.
 */

export interface TreeScan {
  /** owner/name: what each finding's place is in. */
  repo: string;
  commit: string;
  /** The keys of the sources that are on (sources.ts in the shared package). */
  sources: readonly string[];
  /** The version of the data in `folders.data`. Null: there is none, so packages are listed and none is matched. */
  data: string | null;
  /**
   * Called once the packages are listed, with the ecosystems they are in (as OSV names them),
   * before they are matched: the caller puts the data's pieces for them in `folders.data`, with
   * its manifest beside them, and answers the data's version, or null when there is none. Left
   * out, the data in the folder is taken as it is, at `data`.
   */
  ready?: (ecosystems: readonly string[]) => Promise<string | null>;
  /**
   * What reading the base images needs: the registries, Trivy's data, the kept lists. Left out,
   * the base images are not read (a pull request's check leaves them out: see pull-check.ts).
   */
  images?: ImagesSupport;
  /** Mixed into the hash of each secret's value. Hex. */
  salt: string;
  /** Everything has ended by this time (epoch milliseconds). */
  until: number;
}

export interface TreeScanned {
  /** Each scanner that ran, and how it ended. */
  scanners: ScannerRun[];
  /** The kinds of finding that were looked for with a scanner that ended well. */
  looked: FindingKind[];
  findings: ReportedFinding[];
  /** How many findings were left out for want of room. */
  leftOut: number;
  /** The packages found, for matching again when the data changes. Null when they could not be listed. */
  inventory: Inventory | null;
  /** The version of the data the packages were matched against. Null when none were. */
  data: string | null;
  /** The base images the Dockerfiles name, read or not. Null when they were not looked at. */
  images: ImageRead[] | null;
  /** Each read image's CVEs that were counted and not listed. */
  unlisted?: ImageUnlisted[];
  /** Why the scanners could not be cut off from the network, in a sentence (cutOff in scanner.ts). Unset when they were. */
  notCutOff?: string;
}

/** The kinds each source finds, in a scan. */
const KINDS: Readonly<Record<string, FindingKind[]>> = {
  gitleaks: ["secret"],
  trivy: ["image"],
  opengrep: ["code"],
  zizmor: ["workflow"],
  [OSV]: ["dependency", "workflow"],
  [BASE_IMAGES]: ["image"],
};

/**
 * The scanners, each one whose findings were cut for size ending partial: nobody's failure, said
 * in a line, and it does not speak for the look, so nothing of its kind is closed on it.
 */
export function partialForCut(scanners: readonly ScannerRun[], all: readonly ReportedFinding[], kept: readonly ReportedFinding[]): ScannerRun[] {
  const stays = new Set(kept);
  const cut = new Map<string, number>();
  for (const one of all) if (!stays.has(one)) cut.set(one.source.key, (cut.get(one.source.key) ?? 0) + 1);
  return scanners.map((run) => {
    const n = cut.get(run.key);
    if (!n || !run.ok) return run;
    const name = SECURITY_SOURCES.find((source) => source.key === run.key)?.name ?? run.key;
    return { ...run, ok: false, partial: true, note: `${n} findings of ${name} were left out: there were more than a scan hands in.` };
  });
}

/**
 * The scanners after a cut for size, and what the look can still say it looked for: made again
 * from the scanners as they ended, so a scan that cut a kind's findings does not prove that kind.
 */
export function afterCut(scanners: readonly ScannerRun[], all: readonly ReportedFinding[], kept: readonly ReportedFinding[]): { scanners: ScannerRun[]; looked: FindingKind[] } {
  const ended = partialForCut(scanners, all, kept);
  return { scanners: ended, looked: lookedBy(ended) };
}

/** The most of a report printed on standard output that is read. */
const OUT_STDOUT_BYTES = 32_000_000;
/** Time kept back at the end for the listing and the match. */
const MATCH_MS = 3 * 60_000;
/** No scanner gets more than this, however much time is left. */
const SCANNER_MS = 12 * 60_000;

interface Ran {
  run: ScannerRun;
  parsed: Parsed | null;
}

function seconds(host: ScannerHost, start: number): number {
  return Math.round((host.now() - start) / 100) / 10;
}

const failedRun = (pin: ScannerPin, note: string, sec: number): Ran => ({
  run: { key: pin.key, version: pin.version, ok: false, note, seconds: sec },
  parsed: null,
});

/**
 * Runs one scanner and reads its report. How it ended decides whether it speaks for the scan:
 * out of time, an exit status it never ends with when it worked, or a report that cannot be
 * read, and it does not. Its report, and what it printed on standard output, are never logged:
 * they hold what it found. When it did not end well, its last words are kept so a person can
 * see why (lastWords): the end of its standard error, which carries its diagnostics and no
 * findings, or the errors its report gives, with every credential's shape taken out.
 */
async function runOne(
  host: ScannerHost,
  folders: ScanFolders,
  pin: ScannerPin,
  outFile: string,
  args: readonly string[],
  options: {
    timeoutMs: number;
    okCodes: readonly number[];
    read: (text: string) => Parsed;
    empty?: number;
    stdout?: boolean;
    /** Why it failed, as its report says, when it leaves one even then (Opengrep's "errors"). */
    why?: (report: string) => string;
  },
): Promise<Ran> {
  const start = host.now();
  await rm(path.join(folders.out, outFile), { force: true });
  let ran;
  try {
    ran = await runScanner(host, folders, pin.command, args, { timeoutMs: options.timeoutMs, maxBytes: options.stdout ? OUT_STDOUT_BYTES : 64_000 });
  } catch {
    return failedRun(pin, "It could not be started.", seconds(host, start));
  }
  const failed = async (how: string): Promise<Ran> => {
    let fromReport = "";
    if (options.why && !options.stdout) {
      const report = await readOut(folders, outFile, OUT_MAX_BYTES);
      if (report !== null) fromReport = options.why(report.toString("utf8"));
    }
    await rm(path.join(folders.out, outFile), { force: true });
    const words = lastWords(host, [fromReport, ran.stderr].filter(Boolean).join("\n"));
    host.log.output(`${pin.command} ${how.replace(/^It /, "").replace(/\.$/, "")}; it said`, ran.stderr.trim() ? ran.stderr : fromReport || "(nothing)");
    return failedRun(pin, words ? `${how} It said: ${words}` : how, seconds(host, start));
  };
  if (ran.timedOut) return await failed("It ran out of time.");
  if (ran.code === options.empty) return { run: { key: pin.key, version: pin.version, ok: true, note: "There was nothing for it to read.", seconds: seconds(host, start) }, parsed: { drafts: [], ok: true, note: "", unread: 0 } };
  if (ran.code === null || !options.okCodes.includes(ran.code)) {
    return await failed(ran.code === null ? `It was ended by ${ran.signal ?? "a signal"}.` : `It failed with exit status ${ran.code}.`);
  }
  if (options.stdout && ran.truncated) return failedRun(pin, "Its report was larger than is read.", seconds(host, start));
  const bytes = options.stdout ? ran.raw : await readOut(folders, outFile, OUT_MAX_BYTES);
  // Nothing of a report outlives its reading: Gitleaks' holds the secrets themselves.
  await rm(path.join(folders.out, outFile), { force: true });
  if (bytes === null) return failedRun(pin, "It left no report that could be read.", seconds(host, start));
  const parsed = options.read(bytes.toString("utf8"));
  return { run: { key: pin.key, version: pin.version, ok: parsed.ok, note: parsed.note, seconds: seconds(host, start) }, parsed };
}

const timeFor = (host: ScannerHost, scan: TreeScan): number => Math.max(1_000, Math.min(SCANNER_MS, scan.until - host.now() - MATCH_MS));

/** The scanners, in the order they run: the quick ones first. */
async function runScanners(host: ScannerHost, folders: ScanFolders, scan: TreeScan): Promise<Ran[]> {
  const on = new Set(scan.sources);
  const tmp = path.join(folders.out, "tmp");
  const ran: Ran[] = [];
  if (on.has("gitleaks")) {
    ran.push(
      await runOne(
        host,
        folders,
        pinOf("gitleaks"),
        OUT_FILES.gitleaks,
        [
          "dir",
          ".",
          "--report-format",
          "json",
          "--report-path",
          path.join(folders.out, OUT_FILES.gitleaks),
          "--exit-code",
          "0",
          "--no-banner",
          "--no-color",
          "--log-level",
          "error",
          "--max-target-megabytes",
          "5",
        ],
        { timeoutMs: timeFor(host, scan), okCodes: [0], read: (text) => readGitleaks(text, folders.tree, scan.salt) },
      ),
    );
  }
  if (on.has("trivy")) {
    ran.push(
      await runOne(
        host,
        folders,
        pinOf("trivy"),
        OUT_FILES.trivyConfig,
        [
          "config",
          "--format",
          "json",
          "--output",
          path.join(folders.out, OUT_FILES.trivyConfig),
          "--misconfig-scanners",
          "dockerfile",
          "--cache-dir",
          path.join(tmp, "trivy"),
          ...TRIVY_CONFIG_OFFLINE,
          ".",
        ],
        { timeoutMs: timeFor(host, scan), okCodes: [0], read: (text) => readTrivyConfig(text, folders.tree) },
      ),
    );
  }
  if (on.has("zizmor")) {
    ran.push(
      await runOne(
        host,
        folders,
        pinOf("zizmor"),
        OUT_FILES.zizmor,
        ["--offline", "--format", "sarif", "."],
        // It prints its report. 3: no workflow was found to read.
        { timeoutMs: timeFor(host, scan), okCodes: [0], empty: 3, stdout: true, read: (text) => readZizmor(text, folders.tree) },
      ),
    );
  }
  if (on.has("opengrep")) {
    ran.push(
      await runOne(
        host,
        folders,
        pinOf("opengrep"),
        OUT_FILES.opengrep,
        [
          "scan",
          "--config",
          OPENGREP_RULES,
          "--json",
          "--json-output",
          path.join(folders.out, OUT_FILES.opengrep),
          // No --metrics or --disable-version-check: Opengrep 2.1.0 has no metrics option, and
          // refuses the command with exit status 2 at an option it does not know; it sends no
          // metrics and checks no version, so neither is needed (its Scan_CLI.ml). No --quiet:
          // it silences the error that says why it stopped too, and its findings go to the
          // report file, never to what it prints.
          "--timeout",
          "30",
          "--max-target-bytes",
          "2000000",
          ".",
        ],
        { timeoutMs: timeFor(host, scan), okCodes: [0, 1], read: (text) => readOpengrep(text, folders.tree), why: opengrepErrors },
      ),
    );
  }
  return ran;
}

/** The packages of the tree: Trivy's SBOM of its manifests and lockfiles, and its workflows' actions. Null when the SBOM failed. */
async function listPackages(host: ScannerHost, folders: ScanFolders, scan: TreeScan): Promise<{ packages: InventoryPackage[] | null; note: string }> {
  const pin = pinOf("trivy");
  const file = OUT_FILES.trivySbom;
  await rm(path.join(folders.out, file), { force: true });
  let ran;
  try {
    ran = await runScanner(
      host,
      folders,
      pin.command,
      ["fs", "--format", "cyclonedx", "--output", path.join(folders.out, file), "--cache-dir", path.join(folders.out, "tmp", "trivy"), ...TRIVY_FS_OFFLINE, "."],
      { timeoutMs: Math.max(1_000, Math.min(SCANNER_MS, scan.until - host.now() - 60_000)), maxBytes: 64_000 },
    );
  } catch {
    return { packages: null, note: "The packages could not be listed: Trivy could not be started." };
  }
  if (ran.timedOut) return { packages: null, note: "The packages could not be listed: Trivy ran out of time." };
  if (ran.code !== 0) return { packages: null, note: `The packages could not be listed: Trivy failed with exit status ${ran.code ?? "none"}.` };
  const bytes = await readOut(folders, file, OUT_MAX_BYTES);
  await rm(path.join(folders.out, file), { force: true });
  let listed = null;
  try {
    listed = bytes === null ? null : packagesOfSbom(JSON.parse(bytes.toString("utf8")));
  } catch {
    listed = null;
  }
  if (listed === null) return { packages: null, note: "The packages could not be listed: Trivy's SBOM could not be read." };
  const actions = await actionsOfTree(folders.tree);
  const note = listed.skipped > 0 ? `${listed.skipped} of the packages Trivy listed could not be read.` : "";
  return { packages: capPackages([...listed.packages, ...actions]), note };
}

/** The ecosystems of a list of packages, each once. */
export const ecosystemsOf = (packages: readonly InventoryPackage[]): string[] => [...new Set(packages.map((pack) => pack.ecosystem.split(":")[0]!))].sort();

/**
 * Matches an inventory against the data in a folder, as OSV. Used by a scan, and again by a
 * scan whose data was gathered anew while it ran: the scanners are not run again for that.
 */
export async function matchInventory(
  dataDir: string,
  version: string | null,
  inventory: Inventory | null,
  listNote = "",
): Promise<{ run: ScannerRun; findings: ReportedFinding[]; data: string | null }> {
  const start = Date.now();
  const run = (ok: boolean, note: string): ScannerRun => ({
    key: OSV,
    version: version ?? "",
    ok,
    note: [listNote, note].filter(Boolean).join(" ").slice(0, 300),
    seconds: Math.round((Date.now() - start) / 100) / 10,
  });
  if (inventory === null) return { run: run(false, ""), findings: [], data: null };
  if (version === null) return { run: run(false, "No vulnerability data has been gathered yet, so no package was matched."), findings: [], data: null };
  const manifest = await localManifest(dataDir);
  if (manifest === null || manifest.version !== version) {
    return { run: run(false, "The vulnerability data could not be read."), findings: [], data: null };
  }
  const matcher = new OsvMatcher(dataDir, manifest);
  await matcher.prepare(inventory.packages);
  const matched = matcher.match(inventory.packages);
  return { run: run(listNote === "" && matched.ok, matched.note), findings: matched.findings, data: version };
}

/** The most pressing first: by severity, then known exploited, then by score. */
export function byPressing(a: ReportedFinding, b: ReportedFinding): number {
  const rank = severityRank(a.severity) - severityRank(b.severity);
  if (rank !== 0) return rank;
  const exploited = Number(Boolean(b.vulnerability?.exploited)) - Number(Boolean(a.vulnerability?.exploited));
  if (exploited !== 0) return exploited;
  return (b.vulnerability?.cvss?.score ?? 0) - (a.vulnerability?.cvss?.score ?? 0);
}

/** At most `max` findings, the most pressing, and how many were left out. */
export function capFindings(findings: readonly ReportedFinding[], max = MAX_FINDINGS): { findings: ReportedFinding[]; leftOut: number } {
  if (findings.length <= max) return { findings: [...findings], leftOut: 0 };
  const sorted = [...findings].sort(byPressing);
  return { findings: sorted.slice(0, max), leftOut: sorted.length - max };
}

/** The kinds looked for by the scanners that ended well. */
export function lookedBy(scanners: readonly ScannerRun[]): FindingKind[] {
  const kinds = new Set<FindingKind>();
  for (const scanner of scanners) if (scanner.ok) for (const kind of KINDS[scanner.key] ?? []) kinds.add(kind);
  return [...kinds];
}

export async function scanTree(given: ScannerHost, folders: ScanFolders, scan: TreeScan): Promise<TreeScanned> {
  // Asked once, before the first scanner: from here on every scanner starts through the launcher, where there is one.
  const { host, notCutOff } = await cutOff(given);
  try {
    const ran = await runScanners(host, folders, scan);
    const drafts: Draft[] = ran.flatMap((one) => one.parsed?.drafts ?? []);

    const listed = await listPackages(host, folders, scan);
    const inventory: Inventory | null =
      listed.packages === null ? null : { v: 1, repo: scan.repo, commit: scan.commit, at: new Date(host.now()).toISOString(), packages: listed.packages };

    const scanners = ran.map((one) => one.run);
    let matched: ReportedFinding[] = [];
    let data: string | null = null;
    if (scan.sources.includes(OSV)) {
      let version = scan.data;
      if (scan.ready && inventory !== null) {
        try {
          version = await scan.ready(ecosystemsOf(inventory.packages));
        } catch (error) {
          host.log.step(`The vulnerability data could not be had: ${host.log.cleanTail(error instanceof Error ? error.message : String(error), 300)}`);
          version = null;
        }
      }
      const match = await matchInventory(folders.data, version, inventory, listed.note);
      if (version !== null && inventory !== null && match.data === null && !match.run.note) match.run.note = "The vulnerability data could not be read.";
      scanners.push(match.run);
      matched = match.findings;
      data = match.data;
    }

    // The base images last: they download, and whatever time is left is theirs.
    let images: ImageRead[] | null = null;
    let imageFindings: ReportedFinding[] = [];
    let imagesLeftOut = 0;
    let unlisted: ImageUnlisted[] = [];
    if (scan.sources.includes(BASE_IMAGES) && scan.images) {
      const start = host.now();
      const read = await readBaseImages(host, folders, scan.images, scan.until - 60_000);
      const pin = pinOf("trivy");
      scanners.push({ key: BASE_IMAGES, version: pin.version, ok: read.ok, note: read.note, ...(read.partial ? { partial: true } : {}), seconds: seconds(host, start) });
      images = read.images;
      imageFindings = read.findings;
      imagesLeftOut = read.leftOut;
      unlisted = read.unlisted;
    }

    // The base images take at most IMAGE_LIMITS.findings (500) of the report's MAX_FINDINGS (5,000),
    // each CVE of a base once whatever the number of FROMs naming it; the rest, at least 4,500,
    // is the other scanners'. So the base images can never take more than a tenth of the report.
    const found = [...(await withEvidence(folders.tree, drafts)), ...matched];
    const capped = capFindings(found, MAX_FINDINGS - Math.min(imageFindings.length, IMAGE_LIMITS.findings));
    // A scanner whose findings were cut for size did not hand in all it saw: it ends partial (nobody's
    // failure, said in a line), so nothing of its kind is closed on this look.
    return {
      ...(capped.leftOut > 0 ? afterCut(scanners, found, capped.findings) : { scanners, looked: lookedBy(scanners) }),
      findings: [...capped.findings, ...imageFindings],
      leftOut: capped.leftOut + imagesLeftOut,
      inventory,
      data,
      images,
      unlisted,
      ...(notCutOff ? { notCutOff } : {}),
    };
  } finally {
    await stopScanners(host);
  }
}
