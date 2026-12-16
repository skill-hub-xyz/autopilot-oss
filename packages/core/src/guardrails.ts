import { repositories } from "./repos";

/**
 * Product doc, guardrails: never "edit protected paths (CI workflows, infra, end-to-end
 * tests) without an escalation question", and "Protected paths per repo. A diff touching
 * them stops".
 *
 * Each repository's own protected paths are part of its setting (repos.ts).
 *
 * M0 has no escalation questions yet, so a diff that touches a protected path ends the run
 * as "blocked" and nothing is pushed.
 */

/**
 * Applies to every repository.
 *
 * The doc names CI workflows. This list is wider on purpose: everything under .github
 * (workflows, the actions they call, code owners), and the files that instruct or
 * configure coding agents. A change to those runs commands on other people's machines or
 * steers later runs, so an unattended run does not propose one.
 */
export const PROTECTED_EVERYWHERE: readonly string[] = [
  ".github/**",
  "**/.claude/**",
  "**/.mcp.json",
  "**/CLAUDE.md",
  "**/CLAUDE.local.md",
  "**/AGENTS.md",
];

/** The doc sets no size limit. These stop a runaway change from becoming a pull request. */
export const MAX_CHANGED_FILES = 60;
export const MAX_PATCH_BYTES = 1_000_000;
/** The files a change adds or rewrites, added together, at the size git stores them. */
export const MAX_CHANGE_BYTES = 5_000_000;

/**
 * What a run may not change in the repository with this name: what no run changes anywhere,
 * and what Settings, Repositories protects in that one (repos.ts).
 */
export function protectedPatternsFor(repoName: string): string[] {
  return [...PROTECTED_EVERYWHERE, ...(repositories().find((target) => target.name === repoName)?.protected ?? [])];
}

/**
 * Glob match on repository paths. `**` crosses folders, `*` stays inside one folder name.
 * A pattern without a wildcard matches that exact path.
 */
export function matchesPattern(path: string, pattern: string): boolean {
  const escaped = pattern
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === "**/") return "(?:.*/)?";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      return part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  // The "s" flag lets a wildcard match a line break. Without it a file name with a line
  // break in it would match no pattern at all, and so pass as unprotected.
  return new RegExp(`^${escaped}$`, "s").test(normalisePath(path));
}

/**
 * Paths with a character in the name that does not show: a line break, another control
 * character, a zero-width or text-direction mark. No real file has one, and such a name is
 * how a path slips past a pattern, forges a line in a report, or reads as another name.
 */
export function oddPaths(paths: readonly string[]): string[] {
  return paths.filter((path) =>
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(path),
  );
}

/**
 * A name as a Mac may compare it. A developer's Mac ignores letter case, and it folds
 * letters by Unicode's rules: there, `claude.md` is `CLAUDE.md`, and `.mcp.j` + long s +
 * `on` is `.mcp.json`. This goes further than a Mac does (it also reads full-width letters
 * as plain ones), which only means a strange look-alike name is stopped too.
 */
function comparable(path: string): string {
  return path.normalize("NFKC").toUpperCase().toLowerCase();
}

/**
 * The changed paths that a run is not allowed to touch, compared the way a Mac would.
 */
export function findProtected(paths: readonly string[], patterns: readonly string[]): string[] {
  const wanted = patterns.map(comparable);
  return paths.filter((path) => wanted.some((pattern) => matchesPattern(comparable(path), pattern)));
}

function normalisePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}
