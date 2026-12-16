import { MAX_REPOSITORIES, REPO_KINDS, type RepoKind, type RepoTarget, type TestSuite } from "./repos";

/**
 * Settings, Repositories: the repositories Autopilot works on, as an admin enters them. One
 * document in the bucket, config/repositories.json (apps/api/src/web/settings/repositories.ts).
 * Every save is checked here, whole, and so is what is read back: a list that fails is not used.
 */

export const REPO_LIMITS = {
  what: 200,
  prefix: 24,
  command: 300,
  flags: 200,
  path: 200,
  protectedPaths: 50,
  minutes: 120,
} as const;

/** The short name a repository goes by in the web app: small letters, digits and dashes. */
export const REPO_KEY = /^[a-z][a-z0-9-]{0,23}$/;
/** GitHub's own rules for an account's name and a repository's. */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const LINE_BREAK = /[\r\n\u2028\u2029]/;
/** A control character, or a mark that does not show: no real path or command has one. */
const HIDDEN = /[\p{Cc}\p{Cf}]/u;

export type RepoListCheck = { ok: true; value: RepoTarget[] } | { ok: false; why: string };

/** Here rather than from hmac.ts: the web app checks a form with this file, in a browser. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A path inside the repository: not absolute, never above its root. */
const insideRepo = (path: string): boolean =>
  path !== "" && !path.startsWith("/") && !path.startsWith("~") && !path.split("/").includes("..") && !HIDDEN.test(path);

function suiteOf(value: unknown, name: string): TestSuite | string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) return `Say how ${name} runs its tests, or leave its tests out.`;
  const minutes = value.minutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > REPO_LIMITS.minutes) {
    return `Give ${name}'s tests a time from 1 to ${REPO_LIMITS.minutes} minutes.`;
  }
  let database: { migrations: string } | undefined;
  if (value.database !== undefined && value.database !== null) {
    const migrations = isRecord(value.database) ? text(value.database.migrations) : "";
    if (!insideRepo(migrations) || migrations.length > REPO_LIMITS.path) {
      return `The migrations folder of ${name} has to be a folder inside the repository.`;
    }
    database = { migrations };
  }
  const extra = database ? { database } : {};
  if (value.runner === "jest") {
    const command = text(value.command);
    const install = text(value.install);
    if (command === "" || install === "") return `Give ${name}'s test command and its install command.`;
    if ([command, install].some((one) => one.length > REPO_LIMITS.command || HIDDEN.test(one))) {
      return `${name}'s commands are one line each, ${REPO_LIMITS.command} characters at most.`;
    }
    return { runner: "jest", command, install, minutes, ...extra };
  }
  if (value.runner === "go") {
    const flags = text(value.flags);
    if (flags.length > REPO_LIMITS.flags || HIDDEN.test(flags)) {
      return `${name}'s go test flags are one line, ${REPO_LIMITS.flags} characters at most.`;
    }
    return { runner: "go", flags, minutes, ...extra };
  }
  return `Say whether ${name}'s tests run with npm or with go.`;
}

/** One repository as entered, checked. A sentence for the person when it cannot be taken. */
export function checkRepository(value: unknown): RepoTarget | string {
  if (!isRecord(value)) return "A repository could not be read.";
  const owner = text(value.owner);
  const name = text(value.name);
  if (!OWNER.test(owner) || !NAME.test(name)) return "Name each repository as owner/name, as GitHub writes it.";
  const full = `${owner}/${name}`;
  const key = text(value.key);
  if (!REPO_KEY.test(key)) {
    return `Give ${full} a short name of small letters, digits and dashes, starting with a letter, 24 characters at most.`;
  }
  const kind = value.kind as RepoKind;
  if (!REPO_KINDS.includes(kind)) return `Say what sort of code ${full} holds.`;
  const prefix = text(value.prefix) || null;
  if (prefix !== null && (prefix.length > REPO_LIMITS.prefix || HIDDEN.test(prefix))) {
    return `${full}'s title prefix is one line, ${REPO_LIMITS.prefix} characters at most.`;
  }
  const what = text(value.what).replace(/\s+/g, " ");
  if (what === "" || what.length > REPO_LIMITS.what) {
    return `Say in a few words what ${full} holds, ${REPO_LIMITS.what} characters at most.`;
  }
  const tests = suiteOf(value.tests, full);
  if (typeof tests === "string") return tests;
  const listed = value.protected ?? [];
  if (!Array.isArray(listed)) return `List ${full}'s protected paths one to a line.`;
  const paths = [...new Set(listed.map(text).filter((path) => path !== ""))];
  if (paths.length > REPO_LIMITS.protectedPaths) return `${full} can have ${REPO_LIMITS.protectedPaths} protected paths at most.`;
  const wrong = paths.find((path) => !insideRepo(path) || path.length > REPO_LIMITS.path || LINE_BREAK.test(path));
  if (wrong !== undefined) return `The protected path "${wrong.slice(0, 40)}" of ${full} has to be a path inside the repository.`;
  return { prefix, owner, name, key, kind, what, ...(tests ? { tests } : {}), protected: paths };
}

/**
 * The whole list as entered, checked: each repository, and that no two share a name, a short
 * name, or a title prefix (nor one prefix begins another, so a title always picks one).
 */
export function checkRepositories(value: unknown): RepoListCheck {
  if (!Array.isArray(value)) return { ok: false, why: "The repositories could not be read." };
  if (value.length > MAX_REPOSITORIES) return { ok: false, why: `Autopilot works on ${MAX_REPOSITORIES} repositories at most.` };
  const list: RepoTarget[] = [];
  for (const one of value) {
    const checked = checkRepository(one);
    if (typeof checked === "string") return { ok: false, why: checked };
    const full = `${checked.owner}/${checked.name}`;
    const same = list.find((other) => `${other.owner}/${other.name}`.toLowerCase() === full.toLowerCase());
    if (same) return { ok: false, why: `${full} is in the list twice.` };
    const key = list.find((other) => other.key === checked.key);
    if (key) return { ok: false, why: `${key.owner}/${key.name} and ${full} have the same short name, ${checked.key}.` };
    const lower = checked.prefix?.toLowerCase();
    const clash =
      lower === undefined
        ? undefined
        : list.find((other) => {
            const theirs = other.prefix?.toLowerCase();
            return theirs !== undefined && (theirs.startsWith(lower) || lower.startsWith(theirs));
          });
    if (clash) return { ok: false, why: `The title prefixes of ${clash.owner}/${clash.name} and ${full} begin the same way: a title would not say which.` };
    list.push(checked);
  }
  return { ok: true, value: list };
}
