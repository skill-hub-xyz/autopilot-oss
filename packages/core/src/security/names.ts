/**
 * One spelling for what different sources name differently: a vulnerability's ids, a package's
 * ecosystem and name, a file's path. Two reports of the same vulnerability in the same package
 * can only be one finding when these come out the same.
 *
 * Browser-safe.
 */

/** As the web app's contract reads one (CVE_ID). */
const CVE = /^CVE-\d{4}-\d{4,7}$/;
const GHSA = /^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/;
/** Any other advisory database's id: letters, then dash-separated parts. GO-2024-2611, DSA-5000-1, openSUSE-SU-2024:1234-1. */
const OTHER_ID = /^[A-Za-z][A-Za-z0-9]{0,19}(?:-[A-Za-z0-9.:_]{1,40}){1,6}$/;

/**
 * A vulnerability's id in its one spelling, or null when the text is no such id. A CVE id is in
 * capitals, GitHub's has its prefix in capitals and the rest in small letters; any other is kept
 * as written. An id that begins as a CVE's and is not one as the contract reads it is such an
 * other: it is shown among the names, and never as the CVE.
 */
export function advisoryId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text.length > 80) return null;
  const upper = text.toUpperCase();
  if (CVE.test(upper)) return upper;
  const ghsa = `GHSA${text.slice(4).toLowerCase()}`;
  if (upper.startsWith("GHSA-") && GHSA.test(ghsa)) return ghsa;
  return OTHER_ID.test(text) ? text : null;
}

export const isCveId = (id: string): boolean => CVE.test(id);

/** What two spellings of one id share: ids are compared by this. */
export const advisoryKey = (id: string): string => id.toUpperCase();

/**
 * The ids of one vulnerability, each once, in the order they go by: its CVE ids first, then
 * GitHub's, then the rest, each group sorted. The first is the id the vulnerability goes by.
 */
export function orderIds(ids: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of ids) {
    const id = advisoryId(raw);
    if (id !== null && !seen.has(advisoryKey(id))) seen.set(advisoryKey(id), id);
  }
  const group = (id: string) => (isCveId(id) ? 0 : id.startsWith("GHSA-") ? 1 : 2);
  return [...seen.values()].sort((a, b) => group(a) - group(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** OSV's name for an ecosystem, by what scanners and GitHub call it. */
const ECOSYSTEMS: Readonly<Record<string, string>> = {
  npm: "npm",
  yarn: "npm",
  pnpm: "npm",
  node: "npm",
  "node-pkg": "npm",
  pypi: "PyPI",
  pip: "PyPI",
  pipenv: "PyPI",
  poetry: "PyPI",
  uv: "PyPI",
  "python-pkg": "PyPI",
  go: "Go",
  gomod: "Go",
  gobinary: "Go",
  golang: "Go",
  maven: "Maven",
  gradle: "Maven",
  jar: "Maven",
  pom: "Maven",
  "crates.io": "crates.io",
  cargo: "crates.io",
  rust: "crates.io",
  rubygems: "RubyGems",
  bundler: "RubyGems",
  gem: "RubyGems",
  gemspec: "RubyGems",
  nuget: "NuGet",
  "dotnet-core": "NuGet",
  packagist: "Packagist",
  composer: "Packagist",
  pub: "Pub",
  hex: "Hex",
  mix: "Hex",
  erlang: "Hex",
  swift: "SwiftURL",
  swifturl: "SwiftURL",
  cocoapods: "CocoaPods",
  actions: "GitHub Actions",
  "github actions": "GitHub Actions",
  "github-actions": "GitHub Actions",
  githubactions: "GitHub Actions",
  alpine: "Alpine",
  debian: "Debian",
  ubuntu: "Ubuntu",
};

/**
 * An ecosystem by OSV's name for it, whatever the source calls it: GitHub says "pip" and a
 * scanner "poetry" where OSV says "PyPI". A distribution keeps its release: "alpine:v3.18"
 * is "Alpine:v3.18". A name not known here is kept as written.
 */
export function ecosystemName(raw: string): string {
  const text = raw.trim();
  const colon = text.indexOf(":");
  const base = colon === -1 ? text : text.slice(0, colon);
  const release = colon === -1 ? "" : text.slice(colon);
  return `${ECOSYSTEMS[base.toLowerCase()] ?? base}${release}`;
}

/** Where a package's name is the same whatever its capitals. */
const FOLDS_CASE = new Set(["npm", "pypi", "nuget", "packagist", "github actions"]);

/**
 * What two spellings of one package share: its ecosystem and name as they are compared. PyPI
 * reads "Flask_Login", "flask.login" and "flask-login" as one name.
 */
export function packageKey(ecosystem: string, name: string): string {
  const system = ecosystemName(ecosystem).toLowerCase();
  const base = system.split(":")[0] ?? system;
  let key = name.trim();
  if (FOLDS_CASE.has(base)) key = key.toLowerCase();
  if (base === "pypi") key = key.replace(/[-_.]+/g, "-");
  return `${system}\n${key}`;
}

/**
 * A file's path from the repository's root, with forward slashes and no "./" in front. Null for
 * one that is empty, absolute, climbs out with "..", or holds a control character.
 */
export function repoPath(raw: unknown, maxChars = 400): string | null {
  if (typeof raw !== "string") return null;
  let text = raw.trim().replace(/\\/g, "/");
  while (text.startsWith("./")) text = text.slice(2);
  text = text.replace(/\/{2,}/g, "/");
  if (text === "" || text.length > maxChars || text.startsWith("/") || /^[A-Za-z]:\//.test(text)) return null;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return null;
  if (text.split("/").some((part) => part === ".." || part === ".")) return null;
  return text;
}
