/**
 * Skills from outside Autopilot, added by their GitHub address (docs/skills-from-outside.md):
 * the address a person gives, the rules a skill's folder must keep, the copy Autopilot keeps of
 * what was read, the record of what is in the library, and what a run is given. The control
 * function reads GitHub and keeps the copy; the worker checks the copy again before it stages
 * it. Both go by the rules here.
 *
 * Everything a skill holds is the outside world's: its files, its name, its description, its
 * licence's words. It is shown as text and never followed by Autopilot itself.
 *
 * Browser-safe.
 */

import { SKILL_FILE_NAME, frontmatterValue, skillHeader } from "./skills";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/* ------------------------------------------------------------------ the rules of a skill's folder */

/**
 * What a skill's folder may hold: the worker's own limits for a repository's skills
 * (apps/worker/src/skills.ts), checked from the tree before any file is read.
 */
export const IMPORT_LIMITS = {
  files: 200,
  bytes: 1_000_000,
  fileBytes: 256_000,
  /** Folders inside the skill's own folder. */
  depth: 6,
  part: 100,
} as const;

/** One part of a path: letters, digits, `.`, `_` and `-`, not starting with a dot, at most 100 characters. */
export const PATH_PART = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

export const isPlainPart = (part: string): boolean => PATH_PART.test(part) && part !== "." && part !== "..";

/** A path inside a skill's folder whose every part is plain. */
export function isPlainPath(path: string): boolean {
  if (typeof path !== "string" || path === "" || path.length > 1_000) return false;
  const parts = path.split("/");
  return parts.length <= IMPORT_LIMITS.depth + 1 && parts.every(isPlainPart);
}

/** A path as it may be named in a sentence: one line, cut short. Never a file's content. */
export const shownPath = (path: string): string => path.replace(/[\u0000-\u001f\u007f]+/g, "?").slice(0, 200);

/* ------------------------------------------------------------------ the address */

/** An address, parsed: whose repository, and the parts after `tree/` (a ref, then a folder). */
export interface SkillAddress {
  owner: string;
  repo: string;
  /** `root`: the repository's root at its default branch. `tree`: a ref and a folder, in `parts`. */
  kind: "root" | "tree";
  /** Under `tree`: the ref's parts, then the folder's. A ref may hold a slash, so they are told apart later. */
  parts: string[];
  /**
   * Set when the address was a shelf's page whose own parts name the repository (skills.sh): it
   * reads that repository's root, and `skill` is the skill the page named, if it named one.
   */
  shelf?: { site: "skills.sh"; skill: string | null };
}

/** The sentences an address is refused with, word for word. */
export const ADDRESS_SAID = {
  empty: "Give the address of the skill's folder on GitHub.",
  shelf: "Give the skill's address on GitHub. The shelf's page names it.",
  gist: "Autopilot does not add skills from gists. Give the address of a skill's folder in a GitHub repository.",
  http: "Give the address with https, as GitHub shows it.",
  login: "Give the address without a name, a password or a port in it.",
  shape: "Give the address of a skill's folder, such as github.com/owner/repository/tree/main/skills/name.",
  encoded: "Give the address as GitHub shows it, without % in it.",
  shelfNoRepo: "This address does not name a GitHub repository. Open the page and copy the repository's address.",
} as const;

/**
 * The shelf whose addresses are taken by their form alone: no page of it is ever fetched. On
 * skills.sh (seen on its public site, 2026-12-13) a skill's page is
 * `skills.sh/<owner>/<repo>/<skill>`, a repository's `skills.sh/<owner>/<repo>`, and both name
 * the GitHub repository `github.com/<owner>/<repo>`. The bare site answers at www.skills.sh.
 */
export const SHELF_HOSTS: readonly string[] = ["skills.sh", "www.skills.sh"];
/** The site's own pages, whose first part is not an owner: they name no repository. */
export const SHELF_OWN_PAGES: readonly string[] = ["about", "agent", "agents", "api", "audits", "contact", "docs", "hot", "new", "official", "packs", "search", "trending"];

/** A shelf address's parts, as the repository and skill they name, or the sentence it is refused with. */
function shelfAddress(parts: readonly string[]): SkillAddress | string {
  const [owner, repo, skill, more, ...rest] = parts;
  if (owner === undefined || repo === undefined || owner.startsWith("_") || SHELF_OWN_PAGES.includes(owner.toLowerCase())) return ADDRESS_SAID.shelfNoRepo;
  // A skill's page of the shelf's own checks (…/<skill>/security/<who>) names the same skill.
  if (more !== undefined && !(more === "security" && rest.length === 1)) return ADDRESS_SAID.shelfNoRepo;
  return { owner, repo, kind: "root", parts: [], shelf: { site: "skills.sh", skill: skill ?? null } };
}

/** One part of the address that is not plain, said in words. */
export const notPlainPart = (part: string): string =>
  `The part “${shownPath(part).slice(0, 100)}” of the address is not plain: use letters, digits, dots, dashes and underscores, not starting with a dot.`;

/**
 * The address a person typed, as its parts, or the sentence it is refused with. Taken:
 * `github.com/<owner>/<repo>`, `github.com/<owner>/<repo>/tree/<ref>/<path>`, and
 * `github.com/<owner>/<repo>/blob/<ref>/<path>/SKILL.md` (its folder), with or without
 * `https://` or `www.`. Nothing of the text is ever put into a request as it was typed: the
 * reader builds every address from these parts.
 */
export function parseSkillAddress(typed: string): SkillAddress | string {
  let text = typeof typed === "string" ? typed.trim() : "";
  if (text === "" || text.length > 500) return ADDRESS_SAID.empty;
  if (/\s/.test(text)) return ADDRESS_SAID.shape;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text);
  if (scheme) {
    const name = scheme[1]!.toLowerCase();
    if (name === "http") return ADDRESS_SAID.http;
    if (name !== "https" || !text.slice(scheme[0].length).startsWith("//")) return ADDRESS_SAID.shelf;
    text = text.slice(scheme[0].length + 2);
  } else if (text.startsWith("//")) {
    text = text.slice(2);
  }
  // What follows the path (a query, a part of the page) names nothing the reader needs.
  text = text.replace(/[?#].*$/, "");
  const slash = text.indexOf("/");
  const authority = slash === -1 ? text : text.slice(0, slash);
  if (authority.includes("@") || authority.includes(":")) return ADDRESS_SAID.login;
  const host = authority.toLowerCase();
  if (host === "gist.github.com") return ADDRESS_SAID.gist;
  const shelf = SHELF_HOSTS.includes(host);
  if (host !== "github.com" && host !== "www.github.com" && !shelf) return ADDRESS_SAID.shelf;
  let path = slash === -1 ? "" : text.slice(slash + 1);
  if (path.includes("%")) return ADDRESS_SAID.encoded;
  if (path.endsWith("/")) path = path.slice(0, -1);
  if (path === "") return shelf ? ADDRESS_SAID.shelfNoRepo : ADDRESS_SAID.shape;
  const parts = path.split("/");
  for (const part of parts) {
    if (part === "") return shelf ? ADDRESS_SAID.shelfNoRepo : ADDRESS_SAID.shape;
    if (!isPlainPart(part)) return notPlainPart(part);
  }
  if (shelf) return shelfAddress(parts);
  const [owner, repo, kind, ...rest] = parts;
  if (owner === undefined || repo === undefined) return ADDRESS_SAID.shape;
  const name = repo.endsWith(".git") ? repo.slice(0, -4) : repo;
  if (!isPlainPart(name)) return ADDRESS_SAID.shape;
  if (kind === undefined) return { owner, repo: name, kind: "root", parts: [] };
  if (kind === "tree" && rest.length >= 1) return { owner, repo: name, kind: "tree", parts: rest };
  if (kind === "blob" && rest.length >= 2 && rest[rest.length - 1] === "SKILL.md") return { owner, repo: name, kind: "tree", parts: rest.slice(0, -1) };
  return ADDRESS_SAID.shape;
}

/* ------------------------------------------------------------------ the folder, from its tree */

/** One entry of a folder's tree, as GitHub lists it, its path from the skill's folder. */
export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  size?: number;
  sha: string;
}

/** A file the folder holds, by the tree: what is fetched next. */
export interface TreeFile {
  path: string;
  /** The tree marks it as one the agent may run (mode 100755). */
  program: boolean;
  size: number;
  sha: string;
}

/** The sentence when there is no SKILL.md at the folder's top. */
export const NO_SKILL_MD = "This address holds no SKILL.md. Give the address of the skill's own folder.";

export const TREE_SAID = {
  truncated: "GitHub listed this folder only in part, so it cannot be read whole. Autopilot adds only what it can read whole.",
  files: (count: number) => `This folder holds ${count} files. A skill may hold at most ${IMPORT_LIMITS.files}.`,
  bytes: (count: number) => `This folder holds ${Math.ceil(count / 1000)} KB. A skill may hold at most 1 MB in all.`,
  fileBytes: (path: string) => `${shownPath(path)} is larger than 256 KB, the most one file of a skill may be.`,
  depth: (path: string) => `${shownPath(path)} is more than ${IMPORT_LIMITS.depth} folders deep.`,
  part: (path: string) => `${shownPath(path)} has a name that is not plain: letters, digits, dots, dashes and underscores, not starting with a dot, at most 100 characters.`,
  link: (path: string) => `${shownPath(path)} is a link. A skill may hold only plain files and folders.`,
  submodule: (path: string) => `${shownPath(path)} is another repository inside this one. A skill may hold only plain files and folders.`,
  other: (path: string) => `${shownPath(path)} is not a plain file or folder.`,
} as const;

/**
 * The files a folder's tree lists, when it keeps the rules of a skill's folder: or the sentence that says
 * which rule and which path it breaks. Sizes come from the tree, so nothing is fetched first.
 */
export function checkSkillTree(entries: readonly TreeEntry[], truncated: boolean): { files: TreeFile[] } | { why: string } {
  if (truncated) return { why: TREE_SAID.truncated };
  const files: TreeFile[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const parts = entry.path.split("/");
    if (!parts.every((part) => isPlainPart(part))) return { why: TREE_SAID.part(entry.path) };
    if (entry.type === "commit" || entry.mode === "160000") return { why: TREE_SAID.submodule(entry.path) };
    if (entry.mode === "120000") return { why: TREE_SAID.link(entry.path) };
    if (entry.type === "tree") {
      if (entry.mode !== "040000" && entry.mode !== "40000") return { why: TREE_SAID.other(entry.path) };
      if (parts.length > IMPORT_LIMITS.depth) return { why: TREE_SAID.depth(entry.path) };
      continue;
    }
    if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) return { why: TREE_SAID.other(entry.path) };
    if (parts.length - 1 > IMPORT_LIMITS.depth) return { why: TREE_SAID.depth(entry.path) };
    const size = entry.size;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 0) return { why: TREE_SAID.other(entry.path) };
    if (size > IMPORT_LIMITS.fileBytes) return { why: TREE_SAID.fileBytes(entry.path) };
    if (!/^[0-9a-f]{40}$/.test(entry.sha)) return { why: TREE_SAID.other(entry.path) };
    bytes += size;
    files.push({ path: entry.path, program: entry.mode === "100755", size, sha: entry.sha });
  }
  if (files.length > IMPORT_LIMITS.files) return { why: TREE_SAID.files(files.length) };
  if (bytes > IMPORT_LIMITS.bytes) return { why: TREE_SAID.bytes(bytes) };
  if (!files.some((file) => file.path === "SKILL.md")) return { why: NO_SKILL_MD };
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

/* ------------------------------------------------------------------ a folder of several skills */

/** The most skill folders one listing shows, in path order. */
export const LISTING_LIMIT = 60;

/** The listing's sentences, word for word. */
export const LISTING_SAID = {
  truncated: "This repository is too large to list. Give the address of the skill's folder.",
  none: "This address holds no SKILL.md, in its own folder or in any folder under it. Give the address of a skill's folder, or of a repository that holds skills.",
  more: (found: number) => `${found} skills were found here. The first ${LISTING_LIMIT} by folder are listed: give a narrower address to see the rest.`,
  noName: "Its SKILL.md has no name",
  withoutSignIn: "Read without GitHub's sign-in, so what each skill is for is not shown here. Read it shows everything.",
  plugin: "Only skills are listed. A plugin's commands, hooks and servers are not imported.",
  sameName: (name: string) => `Another skill listed here is also named ${name}.`,
  repoHas: (repos: readonly string[], name: string) =>
    `${repos.length <= 1 ? repos.join("") : `${repos.slice(0, -1).join(", ")} and ${repos[repos.length - 1]}`} ${repos.length === 1 ? "has" : "each have"} a skill named ${name}, so this one could not be switched on there.`,
  lookedFor: (name: string, count: number) =>
    count === 0 ? `The skills.sh address names a skill called ${name}. None listed here has that name.` : `The skills.sh address names a skill called ${name}. More than one listed here has that name.`,
  shelfRead: (owner: string, repo: string) => `Read from github.com/${owner}/${repo}, the repository this skills.sh address names.`,
} as const;

/** A skill folder found under the folder looked at: its path from there, and its own check by the rules of a skill's folder. */
export interface FoundSkillFolder {
  /** From the folder looked at. Never empty: a SKILL.md at the top is a skill, not a listing. */
  path: string;
  checked: { files: TreeFile[] } | { why: string };
}

/**
 * The skill folders a tree holds: every folder with a SKILL.md directly in it, found from the one
 * recursive tree Look reads, at most IMPORT_LIMITS.depth folders down. Each is checked by the
 * rules of a skill's folder on its own entries, as checkSkillTree checks a folder looked at. A
 * folder inside another skill's folder is found too, and the outer one's files include its own,
 * as GitHub lists them. At most LISTING_LIMIT, the first by path; `found` counts them all.
 */
export function findSkillFolders(entries: readonly TreeEntry[], truncated: boolean): { folders: FoundSkillFolder[]; found: number } | { why: string } {
  if (truncated) return { why: LISTING_SAID.truncated };
  const paths = entries
    .filter((entry) => entry.type === "blob" && entry.path.endsWith("/SKILL.md"))
    .map((entry) => entry.path.slice(0, -"/SKILL.md".length))
    .filter((path) => path !== "" && path.split("/").length <= IMPORT_LIMITS.depth)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const unique = [...new Set(paths)];
  if (unique.length === 0) return { why: LISTING_SAID.none };
  const folders = unique.slice(0, LISTING_LIMIT).map((path): FoundSkillFolder => {
    // A folder whose own name is not plain could not be given as an address: it is listed, greyed.
    const odd = path.split("/").find((part) => !isPlainPart(part));
    if (odd !== undefined) return { path, checked: { why: TREE_SAID.part(path) } };
    const lead = `${path}/`;
    const own = entries.filter((entry) => entry.path.startsWith(lead)).map((entry) => ({ ...entry, path: entry.path.slice(lead.length) }));
    return { path, checked: checkSkillTree(own, false) };
  });
  return { folders, found: unique.length };
}

/** Whether a tree holds a Claude Code plugin's own folder anywhere in it. */
export const holdsPlugin = (entries: readonly TreeEntry[]): boolean =>
  entries.some((entry) => entry.type === "tree" && entry.path.split("/").includes(".claude-plugin"));

/** One skill of a listing, as the page shows it (POST /api/settings/skills/look). */
export interface ListedSkill {
  /** Its folder, from the repository's root: Read it looks at exactly this, at the listing's commit. */
  path: string;
  /** From its own SKILL.md's top block. Null when it was not read (no sign-in) or has no name. */
  name: string | null;
  description: string | null;
  files: number;
  programs: number;
  /** Set when the folder breaks a rule of a skill's folder: listed greyed, with no Read it. */
  why: string | null;
  /** Its SKILL.md was read and its top block gives no name: amber, with no Read it. */
  noName: boolean;
  /** A live import of this source and folder, and the commit it is kept at. */
  inLibrary: { name: string; commit: string } | null;
  /** Said in amber: a name a repository Autopilot works on already has, or another listed skill has. */
  warnings: string[];
}

/** A folder of several skills, listed at one commit. Nothing of it is kept. */
export interface SkillListing {
  owner: string;
  repo: string;
  /** The folder looked at, from the repository's root. Empty: the root. */
  path: string;
  /** The ref as typed. Null: the default branch, whose newest commit this is. */
  ref: string | null;
  commit: string;
  committedAt: string;
  /** How many skill folders were found; at most LISTING_LIMIT are listed. */
  found: number;
  skills: ListedSkill[];
  /** The top blocks were not read: GitHub was read without the App's sign-in. */
  withoutSignIn: boolean;
  /** The tree holds a Claude Code plugin's folder. */
  plugin: boolean;
  /** Read from a skills.sh address that names this repository. */
  shelf: boolean;
  /** The skill a skills.sh address named, when it did not lead to exactly one listed. */
  lookedFor: { name: string; count: number } | null;
}

/* ------------------------------------------------------------------ the kept copy */

/** One file of a kept copy: its text when it is UTF-8 text, else its bytes in base64. */
export interface CopyFile {
  path: string;
  program: boolean;
  bytes: number;
  text?: string;
  base64?: string;
}

/** The copy Autopilot keeps of a skill's folder, at a key made from what it holds (copyKey). */
export interface SkillCopy {
  v: 1;
  files: CopyFile[];
}

/** A copy's file, read: its bytes, and its text when it is text. */
export interface ReadCopyFile {
  path: string;
  program: boolean;
  data: Uint8Array;
  text: string | null;
}

/** A copy's hash: SHA-256, 64 hex digits. */
export const COPY_HASH = /^[0-9a-f]{64}$/;

/** Where the copy with that hash is kept. Nothing under config/ expires, and the control function cannot delete. */
export const copyKey = (hash: string): string => `config/skills/copies/${hash}.json`;
/** Where what a Look read (lookKey's record) is kept. */
export const lookKey = (hash: string): string => `config/skills/looks/${hash}.json`;

function toBase64(data: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < data.length; at += 0x8000) binary += String.fromCharCode(...data.subarray(at, at + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** A file's text, when its bytes are UTF-8 with no NUL in them; else null. */
export function textOf(data: Uint8Array): string | null {
  if (data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return null;
  }
}

/**
 * The fixed form a copy's hash is taken over: every file by path, whether it is a program, and
 * its bytes. The same files give the same form however they were kept; a changed byte, mode or
 * path gives another.
 */
export function copyCanonical(files: readonly { path: string; program: boolean; data: Uint8Array }[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return JSON.stringify(["autopilot-skill-copy-1", ...sorted.map((file) => [file.path, file.program ? 1 : 0, toBase64(file.data)])]);
}

/**
 * The most a kept copy takes as JSON, in bytes: a folder inside IMPORT_LIMITS kept in base64
 * (four bytes for three) with every path at its longest, and room to spare. Its readers read
 * this much (the bucket's usual read stops at 1 MB), and nothing larger is written.
 */
export const COPY_JSON_BYTES = 1_600_000;

/** How many bytes a value takes as JSON. */
export const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * The copy as it is kept, from the files read. A text file is kept as text unless its text takes
 * more room as JSON than its bytes in base64 (control characters are six bytes each, a quote
 * two): then in base64, which reads back as the same text. So a copy never takes more than its
 * bytes in base64, and one inside IMPORT_LIMITS always fits COPY_JSON_BYTES.
 */
export function makeSkillCopy(files: readonly { path: string; program: boolean; data: Uint8Array }[]): SkillCopy {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    v: 1,
    files: sorted.map((file) => {
      const text = textOf(file.data);
      const asText = text !== null && jsonBytes(text) <= 4 * Math.ceil(file.data.length / 3) + 2;
      return { path: file.path, program: file.program, bytes: file.data.length, ...(asText ? { text: text! } : { base64: toBase64(file.data) }) };
    }),
  };
}

/**
 * A kept copy, read as if nothing in it were trusted: every path plain, sizes and counts inside
 * IMPORT_LIMITS, a SKILL.md at its top, each file's bytes as many as it says. Or why not.
 */
export function readSkillCopy(value: unknown): { files: ReadCopyFile[] } | { why: string } {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.files)) return { why: "it is not a kept copy" };
  if (value.files.length > IMPORT_LIMITS.files) return { why: TREE_SAID.files(value.files.length) };
  const files: ReadCopyFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const file of value.files) {
    if (!isRecord(file) || typeof file.path !== "string" || typeof file.program !== "boolean" || typeof file.bytes !== "number") {
      return { why: "a file in it is not well formed" };
    }
    const { path } = file;
    if (!isPlainPath(path)) return { why: TREE_SAID.part(path) };
    if (path.split("/").length - 1 > IMPORT_LIMITS.depth) return { why: TREE_SAID.depth(path) };
    // A file and a folder by one name, or a path twice, could not both be written.
    const lower = path.toLowerCase();
    if (seen.has(lower)) return { why: `${shownPath(path)} is in it twice` };
    seen.add(lower);
    let data: Uint8Array | null;
    if (typeof file.text === "string" && file.base64 === undefined) data = new TextEncoder().encode(file.text);
    else if (typeof file.base64 === "string" && file.text === undefined) data = fromBase64(file.base64);
    else data = null;
    if (data === null || data.length !== file.bytes) return { why: `${shownPath(path)} is not as many bytes as it says` };
    if (data.length > IMPORT_LIMITS.fileBytes) return { why: TREE_SAID.fileBytes(path) };
    total += data.length;
    files.push({ path, program: file.program, data, text: textOf(data) });
  }
  for (const file of files) {
    const parts = file.path.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join("/"))) return { why: `${shownPath(file.path)} is inside a file` };
    }
  }
  if (total > IMPORT_LIMITS.bytes) return { why: TREE_SAID.bytes(total) };
  if (!files.some((file) => file.path === "SKILL.md")) return { why: NO_SKILL_MD };
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

/* ------------------------------------------------------------------ what a Look read */

/** Where the skill's licence was found: its top block's own field, a licence file in its folder, the repository's. */
export type LicenceWhere = "skill" | "folder" | "repository" | "none";

export interface SkillLicence {
  /** Its name, as found, cut to a line. Null under `none`. */
  name: string | null;
  where: LicenceWhere;
  /** Under `folder`: the file it was found in. */
  file?: string;
}

/** Where the skill comes from: a folder of a public repository, and the ref as the person gave it. */
export interface SkillSource {
  owner: string;
  repo: string;
  /** The folder in the repository, from its root. Empty: the root itself. */
  path: string;
  /** The ref as typed. Null: the default branch, as the address named none. */
  ref: string | null;
}

/** What a Look read, kept at lookKey of its own hash: what Add adds, with the copy it names. */
export interface SkillLook {
  v: 1;
  name: string;
  /** What it is for, cut to one line. */
  description: string;
  source: SkillSource;
  /** The commit everything was read at, 40 hex digits, and that commit's date. */
  commit: string;
  committedAt: string;
  licence: SkillLicence;
  /** What its top block says it may use, cut to one line. Shown only: a run's tools stay Autopilot's. */
  asksToUse: string | null;
  counts: { files: number; bytes: number; programs: number };
  /** The copy's hash (copyKey). */
  copy: string;
}

export const IMPORT_TEXT_LIMITS = { description: 300, licence: 80, asksToUse: 300, ref: 255, owner: 100, path: 800 } as const;

/** A text from outside as one line, cut. */
export function oneLineOf(text: string, max: number): string {
  const line = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const LICENCE_FILE = /^(?:LICEN[CS]E|COPYING)(?:[._-][A-Za-z0-9.-]*)?$/i;

/** The licence a skill names: its top block's own `license`, a licence file in its folder, or the repository's. */
export function licenceOf(files: readonly ReadCopyFile[], skillText: string, repository: string | null): SkillLicence {
  const own = frontmatterValue(skillText, "license") ?? frontmatterValue(skillText, "licence");
  if (own !== null && own.trim() !== "") return { name: oneLineOf(own, IMPORT_TEXT_LIMITS.licence), where: "skill" };
  const file = files.find((one) => !one.path.includes("/") && LICENCE_FILE.test(one.path) && one.text !== null);
  if (file) {
    const first = (file.text ?? "").split("\n").find((line) => line.trim() !== "") ?? "";
    return { name: first.trim() === "" ? null : oneLineOf(first, IMPORT_TEXT_LIMITS.licence), where: "folder", file: file.path };
  }
  if (repository !== null && repository.trim() !== "") return { name: oneLineOf(repository, IMPORT_TEXT_LIMITS.licence), where: "repository" };
  return { name: null, where: "none" };
}

/**
 * The name, description and what it asks to use, from a copy's SKILL.md: its top block must name
 * the skill and say what it is for. Or why not.
 */
export function headerOfCopy(files: readonly ReadCopyFile[], folder: string): { name: string; description: string; asksToUse: string | null; text: string } | { why: string } {
  const skill = files.find((file) => file.path === "SKILL.md");
  if (!skill) return { why: NO_SKILL_MD };
  if (skill.text === null) return { why: "Its SKILL.md is not text." };
  const named = frontmatterValue(skill.text, "name");
  const header = skillHeader(skill.text, folder);
  if (header === null || named === null || named.trim() !== header.name) {
    return { why: "Its SKILL.md must start with a top block that gives the skill a name (lower-case letters, digits and dashes) and says what it is for." };
  }
  const asks = frontmatterValue(skill.text, "allowed-tools");
  return {
    name: header.name,
    description: oneLineOf(header.description, IMPORT_TEXT_LIMITS.description),
    asksToUse: asks === null || asks.trim() === "" ? null : oneLineOf(asks, IMPORT_TEXT_LIMITS.asksToUse),
    text: skill.text,
  };
}

const COMMIT = /^[0-9a-f]{40}$/;
const OWNER = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
/** What a signed-in GitHub login can be: an enterprise-managed one ends in _shortcode. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const isIso = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
const isLine = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const isCount = (value: unknown, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

function readSource(value: unknown): SkillSource | null {
  if (!isRecord(value)) return null;
  const { owner, repo, path, ref } = value;
  if (typeof owner !== "string" || !OWNER.test(owner) || typeof repo !== "string" || !OWNER.test(repo)) return null;
  if (typeof path !== "string" || (path !== "" && !(path.length <= IMPORT_TEXT_LIMITS.path && path.split("/").every(isPlainPart)))) return null;
  if (ref !== null && (typeof ref !== "string" || ref === "" || ref.length > IMPORT_TEXT_LIMITS.ref || !ref.split("/").every(isPlainPart))) return null;
  return { owner, repo, path, ref };
}

function readLicence(value: unknown): SkillLicence | null {
  if (!isRecord(value)) return null;
  const { name, where, file } = value;
  if (where !== "skill" && where !== "folder" && where !== "repository" && where !== "none") return null;
  if (name !== null && !isLine(name, IMPORT_TEXT_LIMITS.licence)) return null;
  if (where === "none" && name !== null) return null;
  if (file !== undefined && (where !== "folder" || typeof file !== "string" || !isPlainPart(file))) return null;
  return { name: name as string | null, where, ...(typeof file === "string" ? { file } : {}) };
}

/** A kept look, when it is one. */
export function readSkillLook(value: unknown): SkillLook | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const { name, description, source, commit, committedAt, licence, asksToUse, counts, copy } = value;
  if (typeof name !== "string" || !SKILL_FILE_NAME.test(name)) return null;
  if (!isLine(description, IMPORT_TEXT_LIMITS.description)) return null;
  const src = readSource(source);
  const lic = readLicence(licence);
  if (src === null || lic === null) return null;
  if (typeof commit !== "string" || !COMMIT.test(commit) || !isIso(committedAt)) return null;
  if (asksToUse !== null && !isLine(asksToUse, IMPORT_TEXT_LIMITS.asksToUse)) return null;
  if (!isRecord(counts) || !isCount(counts.files, IMPORT_LIMITS.files) || !isCount(counts.bytes, IMPORT_LIMITS.bytes) || !isCount(counts.programs, IMPORT_LIMITS.files)) return null;
  if (typeof copy !== "string" || !COPY_HASH.test(copy)) return null;
  return {
    v: 1,
    name,
    description,
    source: src,
    commit,
    committedAt,
    licence: lic,
    asksToUse: asksToUse as string | null,
    counts: { files: counts.files, bytes: counts.bytes, programs: counts.programs },
    copy,
  };
}

/* ------------------------------------------------------------------ the record of the library's imports */

/** Where the record of imported skills is kept: one document, written only over the version read. */
export const IMPORTED_KEY = "config/skills/imported.json";

/** The most imported skills the library holds that are not removed. */
export const MAX_IMPORTED = 50;
/** The most records the document keeps, removed ones included: the bucket cannot delete, nor does the record forget. */
export const MAX_IMPORTED_RECORDS = 500;
/** The most imported skills on for one repository. */
export const MAX_IMPORTED_ON = 10;

/** One imported skill in the library. */
export interface ImportedSkillRecord extends Omit<SkillLook, "v"> {
  /**
   * This add's own id, random: what a repository's setting names it by (importIdOf), so a later
   * add of the same name is never on where this one was. Records from before have none: their
   * `addedAt` stands for it.
   */
  id?: string;
  addedBy: string;
  addedAt: string;
  /** Set once it is removed: it is off everywhere from then on, and nothing offers it. */
  removed?: { by: string; at: string };
  /** Set once a person moved it to a newer version: who, when, and the commit it was at before. */
  moved?: { by: string; at: string; from: string };
}

export interface ImportedDoc {
  v: 1;
  skills: ImportedSkillRecord[];
}

/** The document, or null when it cannot be read: then nothing is offered or given, and nothing is written over it. */
export function readImportedDoc(value: unknown): ImportedDoc | null {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.skills) || value.skills.length > MAX_IMPORTED_RECORDS) return null;
  const skills: ImportedSkillRecord[] = [];
  const live = new Set<string>();
  for (const entry of value.skills) {
    if (!isRecord(entry)) return null;
    const look = readSkillLook({ ...entry, v: 1 });
    if (look === null) return null;
    const { id, addedBy, addedAt, removed, moved } = entry;
    if (typeof addedBy !== "string" || !LOGIN.test(addedBy) || !isIso(addedAt)) return null;
    if (id !== undefined && (typeof id !== "string" || !IMPORT_ID.test(id))) return null;
    let gone: ImportedSkillRecord["removed"];
    if (removed !== undefined) {
      if (!isRecord(removed) || typeof removed.by !== "string" || !LOGIN.test(removed.by) || !isIso(removed.at)) return null;
      gone = { by: removed.by, at: removed.at };
    } else {
      if (live.has(look.name)) return null;
      live.add(look.name);
    }
    let moving: ImportedSkillRecord["moved"];
    if (moved !== undefined) {
      if (!isRecord(moved) || typeof moved.by !== "string" || !LOGIN.test(moved.by) || !isIso(moved.at) || typeof moved.from !== "string" || !COMMIT.test(moved.from)) return null;
      moving = { by: moved.by, at: moved.at, from: moved.from };
    }
    const { v: _v, ...rest } = look;
    skills.push({ ...rest, ...(typeof id === "string" ? { id } : {}), addedBy, addedAt, ...(gone ? { removed: gone } : {}), ...(moving ? { moved: moving } : {}) });
  }
  if (live.size > MAX_IMPORTED) return null;
  return { v: 1, skills };
}

/** The live record of that name, if there is one. */
export const liveImport = (doc: ImportedDoc | null, name: string): ImportedSkillRecord | undefined =>
  doc?.skills.find((skill) => skill.name === name && skill.removed === undefined);

/** An add's id: 16 hex digits, random (ImportedSkillRecord.id). */
export const IMPORT_ID = /^[0-9a-f]{16}$/;

/** What a repository's setting names an import by: its id, or for a record from before its id, when it was added. */
export const importIdOf = (record: Pick<ImportedSkillRecord, "id" | "addedAt">): string => record.id ?? record.addedAt;

/** What binds a repository's switches to the records they were switched on for (RepoSkillSettings). */
export interface ImportBinding {
  imported?: readonly string[];
  /** For each import on, the record's importIdOf when it was switched on. */
  importedIds?: Readonly<Record<string, string>>;
  /** Settings saved before ids: each name stands for the record of that name added no later than this. */
  importedUpTo?: string;
}

/**
 * The live record a repository's switch of that name was turned on for, or undefined: none is
 * live, or the live one is a later add of the same name, which nobody switched on there. A
 * switch saved with an id names exactly that record; one saved before ids names the record of
 * that name that was in the library when the settings were saved (importedUpTo).
 */
export function boundImport(settings: ImportBinding, doc: ImportedDoc | null, name: string): ImportedSkillRecord | undefined {
  if (!(settings.imported ?? []).includes(name)) return undefined;
  const record = liveImport(doc, name);
  if (!record) return undefined;
  const id = settings.importedIds?.[name];
  if (id !== undefined) return id === importIdOf(record) ? record : undefined;
  if (settings.importedUpTo !== undefined) return Date.parse(record.addedAt) <= Date.parse(settings.importedUpTo) ? record : undefined;
  return undefined;
}

/** The live records a repository's switches are on for, in the order of its settings. */
export const boundImports = (settings: ImportBinding, doc: ImportedDoc | null): ImportedSkillRecord[] =>
  (settings.imported ?? []).map((name) => boundImport(settings, doc, name)).filter((record): record is ImportedSkillRecord => record !== undefined);

/** The sentences Add, Remove and a switch are refused with, word for word. */
export const IMPORT_SAID = {
  publicOnly: "Autopilot adds skills from public repositories only.",
  noRepo: "There is no public repository at that address.",
  apName: "Its name starts with ap-, which only Autopilot's own skills use. It cannot be added.",
  taken: (name: string) => `Another imported skill is already named ${name}. Remove it first to add this one.`,
  sameAt: (commit: string) => `It is in the library at commit ${commit.slice(0, 7)}.`,
  full: `The library holds ${MAX_IMPORTED} imported skills, the most it takes. Remove one to add another.`,
  gone: "This reading is no longer kept. Look at the address again.",
  copyGone: "Autopilot's copy of this skill cannot be read. Look at the address again.",
  unreadable: "The record of imported skills cannot be read, so nothing can be added or removed until it is mended.",
  noBucket: "Autopilot has nowhere to keep skills yet.",
  notImported: "There is no such imported skill.",
  busy: "Another change to the library came first. Try once more.",
  onTooMany: `At most ${MAX_IMPORTED_ON} imported skills can be on for one repository.`,
  notLive: "An imported skill switched on here is no longer in the library. Reload the page.",
  ownName: (name: string) => `This repository has a skill of its own named ${name}, so the imported one cannot be switched on here.`,
  ownUnknown: "Autopilot could not read this repository's own skills from GitHub, so it cannot check the names. Try again in a minute.",
  rateLimit: (minutes: number) =>
    `GitHub allows no more reads for now. Try again in ${minutes <= 1 ? "a minute" : `about ${minutes} minutes`}.`,
  github: "GitHub did not answer as expected. Try again in a minute.",
  notOnDefault: (repo: string) =>
    `That commit is not on the default branch of ${repo}, so Autopilot cannot tell it is that repository's own. Give the address at a branch or a tag.`,
  tooManyRefs: (repo: string, first: string) =>
    `${repo} has too many branches or tags that start with ${first} to tell which one the address names. Give the address at a commit of its default branch.`,
  tooBig: "GitHub sent more than Autopilot reads in one answer. Give the address of a smaller folder.",
  slow: "GitHub took too long. Try again.",
  tooLargeToKeep: "This folder takes more room to keep than Autopilot keeps for one skill. Give the address of a smaller folder.",
  pickGone: "That skill is no longer where the listing found it. Look at the address again.",
  wouldNotRead: "This change would leave the record of imported skills unreadable, so it was not made.",
} as const;

/** Where the oldest removed record is, or -1 when none is removed. */
function oldestRemoved(skills: readonly ImportedSkillRecord[]): number {
  let oldest = -1;
  skills.forEach((skill, index) => {
    if (skill.removed === undefined) return;
    if (oldest === -1 || Date.parse(skill.removed.at) < Date.parse(skills[oldest]!.removed!.at)) oldest = index;
  });
  return oldest;
}

/**
 * The records with room for one more: when MAX_IMPORTED_RECORDS are kept, the oldest removed one
 * goes. Live ones are at most MAX_IMPORTED, so there is always a removed one to drop.
 */
export function withRoom(skills: readonly ImportedSkillRecord[]): ImportedSkillRecord[] {
  const out = [...skills];
  while (out.length >= MAX_IMPORTED_RECORDS) {
    const oldest = oldestRemoved(out);
    if (oldest === -1) break;
    out.splice(oldest, 1);
  }
  return out;
}

/**
 * The most the record takes as JSON, in bytes: what the bucket reads of it. Fifty live records at
 * their longest take about a fifth of it.
 */
export const IMPORTED_BYTES = 1_000_000;

/**
 * The records as they may be written: the oldest removed ones go first until the document fits
 * IMPORTED_BYTES as JSON. Every write of the record goes through it, so many adds and removes of
 * long, multibyte texts never write a record its readers refuse.
 */
export function fitImported(skills: readonly ImportedSkillRecord[]): ImportedSkillRecord[] {
  const out = [...skills];
  const sizes = out.map(jsonBytes);
  // {"v":1,"skills":[...]}: the records, a comma between each.
  let total = 17 + sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, out.length - 1);
  while (total > IMPORTED_BYTES) {
    const oldest = oldestRemoved(out);
    if (oldest === -1) break;
    total -= sizes[oldest]! + 1;
    out.splice(oldest, 1);
    sizes.splice(oldest, 1);
  }
  return out;
}

/* ------------------------------------------------------------------ what a run is given */

/** An imported skill a run's input names: what the worker asks the control function for. */
export interface RunImport {
  name: string;
  owner: string;
  repo: string;
  /** The folder in the repository. */
  path: string;
  commit: string;
  /** The copy's hash. */
  copy: string;
}

export const runImportOf = (record: ImportedSkillRecord): RunImport => ({
  name: record.name,
  owner: record.source.owner,
  repo: record.source.repo,
  path: record.source.path,
  commit: record.commit,
  copy: record.copy,
});

export function readRunImports(value: unknown): RunImport[] | null {
  if (!Array.isArray(value) || value.length > MAX_IMPORTED_ON) return null;
  const out: RunImport[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const { name, owner, repo, path, commit, copy } = entry;
    if (typeof name !== "string" || !SKILL_FILE_NAME.test(name) || name.startsWith("ap-")) return null;
    const source = readSource({ owner, repo, path, ref: null });
    if (source === null || typeof commit !== "string" || !COMMIT.test(commit) || typeof copy !== "string" || !COPY_HASH.test(copy)) return null;
    if (out.some((one) => one.name === name)) return null;
    out.push({ name, owner: source.owner, repo: source.repo, path: source.path, commit, copy });
  }
  return out;
}

/* ------------------------------------------------------------------ the screens */

/** A row of the library's Imported part, in GET /api/settings/skills. */
export interface ImportedRow {
  name: string;
  /** The record's importIdOf: the form sends it back with a switch turned on, so it is on for this very add. */
  id?: string;
  description: string;
  source: SkillSource;
  commit: string;
  committedAt: string;
  addedBy: string;
  addedAt: string;
  /** The repositories it is on for, as owner/name. */
  on: string[];
  programs: number;
  /** How many ways outside the repository Codex's kept reading names. Left out: no reading kept. */
  reaches?: number;
  /** The source has a newer version: its commit and date. Left out: none known. */
  newer?: { commit: string; at: string };
  /** Who moved it to the version it is at, and when. Left out: it is at the version it was added at. */
  moved?: { by: string; at: string };
}

/** A file as Read it shows it: its text as written, or null when it is not text. */
export interface ShownSkillFile {
  path: string;
  program: boolean;
  bytes: number;
  text: string | null;
}

/**
 * GET /api/settings/skills/looks/:look and GET /api/settings/skills/imported/:name: everything a
 * skill brings, read from Autopilot's own copy.
 */
export interface SkillReadingData {
  /** The look's hash: Add sends it with the copy's. Null on an imported skill's own page. */
  look: string | null;
  name: string;
  description: string;
  source: SkillSource;
  commit: string;
  committedAt: string;
  licence: SkillLicence;
  asksToUse: string | null;
  counts: { files: number; bytes: number; programs: number };
  copy: string;
  files: ShownSkillFile[];
  /** On an imported skill's own page: who added it and when, and where it is on. */
  kept?: { addedBy: string; addedAt: string; on: string[]; moved?: { by: string; at: string; from: string } };
  /** On an imported skill's own page: a newer version the source has. Null: none known. */
  newer?: { commit: string; at: string } | null;
  /** On an imported skill's own page: added at a fixed version (never asked about), or a source that could not be read and when. */
  watch?: "fixed" | { goneOn: string } | null;
  /** On a reading: the same source and folder is in the library already, at this commit. */
  inLibrary?: { name: string; commit: string } | null;
  /** Why it cannot be added, when that is known before Add: the sentence Add would answer. */
  cannotAdd?: string | null;
  /** Codex's reading of this copy: kept, being made, failed, or none yet. */
  reading?: import("./skill-reading").ReadingView;
}

/** POST /api/settings/skills/look */
export interface LookRequest {
  address: string;
  /** Read it from a listing: that folder, at the listing's commit. */
  pick?: { path: string; commit: string };
}
/** A skill's folder: the look's key (and, from a skills.sh address, `shelf`). Several skills: the listing. */
export type LookAnswer = { look: string; shelf?: boolean } | { listing: SkillListing };

/** POST /api/settings/skills/imported: the two hashes, and nothing of the content. */
export interface AddImportRequest {
  look: string;
  copy: string;
}

/* ------------------------------------------------------------------ on the run's page */

/**
 * Why an imported skill was left out of a run. The worker finds the first four as it stages them;
 * the control function the last two as the run starts (RunSkills.importsMissing): the default
 * import gone from the library, or the library not read.
 */
export type ImportLeftOut = "relay" | "copy" | "repository" | "autopilot" | ImportMissing["why"];

/** An imported skill switched on that the run could not be given, said as the run starts. */
export interface ImportMissing {
  name: string;
  why: "removed" | "unread";
}

/** Why an imported skill was left out, as the end of a sentence. `one`: said of one skill. */
export function importLeftOutReason(why: ImportLeftOut, one: boolean): string {
  switch (why) {
    case "relay":
      return "in this run Claude's sign-in is within the agent's reach.";
    case "copy":
      return "Autopilot's copy could not be read whole, or did not match what was added.";
    case "repository":
      return `this repository has a skill of its own by ${one ? "that name" : "those names"}.`;
    case "autopilot":
      return `${one ? "its name starts" : "their names start"} with ap-, which only Autopilot's own skills use.`;
    case "removed":
      return `${one ? "it was" : "they were"} removed from the library before the run started.`;
    case "unread":
      return "Autopilot could not read its library of imported skills when the run started.";
  }
}

/** RunSkills.importsMissing as kept: each a name and why, at most MAX_IMPORTED_ON. Null: not that. */
export function readImportsMissing(value: unknown): ImportMissing[] | null {
  if (!Array.isArray(value) || value.length > MAX_IMPORTED_ON) return null;
  const out: ImportMissing[] = [];
  for (const one of value) {
    if (typeof one !== "object" || one === null) return null;
    const { name, why } = one as Record<string, unknown>;
    if (typeof name !== "string" || !SKILL_FILE_NAME.test(name) || (why !== "removed" && why !== "unread")) return null;
    if (out.some((kept) => kept.name === name)) return null;
    out.push({ name, why });
  }
  return out;
}

/** The run page's sentence for each imported skill left out, by why. */
export function importLeftOutText(names: readonly string[], why: ImportLeftOut): string {
  const list = names.join(", ");
  const one = names.length === 1;
  const subject = one ? `The imported skill ${list} was` : `The imported skills ${list} were`;
  return `${subject} left out: ${importLeftOutReason(why, one)}`;
}

/** "Uses the imported skill safe-migrations, from example-org/agent-skills at 8b41d07." */
export const importUsedText = (use: { name: string; source: string; commit: string }): string =>
  `Uses the imported skill ${use.name}, from ${use.source} at ${use.commit.slice(0, 7)}.`;
