import { isRecord } from "./guards";
import { cleanLine, cleanName } from "./text";

/**
 * The base images a repository's Dockerfiles start from (`FROM`), read inside: what is in each
 * one is listed, and matched against Trivy's vulnerability data for Linux distributions.
 *
 * How it goes, in a scan (the worker's src/security/images/):
 * - Every `FROM` of every Dockerfile at the commit is read. An `ARG` in the name is resolved from
 *   its default; a stage named by an earlier stage, `scratch`, and a name that cannot be resolved
 *   are not read, and are said so.
 * - The runner asks the image's registry, with no credential, for the digest of the name as
 *   written (a tag moves; a digest never does), and downloads what it has not listed before. The
 *   scanners' user lists what is inside (Trivy, from the download on disk, with no network) and
 *   matches the list against the data (Trivy again, offline). A digest's list is kept in the
 *   bucket, so an image is downloaded once whatever the number of scans and repositories.
 * - A `FROM` pinned to a digest is also compared with today's build of its tag: a CVE the pinned
 *   build has and today's has not is fixed by moving the pin, and Autopilot can do that.
 *
 * Browser-safe.
 */

/** The source key of the base images, as a scanner (sources.ts). */
export const BASE_IMAGES = "base-images";
/** The source key of Trivy's vulnerability data for distributions' packages, as data (sources.ts). */
export const TRIVY_DB = "trivy-db";
/** The piece of the data that holds Trivy's database, as Trivy publishes it (a tar.gz of trivy.db and metadata.json). */
export const TRIVY_DB_PIECE = "trivy/db.tar.gz";

/**
 * The bounds of reading images in one scan. Each one, when it bites, is said on the image it
 * left out, and in the scan's note.
 */
export const IMAGE_LIMITS = {
  /** Different images one scan reads. A repository with more is rare; each costs a download the first time. */
  images: 10,
  /**
   * The most one image may weigh, compressed, as its registry says before anything is
   * downloaded: the worker's disk holds the download while it is listed. 2 GB takes in the
   * largest common bases (CUDA, full language images) and leaves room on a 20 GB task disk.
   */
  imageBytes: 2_000_000_000,
  /** One image, downloaded and listed and matched: what a 2 GB download takes on a slow day. */
  imageMs: 6 * 60_000,
  /** All images of a scan together, inside the scan's own 30 minutes and after the other scanners. */
  allMs: 12 * 60_000,
  /**
   * The most findings the base images may hand in, the most pressing first: a guard, which the
   * rule below (only what ships and has a fix) should almost never reach. A cut for size is said
   * as a partial ending, never a failure.
   */
  findings: 500,
  /** The CVEs of one image that are counted and not listed, named in the report so the control function can tell what is no longer counted from what is fixed. */
  unlisted: 5_000,
} as const;

/**
 * What of a base image is a finding (the rule for Security: a finding is something Autopilot
 * can fix). A CVE of a base image is listed only when both hold:
 * - the image ships: it is the base of a stage that can be the result of a build. A stage that a
 *   later one only takes files from (COPY --from, RUN --mount from=) is a build stage, and
 *   nothing of its packages ships. When in doubt, it ships;
 * - it has a fix: the distribution has a fixed version of the package, or today's build of a
 *   pinned tag no longer has it.
 * Everything else is counted on the image's line, by severity, and never listed. When a fix
 * appears, the next scan with fresh data lists it.
 */
export const IMAGES_RULE_SENTENCE =
  "A CVE in a base image is listed only when the image ships (not a build stage) and the CVE has a fix; every other CVE is counted on the image in Repositories, never listed.";

/**
 * What a finding in a base image knows of its base, for its page, its ticket and its fix.
 * Kept on the finding as the last scan saw it.
 */
export interface KeptBase {
  /** The image as the Dockerfile names it, without its digest: "node:22-bookworm-slim". */
  image: string;
  /** "linux/amd64" unless the FROM names another. */
  platform: string;
  /** The digest that was read: the pinned one, or the tag's when it is not pinned. sha256:… */
  digest: string;
  /** Whether the FROM pins a digest. */
  pinned: boolean;
  /**
   * Today's build of the tag, when the FROM is pinned and it is another build. Null: not pinned,
   * the same build, or it could not be read.
   */
  latest: string | null;
  /**
   * "move-pin": today's build of the tag no longer has this CVE, and moving the pin fixes it.
   * "upgrade": the distribution has fixed the package, and the base's newest build still has the
   * old one: upgrading the package in the Dockerfile fixes it.
   * "none": no fix is known (kept findings from before the rule; nothing new is listed so).
   */
  fix: "move-pin" | "upgrade" | "none";
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const PLATFORM = /^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9_]+)?$/;

export const isDigest = (value: unknown): value is string => typeof value === "string" && DIGEST.test(value);

export function readKeptBase(value: unknown): KeptBase | null {
  if (!isRecord(value)) return null;
  const image = cleanName(value.image, 300);
  if (!image || typeof value.platform !== "string" || !PLATFORM.test(value.platform) || !isDigest(value.digest)) return null;
  if (value.fix !== "move-pin" && value.fix !== "upgrade" && value.fix !== "none") return null;
  const latest = isDigest(value.latest) ? value.latest : null;
  if (value.fix === "move-pin" && latest === null) return null;
  return { image, platform: value.platform, digest: value.digest, pinned: value.pinned === true, latest, fix: value.fix };
}

/** Where a FROM names an image: the file, from the repository's root, and its line. */
export interface ImagePlace {
  path: string;
  line: number;
}

/** One base image a scan came to, read or not: the Repositories tab lists them. */
export interface ImageRead {
  /** As the Dockerfiles name it once ARGs are resolved, without a digest. */
  image: string;
  platform: string;
  /** Every FROM that names it, at most 10. */
  places: ImagePlace[];
  /** Whether what is inside was listed and matched. */
  read: boolean;
  /** Why it was not read, or what fell short, in plain words. Empty when there is nothing to say. */
  note: string;
  /** The digest read. Null when none was. */
  digest: string | null;
  /** Today's build of its tag, when the FROM is pinned and that is another build. */
  latest: string | null;
  /** How many findings it handed in: its CVEs that ship and have a fix. */
  found: number;
  /** Its other CVEs: counted here, never listed. */
  counted: number;
  /** Whether it is the base of a stage that ships. False: a build stage only, whose packages do not ship. */
  ships: boolean;
  /** Its CVEs by severity, listed or not. */
  severities: Record<"critical" | "high" | "medium" | "low" | "info", number>;
  /** Of its critical and high CVEs, how many have a fix. */
  severeFixed: number;
}

/** The CVEs of one image that were counted and not listed, as "<package> <id>": read by the control function, never kept. */
export interface ImageUnlisted {
  image: string;
  platform: string;
  cves: string[];
}

export function readImageUnlisted(value: unknown): ImageUnlisted[] {
  if (!Array.isArray(value)) return [];
  const out: ImageUnlisted[] = [];
  for (const entry of value.slice(0, MAX_IMAGES_SHOWN)) {
    if (!isRecord(entry) || !Array.isArray(entry.cves)) continue;
    const image = cleanName(entry.image, 300);
    if (!image || typeof entry.platform !== "string" || !PLATFORM.test(entry.platform)) continue;
    const cves = entry.cves.slice(0, IMAGE_LIMITS.unlisted).filter((one): one is string => typeof one === "string" && one.length <= 260 && /^\S+ \S+$/.test(one));
    out.push({ image, platform: entry.platform, cves });
  }
  return out;
}

/** How a finding of a base image is named among its image's unlisted CVEs. */
export const unlistedKey = (pkg: string, id: string): string => `${pkg} ${id.toUpperCase()}`;

export const MAX_IMAGES_SHOWN = 30;

const count = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : 0;

export function readImageRead(value: unknown): ImageRead | null {
  if (!isRecord(value)) return null;
  const image = cleanName(value.image, 300);
  if (!image || typeof value.platform !== "string" || !PLATFORM.test(value.platform)) return null;
  const places: ImagePlace[] = [];
  for (const entry of Array.isArray(value.places) ? value.places.slice(0, 10) : []) {
    if (!isRecord(entry)) continue;
    const path = cleanLine(entry.path, 300);
    const line = typeof entry.line === "number" && Number.isInteger(entry.line) && entry.line > 0 ? entry.line : null;
    if (path && line !== null && !path.split("/").includes("..")) places.push({ path, line });
  }
  return {
    image,
    platform: value.platform,
    places,
    read: value.read === true,
    note: cleanLine(value.note, 300),
    digest: isDigest(value.digest) ? value.digest : null,
    latest: isDigest(value.latest) ? value.latest : null,
    found: count(value.found),
    counted: count(value.counted),
    // A scan from before the rule says nothing of it: it ships, when in doubt.
    ships: value.ships !== false,
    severities: {
      critical: count(isRecord(value.severities) ? value.severities.critical : 0),
      high: count(isRecord(value.severities) ? value.severities.high : 0),
      medium: count(isRecord(value.severities) ? value.severities.medium : 0),
      low: count(isRecord(value.severities) ? value.severities.low : 0),
      info: count(isRecord(value.severities) ? value.severities.info : 0),
    },
    severeFixed: count(value.severeFixed),
  };
}

export function readImageReads(value: unknown): ImageRead[] {
  if (!Array.isArray(value)) return [];
  const out: ImageRead[] = [];
  for (const entry of value.slice(0, MAX_IMAGES_SHOWN)) {
    const one = readImageRead(entry);
    if (one && !out.some((other) => other.image === one.image && other.platform === one.platform)) out.push(one);
  }
  return out;
}

/** The most a digest's list of what is inside may weigh (Trivy's CycloneDX). */
export const MAX_IMAGE_LIST_BYTES = 32_000_000;

/** Where a build's list is kept, by the worker's key for it (listKey: SHA-256 of the digest a tag or pin names and the platform), shared by every repository whose base it is. */
export const imageListKey = (digest: string): string => `config/security/images/${digest.replace(":", "-")}.cdx.json`;

/**
 * What a scan says to /runs/security before it downloads any image: the digests it is about to
 * read. The answer names, for each digest whose list is kept, an address to download it from.
 */
export interface ImagesAsk {
  what: "images";
  digests: string[];
}

export interface ImagesAnswer {
  /** By digest: where its kept list is, good for a few minutes. A digest that is not here is not kept. */
  kept: Record<string, { url: string; bytes: number }>;
}

export function readImagesAsk(value: unknown): ImagesAsk | null {
  if (!isRecord(value) || value.what !== "images" || !Array.isArray(value.digests)) return null;
  const digests = [...new Set(value.digests.filter(isDigest))].slice(0, IMAGE_LIMITS.images * 2);
  return { what: "images", digests };
}

export function readImagesAnswer(value: unknown): ImagesAnswer {
  const kept: ImagesAnswer["kept"] = {};
  if (!isRecord(value) || !isRecord(value.kept)) return { kept };
  for (const [digest, entry] of Object.entries(value.kept)) {
    if (!isDigest(digest) || !isRecord(entry) || typeof entry.url !== "string" || !/^https?:\/\//.test(entry.url)) continue;
    const bytes = entry.bytes;
    if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_IMAGE_LIST_BYTES) continue;
    kept[digest] = { url: entry.url, bytes };
  }
  return { kept };
}

/**
 * What a base image says of its packages (their names, versions and its distribution) is
 * written by whoever built the image, and reaches tickets, pull requests and pages. It is held
 * to these characters and lengths before it is kept; anything else is not passed on: the name
 * reads UNREADABLE_NAME, a version is dropped, a distribution reads "unknown". Markdown, HTML and
 * mentions (`[x](…)`, `<script>`, `@someone`) cannot be spelled in them. Each is still shown in
 * a code span wherever text is written.
 */
export const IMAGE_PACKAGE_NAME = /^(?:@[A-Za-z0-9][\w.-]{0,60}\/)?[A-Za-z0-9][\w.+:~\/-]{0,199}$/;
export const IMAGE_PACKAGE_VERSION = /^[A-Za-z0-9][\w.+:~-]{0,99}$/;
export const IMAGE_ECOSYSTEM = /^[A-Za-z0-9][\w.+:~-]{0,59}$/;
export const UNREADABLE_NAME = "unreadable-name";

export function safeImageVulnerability<T extends { package: { ecosystem: string; name: string }; versions: string[]; fixedIn: string | null }>(found: T): T {
  return {
    ...found,
    package: {
      ecosystem: IMAGE_ECOSYSTEM.test(found.package.ecosystem) ? found.package.ecosystem : "unknown",
      name: IMAGE_PACKAGE_NAME.test(found.package.name) ? found.package.name : UNREADABLE_NAME,
    },
    versions: found.versions.filter((one) => IMAGE_PACKAGE_VERSION.test(one)),
    fixedIn: found.fixedIn !== null && IMAGE_PACKAGE_VERSION.test(found.fixedIn) ? found.fixedIn : null,
  };
}

/**
 * The Dockerfile step that upgrades packages of a distribution in place, after the FROM. Null
 * when the distribution's tool is not one Autopilot names (the ticket then says it in words).
 */
export function upgradeStep(ecosystem: string, packages: readonly string[]): string | null {
  const family = ecosystem.split(":")[0]!.toLowerCase();
  const names = [...new Set(packages)].sort().join(" ");
  if (names === "") return null;
  if (family === "debian" || family === "ubuntu") return `RUN apt-get update && apt-get install -y --only-upgrade ${names} && rm -rf /var/lib/apt/lists/*`;
  if (family === "alpine" || family === "wolfi" || family === "chainguard") return `RUN apk upgrade --no-cache ${names}`;
  if (["redhat", "rocky", "alma", "centos", "fedora", "oracle", "amazon"].includes(family)) return `RUN dnf upgrade -y ${names} && dnf clean all`;
  return null;
}
