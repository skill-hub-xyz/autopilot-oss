/**
 * Versions compared as each ecosystem orders them, and OSV's ranges read as its schema says
 * (https://ossf.github.io/osv-schema/#affectedranges-field). Enough to tell whether a version
 * found is affected and which version fixes it; a version that cannot be read is never said to
 * be affected by a range, only by OSV's own list of affected versions.
 */

/** -1, 0 or 1. Null when either cannot be read as a version. */
export type Compare = (a: string, b: string) => number | null;

const sign = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0);

interface Semver {
  core: number[];
  pre: string[];
}

function readSemver(raw: string): Semver | null {
  const text = raw.trim().replace(/^v/i, "").replace(/\+.*$/, "");
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(text);
  if (!match) return null;
  const core = [match[1], match[2], match[3], match[4]].map((part) => (part === undefined ? 0 : Number(part)));
  return { core, pre: match[5] ? match[5].split(".") : [] };
}

/** Semantic versioning's order, with a fourth number allowed (NuGet) and a leading "v" (Go). */
export const compareSemver: Compare = (a, b) => {
  const x = readSemver(a);
  const y = readSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 4; i++) {
    const d = x.core[i]! - y.core[i]!;
    if (d !== 0) return sign(d);
  }
  if (x.pre.length === 0 || y.pre.length === 0) return sign(y.pre.length - x.pre.length);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      const d = Number(p) - Number(q);
      if (d !== 0) return sign(d);
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
};

/** PEP 440, as far as is needed to order releases, pre-releases, post-releases and dev releases. */
interface Pep440 {
  epoch: number;
  release: number[];
  /** Pre-release: a, b or rc, and its number. Dev-only releases sort before every pre-release. */
  pre: [number, number];
  post: number;
  dev: number;
}

function readPep440(raw: string): Pep440 | null {
  const text = raw.trim().toLowerCase().replace(/^v/, "");
  const match =
    /^(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d*))?(?:(?:-(\d+))|(?:[-_.]?(?:post|rev|r)[-_.]?(\d*)))?(?:[-_.]?dev[-_.]?(\d*))?(?:\+[a-z0-9.]+)?$/.exec(
      text,
    );
  if (!match) return null;
  const release = match[2]!.split(".").map(Number);
  while (release.length > 1 && release[release.length - 1] === 0) release.pop();
  const preKind = match[3];
  const preRank = preKind === undefined ? 3 : preKind.startsWith("a") ? 0 : preKind.startsWith("b") ? 1 : 2;
  const hasPost = match[5] !== undefined || match[6] !== undefined;
  const hasDev = match[7] !== undefined;
  // A dev release of a final version comes before its pre-releases.
  const pre: [number, number] = preKind === undefined && hasDev && !hasPost ? [-1, 0] : [preRank, Number(match[4] || 0)];
  return {
    epoch: Number(match[1] ?? 0),
    release,
    pre,
    post: hasPost ? Number(match[5] ?? (match[6] || 0)) : -1,
    dev: hasDev ? Number(match[7] || 0) : Number.POSITIVE_INFINITY,
  };
}

export const comparePep440: Compare = (a, b) => {
  const x = readPep440(a);
  const y = readPep440(b);
  if (!x || !y) return null;
  if (x.epoch !== y.epoch) return sign(x.epoch - y.epoch);
  for (let i = 0; i < Math.max(x.release.length, y.release.length); i++) {
    const d = (x.release[i] ?? 0) - (y.release[i] ?? 0);
    if (d !== 0) return sign(d);
  }
  if (x.pre[0] !== y.pre[0]) return sign(x.pre[0] - y.pre[0]);
  if (x.pre[1] !== y.pre[1]) return sign(x.pre[1] - y.pre[1]);
  if (x.post !== y.post) return sign(x.post - y.post);
  if (x.dev !== y.dev) return x.dev === Number.POSITIVE_INFINITY ? 1 : y.dev === Number.POSITIVE_INFINITY ? -1 : sign(x.dev - y.dev);
  return 0;
};

/** Words that mark a version before its release, in the order Maven and RubyGems give them. */
const PRE_WORDS: Readonly<Record<string, number>> = {
  dev: -6,
  snapshot: -5,
  alpha: -4,
  a: -4,
  beta: -3,
  b: -3,
  milestone: -2,
  m: -2,
  rc: -1,
  cr: -1,
  pre: -1,
  preview: -1,
  ga: 0,
  final: 0,
  release: 0,
  sp: 1,
};

/**
 * Any other ecosystem's versions (Maven, RubyGems, Packagist, Hex, Pub, distributions): split
 * into numbers and words; numbers compare as numbers, a word that marks a pre-release sorts
 * before the release, and other words after the numbers they follow.
 */
export const compareNatural: Compare = (a, b) => {
  const parts = (raw: string): (number | string)[] | null => {
    const text = raw.trim().toLowerCase().replace(/^v(?=\d)/, "");
    if (text === "" || !/^[0-9a-z.+~_:-]+$/.test(text) || !/^\d/.test(text)) return null;
    return (text.match(/\d+|[a-z]+/g) ?? []).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  };
  const x = parts(a);
  const y = parts(b);
  if (!x || !y) return null;
  const weight = (part: number | string | undefined): [number, number | string] => {
    if (part === undefined) return [1, 0];
    if (typeof part === "number") return [2, part];
    const pre = PRE_WORDS[part];
    return pre !== undefined ? [1, pre] : [3, part];
  };
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i];
    const q = y[i];
    // A missing trailing zero is a zero: 1.0 is 1.0.0.
    const [pk, pv] = p === undefined && typeof q === "number" ? [2, 0] : weight(p);
    const [qk, qv] = q === undefined && typeof p === "number" ? [2, 0] : weight(q);
    if (pk !== qk) return sign(pk - qk);
    if (pv !== qv) {
      if (typeof pv === "number" && typeof qv === "number") return sign(pv - qv);
      return String(pv) < String(qv) ? -1 : 1;
    }
  }
  return 0;
};

const SEMVER_ECOSYSTEMS = new Set(["npm", "go", "crates.io", "nuget", "hex", "pub", "swifturl", "github actions", "cocoapods"]);

/** The order of versions in one ecosystem, as OSV names it. */
export function compareFor(ecosystem: string): Compare {
  const base = (ecosystem.split(":")[0] ?? ecosystem).toLowerCase();
  if (base === "pypi") return comparePep440;
  if (SEMVER_ECOSYSTEMS.has(base)) return (a, b) => compareSemver(a, b) ?? compareNatural(a, b);
  return compareNatural;
}

/** One range of an OSV record's affected package. */
export interface OsvRange {
  type: string;
  events: Record<string, string>[];
}

/** What one affected entry says of one version: whether it is affected, and the lowest version after it that fixes it. */
export interface Affected {
  affected: boolean;
  fixedIn: string | null;
}

/**
 * Whether `version` is affected by an OSV `affected` entry: named in its list of versions, or
 * within one of its SEMVER or ECOSYSTEM ranges. GIT ranges are of commits, which a package's
 * version does not name: they are not read.
 */
export function isAffected(ecosystem: string, version: string, versions: readonly string[], ranges: readonly OsvRange[]): Affected {
  const compare = compareFor(ecosystem);
  let affected = versions.includes(version);
  let fixedIn: string | null = null;
  // A version that cannot be read is in no range.
  const readable = compare(version, version) !== null;
  for (const range of ranges) {
    if (!readable || (range.type !== "SEMVER" && range.type !== "ECOSYSTEM")) continue;
    // Events in the order the schema asks: by version, "0" first. Later ones override earlier.
    const events = range.events
      .map((event) => {
        const [kind, at] = Object.entries(event)[0] ?? ["", ""];
        return { kind, at: String(at) };
      })
      .filter((event) => ["introduced", "fixed", "last_affected", "limit"].includes(event.kind))
      .sort((p, q) => {
        if (p.kind === "introduced" && p.at === "0") return -1;
        if (q.kind === "introduced" && q.at === "0") return 1;
        return compare(p.at, q.at) ?? 0;
      });
    let inside = false;
    for (const event of events) {
      const d = event.kind === "introduced" && event.at === "0" ? 1 : compare(version, event.at);
      if (d === null) continue;
      if (event.kind === "introduced" && d >= 0) inside = true;
      else if ((event.kind === "fixed" || event.kind === "limit") && d >= 0) inside = false;
      else if (event.kind === "last_affected" && d > 0) inside = false;
    }
    if (inside) {
      affected = true;
      for (const event of events) {
        if (event.kind !== "fixed") continue;
        const d = compare(event.at, version);
        if (d !== null && d > 0 && (fixedIn === null || (compare(event.at, fixedIn) ?? 0) < 0)) fixedIn = event.at;
      }
    }
  }
  if (affected && fixedIn === null) {
    // Named in the list only: the fix is the lowest fixed version above it, in any range.
    for (const range of ranges) {
      for (const event of range.events) {
        const at = event.fixed;
        if (typeof at !== "string") continue;
        const d = compare(at, version);
        if (d !== null && d > 0 && (fixedIn === null || (compare(at, fixedIn) ?? 0) < 0)) fixedIn = at;
      }
    }
  }
  return { affected, fixedIn };
}
