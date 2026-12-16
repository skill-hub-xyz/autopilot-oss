import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Severity } from "@autopilot/core";
import {
  BASE_IMAGES,
  IMAGE_ECOSYSTEM,
  IMAGE_LIMITS,
  IMAGE_PACKAGE_NAME,
  IMAGE_PACKAGE_VERSION,
  KEPT_LIMITS,
  UNREADABLE_NAME,
  unlistedKey,
  upgradeStep,
  type ImageUnlisted,
  MAX_IMAGE_LIST_BYTES,
  bestCvss,
  cleanCodeLine,
  cleanCommand,
  isCveId,
  type CveRecord,
  type Cvss,
  type ImageRead,
  type ImagesAnswer,
  type KeptBase,
  type ReportedFinding,
} from "@autopilot/core/security";
import { isRecord } from "@autopilot/core";
import { cvssOfVector } from "../cvss";
import { localManifest } from "../data-files";
import { kevListRead, readCveIndex } from "../osv";
import { readOut, runScanner, stopScanners, type ScanFolders, type ScannerHost } from "../scanner";
import { TRIVY_FS_OFFLINE, pinOf } from "../scanners";
import { treeLines } from "../tree-files";
import { fromsOfTree, type FromLine, type ImageRef } from "./from";
import { Registry, RegistryRefused, downloadLayout, type RegistryFetch } from "./registry";

/**
 * The base images of one tree, read: every FROM's image resolved to the build its tag or pin
 * names, what is inside listed once per build and kept, and the list matched against Trivy's
 * data for distributions, offline.
 *
 * Who does what:
 * - The runner asks the registries and downloads, with no credential (registry.ts), into a
 *   folder the scanners' user can read and not change.
 * - The scanners' user runs Trivy twice, never with a network to reach: once to list what is in
 *   a build it has not listed before (from the download on disk), once to match a list against
 *   the data. Its database is the one the gathering task kept, unpacked into its own folder.
 * - The runner reads what Trivy wrote as data and makes the findings: one per CVE per package
 *   per base image, placed at every FROM that names the base.
 */

/** What the scan gives the base images: the network, the data, and the kept lists. */
export interface ImagesSupport {
  /** How the runner asks registries. */
  fetch: RegistryFetch;
  /**
   * Puts Trivy's database (and the CVE index) in the scan's data folder and says where the
   * database's tar.gz is. Null when there is none: the gathering has not kept one, or it is off.
   */
  trivyDb(): Promise<string | null>;
  /** The lists already kept, by the digests asked for. */
  kept(digests: readonly string[]): Promise<ImagesAnswer["kept"]>;
  /** Downloads a kept list into a file. False when it could not be had. */
  fetchKept(url: string, file: string, bytes: number): Promise<boolean>;
  /** Keeps a list just made, by its digest. Never throws: a list not kept is made again next time. */
  keep(digest: string, bytes: Buffer): Promise<void>;
}

export interface ImagesRead {
  ok: boolean;
  /**
   * With ok false: every image not read was left out through nobody's failure (a sign-in, a
   * registry's limit, too large, out of time, not a public address, the data not gathered yet).
   * The scan is not failed for it; see ScannerRun.partial.
   */
  partial: boolean;
  note: string;
  images: ImageRead[];
  findings: ReportedFinding[];
  /** Findings left out by IMAGE_LIMITS.findings. */
  leftOut: number;
  /** Each read image's CVEs that were counted and not listed. */
  unlisted: ImageUnlisted[];
}

/**
 * Why an image was not read when that is Autopilot's own failure: Trivy crashed, or wrote what
 * cannot be read. Every other reason (a plain string) is nobody's failure.
 */
export class OurFault {
  constructor(readonly note: string) {}
}
const noteOf = (why: string | OurFault): string => (typeof why === "string" ? why : why.note);

/** One vulnerability of one package, as Trivy's JSON gives it. */
export interface TrivyVuln {
  id: string;
  pkg: string;
  installed: string;
  fixed: string | null;
  /** fixed, affected, will_not_fix, fix_deferred, end_of_life, under_investigation… */
  status: string;
  severity: Severity;
  title: string;
  description: string;
  url: string | null;
  references: string[];
  vectors: { vector: string; by: string }[];
  cwes: string[];
  published: string | null;
  modified: string | null;
  /** As the findings name it: "Debian:12.5", "Alpine:3.19.1", "npm". */
  ecosystem: string;
  /**
   * Whether it is one of the distribution's own packages (Trivy's class os-pkgs). Only those are
   * fixed by an upgrade step with the distribution's tool; a language package inside the image
   * (npm, PyPI, Go…) is not.
   */
  distro: boolean;
}

const LANG_ECOSYSTEMS: Readonly<Record<string, string>> = {
  "node-pkg": "npm",
  npm: "npm",
  "python-pkg": "PyPI",
  pip: "PyPI",
  gobinary: "Go",
  gomod: "Go",
  jar: "Maven",
  pom: "Maven",
  gemspec: "RubyGems",
  bundler: "RubyGems",
  "rust-binary": "crates.io",
  cargo: "crates.io",
  composer: "Packagist",
  nuget: "NuGet",
  "dotnet-core": "NuGet",
};

const SEVERITY_WORD: Readonly<Record<string, Severity>> = { CRITICAL: "critical", HIGH: "high", MEDIUM: "medium", LOW: "low", UNKNOWN: "info" };
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const capital = (word: string): string => (word ? `${word[0]!.toUpperCase()}${word.slice(1)}` : word);

/** Trivy's JSON report of a list matched against its data. Null when it is not one. */
const VENDOR_WORD: readonly Severity[] = ["info", "low", "medium", "high", "critical"];
/** What the distribution says it will not fix: it never reads above low, whatever NVD scores it. */
const NOT_FIXING = new Set(["will_not_fix", "end_of_life"]);

/**
 * The severity of a CVE in a distribution's package, as the distribution rates it: Trivy's
 * VendorSeverity for the image's distribution (Debian's "unimportant" is 1, low), else its
 * Severity, which for a distribution's package is the distribution's own when it gives one, else
 * NVD's. A CVE the distribution will not fix reads low at most.
 */
function distroSeverity(one: Record<string, unknown>, family: string): Severity {
  const vendor = isRecord(one.VendorSeverity) ? one.VendorSeverity[family] : undefined;
  const rated = typeof vendor === "number" && Number.isInteger(vendor) && vendor >= 0 && vendor <= 4 ? VENDOR_WORD[vendor]! : (SEVERITY_WORD[str(one.Severity).toUpperCase()] ?? "medium");
  return NOT_FIXING.has(str(one.Status)) && (rated === "critical" || rated === "high" || rated === "medium") ? "low" : rated;
}

export function readTrivyVulns(text: string): TrivyVuln[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const os = isRecord(raw.Metadata) && isRecord(raw.Metadata.OS) ? raw.Metadata.OS : null;
  const osName = os ? `${capital(str(os.Family))}:${str(os.Name)}` : "";
  const out: TrivyVuln[] = [];
  for (const result of Array.isArray(raw.Results) ? raw.Results : []) {
    if (!isRecord(result)) continue;
    const distro = str(result.Class) === "os-pkgs";
    const ecosystem = distro ? osName || capital(str(result.Type)) : (LANG_ECOSYSTEMS[str(result.Type)] ?? str(result.Type));
    for (const one of Array.isArray(result.Vulnerabilities) ? result.Vulnerabilities : []) {
      if (!isRecord(one) || !str(one.VulnerabilityID) || !str(one.PkgName)) continue;
      const vectors: TrivyVuln["vectors"] = [];
      if (isRecord(one.CVSS)) {
        for (const [by, scores] of Object.entries(one.CVSS)) {
          if (!isRecord(scores)) continue;
          for (const key of ["V40Vector", "V3Vector", "V2Vector"]) if (str(scores[key])) vectors.push({ vector: str(scores[key]), by });
        }
      }
      // The package's name and version, and the distribution, are the image's words: held to
      // safe characters here and again where the control function reads the report (images.ts).
      const pkg = str(one.PkgName);
      const installed = str(one.InstalledVersion);
      const fixed = str(one.FixedVersion);
      out.push({
        id: str(one.VulnerabilityID),
        pkg: IMAGE_PACKAGE_NAME.test(pkg) ? pkg : UNREADABLE_NAME,
        installed: IMAGE_PACKAGE_VERSION.test(installed) ? installed : "",
        fixed: IMAGE_PACKAGE_VERSION.test(fixed) ? fixed : null,
        status: str(one.Status) || (str(one.FixedVersion) ? "fixed" : "affected"),
        severity: distroSeverity(one, os ? str(os.Family).toLowerCase() : ""),
        title: str(one.Title),
        description: str(one.Description),
        url: /^https:\/\//.test(str(one.PrimaryURL)) ? str(one.PrimaryURL) : null,
        references: (Array.isArray(one.References) ? one.References : []).filter((ref): ref is string => typeof ref === "string" && ref.startsWith("https://")),
        vectors,
        cwes: (Array.isArray(one.CweIDs) ? one.CweIDs : []).filter((cwe): cwe is string => typeof cwe === "string" && /^CWE-\d+$/.test(cwe)),
        published: str(one.PublishedDate) || null,
        modified: str(one.LastModifiedDate) || null,
        ecosystem: IMAGE_ECOSYSTEM.test(ecosystem) ? ecosystem : "unknown",
        distro,
      });
    }
  }
  return out;
}

/** One base image as the tree names it: every FROM of it, and what came of reading it. */
interface Base {
  ref: ImageRef;
  platform: string;
  places: FromLine[];
  read: ImageRead;
  /** Its CVEs that were counted and not listed, as unlistedKey names them. */
  unlisted: string[];
}

const NO_COUNTS = (): ImageRead["severities"] => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0 });

const vulnKey = (vuln: Pick<TrivyVuln, "pkg" | "id">): string => `${vuln.pkg}\u0000${vuln.id.toUpperCase()}`;

/** The FROM line with its pin moved: the digest after "@" replaced by today's build's. */
export function movedPin(text: string, from: string, to: string): string {
  return text.includes(from) ? text.split(from).join(to) : text;
}

const shortDigest = (digest: string): string => digest.replace(/^sha256:/, "").slice(0, 12);

/** Where the FROMs are, in words: "Dockerfile line 1 and api/Dockerfile line 3". */
function whereIn(places: readonly FromLine[]): string {
  const said = places.slice(0, 4).map((one) => `${one.path} line ${one.line}`);
  const more = places.length - said.length;
  const list = said.length <= 1 ? (said[0] ?? "") : `${said.slice(0, -1).join(", ")} and ${said.at(-1)}`;
  return more > 0 ? `${list} and ${more} more` : list;
}


/** The finding of one CVE in one package of one base. Not listed when it has no fix in the base and is below the line. */
function findingOf(base: Base, vuln: TrivyVuln, baseFacts: KeptBase, cves: ReadonlyMap<string, CveRecord>, listRead: boolean, lines: ReadonlyMap<string, string[] | null>): ReportedFinding {
  const cveIds = [vuln.id.toUpperCase()].filter(isCveId);
  const known = cveIds.map((id) => cves.get(id)).filter((one): one is CveRecord => one !== undefined);
  const scores: Cvss[] = [
    ...known.flatMap((one) => (Array.isArray(one.cvss) ? one.cvss : [])),
    ...vuln.vectors.map((one) => cvssOfVector(one.vector, one.by)).filter((one): one is Cvss => one !== null),
  ];
  const best = bestCvss(scores);
  const onList = known.find((one) => one.exploited !== null)?.exploited ?? null;
  const epss = known.find((one) => one.epss !== null)?.epss ?? null;
  const first = base.places[0]!;
  const upgrade = upgradeStep(vuln.ecosystem, [vuln.pkg]);
  const fix =
    baseFacts.fix === "move-pin" && baseFacts.latest
      ? {
          steps: [
            {
              text: `Move the pin of ${base.read.image} in ${whereIn(base.places)} from ${shortDigest(baseFacts.digest)} to today's build of the same tag, ${shortDigest(baseFacts.latest)}, which no longer has ${vuln.id}.`,
              command: cleanCommand(movedPin(first.text, baseFacts.digest, baseFacts.latest), KEPT_LIMITS.step),
            },
            { text: "Change nothing else: the tag stays the same, and the next scan shows the CVE fixed.", command: null },
          ],
          by: "source" as const,
        }
      : {
          steps: [
            {
              text: `${vuln.ecosystem} has fixed ${vuln.pkg} in ${vuln.fixed ?? "a newer version"}, and the newest build of ${base.read.image} still has ${vuln.installed || "an older one"}. Right after the FROM in ${whereIn(base.places)}, upgrade the package:`,
              command: upgrade ? cleanCommand(upgrade, KEPT_LIMITS.step) : null,
            },
            { text: "Or move to a newer tag of the same base whose build carries the fix. The next scan shows the CVE fixed.", command: null },
          ],
          by: "source" as const,
        };
  return {
    kind: "image",
    // The distribution's own severity, as Trivy's data gives it for its packages (Debian's
    // "unimportant" reads low), not NVD's score for the CVE anywhere: the score stays beside it.
    severity: vuln.severity,
    title: `${vuln.pkg}: ${vuln.title || vuln.id}`.slice(0, KEPT_LIMITS.title),
    detail: vuln.description,
    why: null,
    place: { path: first.path, line: first.line, commit: null, note: `${vuln.pkg} ${vuln.installed}`.trim(), lines: evidenceAt(lines.get(first.path) ?? null, first.line) },
    alsoAt: base.places.slice(1, KEPT_LIMITS.places).map((one) => ({ path: one.path, line: one.line, commit: null, note: "", lines: evidenceAt(lines.get(one.path) ?? null, one.line) })),
    image: base.read.image,
    base: baseFacts,
    vulnerability: {
      id: vuln.id,
      cve: cveIds[0] ?? null,
      aliases: [],
      cvss: best,
      exploited: cveIds.length === 0 ? null : (onList ?? (listRead ? false : null)),
      epss,
      package: { ecosystem: vuln.ecosystem, name: vuln.pkg },
      versions: vuln.installed ? [vuln.installed] : [],
      fixedIn: vuln.fixed,
      cwes: [...new Set([...vuln.cwes, ...known.flatMap((one) => one.cwes ?? [])])],
      published: vuln.published,
      modified: vuln.modified,
      references: [...new Set([...(vuln.url ? [vuln.url] : []), ...vuln.references])].slice(0, KEPT_LIMITS.references),
    },
    rule: null,
    anchor: "",
    fix,
    source: { key: BASE_IMAGES, ref: vuln.id, url: vuln.url },
  };
}

/** The FROM line and a little around it, as a finding's evidence. */
function evidenceAt(lines: readonly string[] | null, at: number): ReportedFinding["place"]["lines"] {
  if (lines === null || at > lines.length) return null;
  const first = Math.max(1, at - 2);
  const last = Math.min(lines.length, at + 2);
  const out = [];
  for (let n = first; n <= last; n++) out.push({ n, text: cleanCodeLine(lines[n - 1] ?? "", KEPT_LIMITS.line), hit: n === at });
  return out;
}

/** The most pressing first: critical before high, then by score. */
const pressing = (a: ReportedFinding, b: ReportedFinding): number => {
  const order: Severity[] = ["critical", "high", "medium", "low", "info"];
  const rank = order.indexOf(a.severity) - order.indexOf(b.severity);
  return rank !== 0 ? rank : (b.vulnerability?.cvss?.score ?? 0) - (a.vulnerability?.cvss?.score ?? 0);
};

/**
 * Trivy's switches for reading an image from the disk, and for matching a list, with no network:
 * its data is the one given. `trivy sbom` has no checks to update, so it is not told to skip them
 * (an option it does not know ends it). Each is in 0.77's reference for that command.
 */
const TRIVY_IMAGE_OFFLINE = (cache: string) => ["--cache-dir", cache, ...TRIVY_FS_OFFLINE];
const TRIVY_SBOM_OFFLINE = (cache: string) => ["--cache-dir", cache, ...TRIVY_FS_OFFLINE.filter((flag) => flag !== "--skip-check-update")];

/**
 * Reads the base images of the tree. `until`: nothing runs past it. Never throws: whatever goes
 * wrong is said on the image, and the base images do not speak for the scan then.
 */
export async function readBaseImages(host: ScannerHost, folders: ScanFolders, support: ImagesSupport, until: number): Promise<ImagesRead> {
  const deadline = Math.min(until, host.now() + IMAGE_LIMITS.allMs);
  const froms = await fromsOfTree(folders.tree);
  const bases: Base[] = [];
  const notImages: ImageRead[] = [];
  for (const from of froms) {
    if (from.ref === null) {
      notImages.push({ image: from.text.replace(/^FROM\s+/i, "").slice(0, 200), platform: from.platform, places: [{ path: from.path, line: from.line }], read: false, note: from.notRead ?? "", digest: null, latest: null, found: 0, counted: 0, ships: from.ships, severities: NO_COUNTS(), severeFixed: 0 });
      continue;
    }
    const pinKey = from.ref.digest ?? "";
    const same = bases.find((one) => one.ref.shown === from.ref!.shown && one.platform === from.platform && (one.ref.digest ?? "") === pinKey);
    if (same) {
      same.places.push(from);
      same.read.places.push({ path: from.path, line: from.line });
      // A base ships when any FROM that names it starts a stage that ships.
      same.read.ships ||= from.ships;
      continue;
    }
    bases.push({
      ref: from.ref,
      platform: from.platform,
      places: [from],
      read: { image: from.ref.shown, platform: from.platform, places: [{ path: from.path, line: from.line }], read: false, note: "", digest: null, latest: null, found: 0, counted: 0, ships: from.ships, severities: NO_COUNTS(), severeFixed: 0 },
      unlisted: [],
    });
  }
  if (bases.length === 0) return { ok: true, partial: false, note: "", images: notImages.slice(0, 30), findings: [], leftOut: 0, unlisted: [] };

  const kept = bases.slice(0, IMAGE_LIMITS.images);
  for (const over of bases.slice(IMAGE_LIMITS.images)) over.read.note = `Not read: a scan reads at most ${IMAGE_LIMITS.images} different images.`;

  const db = await support.trivyDb().catch(() => null);
  if (db === null) {
    for (const base of kept) base.read.note = "Not read: Trivy's vulnerability data has not been gathered yet, or it is off in Settings.";
    return finish(bases, notImages, [], 0, { ok: false, partial: true }, "Base images were not checked yet: Trivy's data has not been gathered, or is off in Settings.");
  }
  // Trivy's database, unpacked by the scanners' user into its own folder: Trivy reads it there.
  const cache = path.join(folders.out, "tmp", "trivy-images");
  const unpacked = await runScanner(host, folders, "mkdir", ["-p", path.join(cache, "db")], { timeoutMs: 30_000 }).catch(() => null);
  const untar = unpacked?.code === 0 ? await runScanner(host, folders, "tar", ["-xzf", db, "-C", path.join(cache, "db")], { timeoutMs: 5 * 60_000 }).catch(() => null) : null;
  if (untar?.code !== 0) {
    for (const base of kept) base.read.note = "Not read: Trivy's vulnerability data could not be unpacked.";
    return finish(bases, notImages, [], 0, { ok: false, partial: false }, "Trivy's vulnerability data could not be unpacked, so no base image was matched.");
  }

  const manifest = await localManifest(folders.data);
  const listRead = manifest ? kevListRead(manifest) : false;
  const all: ReportedFinding[] = [];
  const lines = new Map<string, string[] | null>();
  for (const from of froms) if (!lines.has(from.path)) lines.set(from.path, await treeLines(folders.tree, from.path));

  // Each base: the build its tag or pin names, and today's build of its tag when it is pinned,
  // each listed once and matched. A tag on Docker Hub is resolved by HEAD, which it does not count;
  // on any other registry by its manifest, hashed. A build whose list is kept is never downloaded again.
  const vulnsOf = new Map<string, TrivyVuln[] | string | OurFault>();
  const resolved = new Map<Base, { pinned: string; latest: string | null } | string | OurFault>();
  const ours = new Set<Base>();
  for (const base of kept) {
    if (host.now() >= deadline) {
      resolved.set(base, `Not read: the scan's time for images ran out (${IMAGE_LIMITS.allMs / 60_000} minutes).`);
      continue;
    }
    const oneDeadline = Math.min(deadline, host.now() + IMAGE_LIMITS.imageMs);
    const registry = new Registry(base.ref, support.fetch, () => AbortSignal.timeout(Math.max(1_000, oneDeadline - host.now())));
    // A digest no bytes were hashed for is taken from Docker Hub only (registry.ts, head()).
    const digestOf = async (tag: string): Promise<string> =>
      (base.ref.registry === "docker.io" ? await registry.head(tag) : null) ?? (await registry.manifest(tag)).digest;
    try {
      const pinned = base.ref.digest ?? (await digestOf(base.ref.tag!));
      let latest: string | null = null;
      if (base.ref.digest && base.ref.tag) {
        latest = await digestOf(base.ref.tag).catch(() => null);
        if (latest === pinned) latest = null;
      }
      resolved.set(base, { pinned, latest });
      for (const top of [pinned, latest]) {
        if (top === null) continue;
        const key = listKey(top, base.platform);
        if (vulnsOf.has(key)) continue;
        vulnsOf.set(key, await listAndMatch(host, folders, support, registry, { top, platform: base.platform, key }, cache, oneDeadline));
      }
    } catch (error) {
      resolved.set(base, error instanceof RegistryRefused ? `Not read: ${error.message}` : new OurFault("Not read: it could not be read."));
    }
  }

  for (const base of kept) {
    const got = resolved.get(base);
    if (got === undefined) continue;
    if (typeof got === "string" || got instanceof OurFault) {
      base.read.note = noteOf(got);
      if (got instanceof OurFault) ours.add(base);
      continue;
    }
    const { pinned, latest } = got;
    base.read.digest = pinned;
    base.read.latest = latest;
    const vulns = vulnsOf.get(listKey(pinned, base.platform));
    if (vulns === undefined || !Array.isArray(vulns)) {
      base.read.note = `Not read: ${vulns === undefined ? "it could not be read." : noteOf(vulns)}`;
      if (vulns === undefined || vulns instanceof OurFault) ours.add(base);
      continue;
    }
    const todays = latest ? vulnsOf.get(listKey(latest, base.platform)) : undefined;
    const stillThere = Array.isArray(todays) ? new Set(todays.map(vulnKey)) : null;
    if (latest && !Array.isArray(todays)) base.read.note = "Today's build of its tag could not be read, so no fix by moving the pin is known.";
    const cves = await readCveIndex(folders.data, manifest ?? { v: 1, version: "", builtAt: "", runId: "", sources: [], pieces: [] }, new Set(vulns.map((one) => one.id.toUpperCase()).filter(isCveId)));
    const seen = new Set<string>();
    for (const vuln of vulns) {
      const key = vulnKey(vuln);
      if (seen.has(key)) continue;
      seen.add(key);
      // Its fix: moving a pin, or the distribution's fixed package the base does not carry yet. A
      // language package inside the image has no step a Dockerfile can add with the distribution's
      // tool: only a moved pin fixes it, else it is counted.
      const fix: KeptBase["fix"] = latest && stillThere && !stillThere.has(key) ? "move-pin" : vuln.distro && vuln.fixed !== null ? "upgrade" : "none";
      const severe = vuln.severity === "critical" || vuln.severity === "high";
      base.read.severities[vuln.severity] += 1;
      if (severe && fix !== "none") base.read.severeFixed += 1;
      // Listed only when the image ships and the CVE has a fix: everything else is counted on the image.
      if (!base.read.ships || fix === "none") {
        base.read.counted += 1;
        if (base.unlisted.length < IMAGE_LIMITS.unlisted) base.unlisted.push(unlistedKey(vuln.pkg, vuln.id));
        continue;
      }
      const facts: KeptBase = { image: base.read.image, platform: base.platform, digest: pinned, pinned: base.ref.digest !== null, latest, fix };
      base.read.found += 1;
      // One finding, at the first FROM that names the base, and every other one beside it.
      all.push(findingOf(base, vuln, facts, cves.records, listRead, lines));
    }
    base.read.read = true;
  }

  const listed = [...all].sort(pressing);
  const findings = listed.slice(0, IMAGE_LIMITS.findings);
  const leftOut = listed.length - findings.length;
  const unread = [...kept.filter((base) => !base.read.read), ...bases.slice(IMAGE_LIMITS.images)];
  const failed = unread.length;
  // An image with more CVEs than a report names: which of its kept findings are still there is
  // not known, so the base images do not speak for this look either.
  const unnamed = kept.filter((base) => base.read.counted > base.unlisted.length).length;
  // One unread image is said with its reason; more are counted, each saying why on Repositories.
  const reason = (base: Base): string => base.read.note.replace(/^Not read: /, "").replace(/\.$/, "");
  const note = [
    failed === 1 ? `1 of ${bases.length} base images was not read: ${reason(unread[0]!)}.` : "",
    failed > 1 ? `${failed} of ${bases.length} base images were not read; Repositories says why for each.` : "",
    leftOut > 0 ? `${leftOut} findings in base images were left out: they are at most ${IMAGE_LIMITS.findings} of a scan's.` : "",
    unnamed > 0 ? `${unnamed === 1 ? "1 base image has" : `${unnamed} base images have`} more CVEs than a scan names (${IMAGE_LIMITS.unlisted}), so no finding in a base image is closed on this scan.` : "",
  ].filter(Boolean).join(" ");
  // A cut for size, like an image nobody could read, is nobody's failure: the base images do not
  // speak for this look, so nothing of theirs is closed on it. A mix with Autopilot's own reasons reads as a failure.
  const complete = failed === 0 && leftOut === 0 && unnamed === 0;
  return finish(bases, notImages, findings, leftOut, { ok: complete, partial: !complete && ours.size === 0 }, note);
}

function finish(bases: readonly Base[], notImages: readonly ImageRead[], findings: ReportedFinding[], leftOut: number, ending: { ok: boolean; partial: boolean }, note: string): ImagesRead {
  return {
    ...ending,
    note,
    images: [...bases.map((one) => one.read), ...notImages].slice(0, 30),
    findings,
    leftOut,
    unlisted: bases.filter((one) => one.read.read).map((one) => ({ image: one.read.image, platform: one.platform, cves: one.unlisted })),
  };
}

/** What a list is kept by: one build (the digest a tag or pin names), for one platform. */
export function listKey(top: string, platform: string): string {
  return `sha256:${createHash("sha256").update(`${top}\n${platform}`).digest("hex")}`;
}

/** One build: its list (kept, or made from a download and kept), matched against the data. Its vulnerabilities, or why not. */
async function listAndMatch(
  host: ScannerHost,
  folders: ScanFolders,
  support: ImagesSupport,
  registry: Registry,
  build: { top: string; platform: string; key: string },
  cache: string,
  until: number,
): Promise<TrivyVuln[] | string | OurFault> {
  const hex = build.key.slice("sha256:".length);
  const listName = `image-${hex.slice(0, 32)}.cdx.json`;
  const left = () => Math.max(1_000, until - host.now());
  // A kept list is the runner's download, in the runner's folder: never written into the scanners'.
  const keptFile = path.join(folders.data, "image-lists", listName);
  const keptList = (await support.kept([build.key]).catch(() => ({}) as ImagesAnswer["kept"]))[build.key];
  let listFile = keptList && (await support.fetchKept(keptList.url, keptFile, keptList.bytes).catch(() => false)) ? keptFile : null;
  if (listFile === null) {
    // The download: the runner's, in a folder the scanners' user can read and not change.
    const layout = path.join(folders.data, "images", hex.slice(0, 32));
    try {
      const image = await registry.resolve(build.top, build.platform);
      if (image.bytes > IMAGE_LIMITS.imageBytes) {
        return `it weighs ${Math.round(image.bytes / 1_000_000)} MB, more than the ${IMAGE_LIMITS.imageBytes / 1_000_000_000} GB a scan downloads.`;
      }
      await rm(layout, { recursive: true, force: true });
      await mkdir(layout, { recursive: true, mode: 0o755 });
      await downloadLayout(registry, image, layout);
      // Only the packages: with CycloneDX and no scanner named, Trivy lists and matches nothing,
      // so it is given a cache of its own, without the database: the listing never needs it.
      const listed = await runScanner(
        host,
        folders,
        pinOf("trivy").command,
        ["image", "--input", layout, "--format", "cyclonedx", "--output", path.join(folders.out, listName), ...TRIVY_IMAGE_OFFLINE(path.join(cache, "list"))],
        { timeoutMs: left() },
      );
      // Nothing of the scanners' user outlives one image: nothing left running can write the next one's list.
      await stopScanners(host);
      if (listed.timedOut) return `listing it took longer than the ${IMAGE_LIMITS.imageMs / 60_000} minutes one image may take.`;
      if (listed.code !== 0) return new OurFault(`Trivy could not list what is in it (exit status ${listed.code ?? "none"}).`);
    } catch (error) {
      if (error instanceof RegistryRefused) return error.message;
      return "it could not be downloaded.";
    } finally {
      await rm(layout, { recursive: true, force: true }).catch(() => undefined);
    }
    const bytes = await readOut(folders, listName, MAX_IMAGE_LIST_BYTES);
    if (bytes === null) return new OurFault("Trivy's list of what is in it could not be read.");
    await support.keep(build.key, bytes).catch(() => undefined);
    listFile = path.join(folders.out, listName);
  }
  const vulnsName = `image-${hex.slice(0, 32)}.vulns.json`;
  try {
    const matched = await runScanner(
      host,
      folders,
      pinOf("trivy").command,
      ["sbom", listFile, "--format", "json", "--output", path.join(folders.out, vulnsName), "--scanners", "vuln", ...TRIVY_SBOM_OFFLINE(cache)],
      { timeoutMs: left() },
    );
    await stopScanners(host);
    if (matched.timedOut) return `matching it took longer than the ${IMAGE_LIMITS.imageMs / 60_000} minutes one image may take.`;
    if (matched.code !== 0) return new OurFault(`Trivy could not match it against the data (exit status ${matched.code ?? "none"}).`);
    const report = await readOut(folders, vulnsName, 256_000_000);
    const vulns = report === null ? null : readTrivyVulns(report.toString("utf8"));
    return vulns ?? new OurFault("Trivy's report of it could not be read.");
  } finally {
    await rm(path.join(folders.out, vulnsName), { force: true }).catch(() => undefined);
    await rm(listFile, { force: true }).catch(() => undefined);
  }
}
