import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  LIBRARY_SKILL_NAME,
  MANIFEST_FILE,
  MAX_REPO_SKILLS,
  bindingName,
  chooseSkill,
  defaultRunSkills,
  fillPlaceholders,
  readSkillManifest,
  skillHeader,
  skillOwnerOf,
  suiteCommand,
  skillLineText,
  type ImportsStaged,
  type RoleBinding,
  type RunSkills,
  type SkillLine,
  type SkillPlaceholder,
  type SkillUse,
  type TestSuite,
} from "@autopilot/core";
import {
  copyCanonical,
  headerOfCopy,
  readSkillCopy,
  type ImportLeftOut,
  type ImportedGiven,
  type RunImport,
} from "@autopilot/core/screens";
import { isThroughRelay, type ThroughRelay } from "./claude-access";

/**
 * The repository's skills, for Claude Code (docs/sessions.md, step 1).
 *
 * A repository keeps its skills in `.claude/skills/<name>/SKILL.md`, with whatever files a
 * skill uses beside it. Claude Code runs with `--setting-sources user`, so it loads nothing
 * from the repository's own `.claude` folder, its skills included: the worker copies them into
 * the agent's `~/.claude/skills`, where a user's skills load from.
 *
 * They are read from the runner's clone, which is the base commit as GitHub has it (the agent
 * cannot touch it, and `.claude/**` is a path no run changes, so a person wrote every skill).
 * Even so only what a skill needs is taken: folders and regular files, never a link (a link
 * could point the runner at its own environment, where the tokens are), with plain names, up to
 * a few hundred kilobytes. A SKILL.md keeps only the name and description of its frontmatter:
 * what else a skill's frontmatter can say (tools it may use without asking, hooks, a model) is
 * not the repository's to decide, as with its settings.
 *
 * The runner writes them to a folder of its own, and the agent copies that into its home as
 * itself, so the runner never writes into a folder the agent owns.
 */

const MAX_FILES = 200;
const MAX_BYTES = 1_000_000;
const MAX_FILE_BYTES = 256_000;
const MAX_DEPTH = 6;
/** A skill's folder: its name as Claude Code takes one. */
const SKILL_FOLDER = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
/** Any other name in a skill: plain characters, not hidden, no "." or "..". */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

export interface StagedSkills {
  /** The skills staged, by name, in order. */
  names: string[];
  /** Skills found and not staged, each with why. */
  leftOut: string[];
}

interface Found {
  /** Its path inside the skill's folder, "/"-separated. */
  rel: string;
  bytes: Buffer;
  /** A program the agent may run: kept as one. Only an imported skill says so; a repository's are written as plain files. */
  program?: boolean;
}

/**
 * Writes one skill's files into `staging/<name>`, and nowhere else: a path that would land
 * outside that folder is refused before anything of the skill is written.
 */
async function writeSkill(staging: string, name: string, files: readonly Found[]): Promise<void> {
  const folder = path.resolve(staging, name);
  if (path.dirname(folder) !== path.resolve(staging)) throw new Error("a skill's folder must be inside the staging folder");
  const targets = files.map((file) => {
    const target = path.resolve(folder, ...file.rel.split("/"));
    if (!target.startsWith(`${folder}${path.sep}`)) throw new Error("a skill's file must be inside its folder");
    return target;
  });
  for (const [i, file] of files.entries()) {
    const target = targets[i]!;
    await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    await writeFile(target, file.bytes, { mode: file.program ? 0o755 : 0o644, flag: "wx" });
  }
}

/**
 * Reads the skills in `repo/.claude/skills` and writes those that can be given to `staging`,
 * one folder each. Writes nothing when there are none.
 */
export async function stageSkills(repo: string, staging: string): Promise<StagedSkills> {
  const root = path.join(repo, ".claude", "skills");
  // Neither folder may be a link: lstat looks at the name itself.
  for (const folder of [path.join(repo, ".claude"), root]) {
    const stat = await lstat(folder).catch(() => null);
    if (!stat?.isDirectory()) return { names: [], leftOut: [] };
  }
  const names: string[] = [];
  const leftOut: string[] = [];
  let files = 0;
  let bytes = 0;
  let looked = 0;
  const entries = (await readdir(root, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      leftOut.push(`${oneLine(entry.name)}: is a link`);
      continue;
    }
    if (!entry.isDirectory()) continue;
    if (!SKILL_FOLDER.test(entry.name)) {
      leftOut.push(`${oneLine(entry.name)}: not a name a skill can have`);
      continue;
    }
    // Only the first folders that hold a SKILL.md are looked at: Autopilot's pages read the same
    // ones (MAX_REPO_SKILLS), so the names they check are all the names a run could give.
    const skillFile = await lstat(path.join(root, entry.name, "SKILL.md")).catch(() => null);
    if (skillFile !== null && !skillFile.isDirectory() && ++looked > MAX_REPO_SKILLS) {
      leftOut.push(`${entry.name}: more skills than a run is given`);
      continue;
    }
    const found: Found[] = [];
    const why = await collect(path.join(root, entry.name), "", 0, found);
    if (why) {
      leftOut.push(`${entry.name}: ${why}`);
      continue;
    }
    const skill = found.find((file) => file.rel === "SKILL.md");
    if (!skill) {
      leftOut.push(`${entry.name}: no SKILL.md`);
      continue;
    }
    const front = skillFrontmatter(skill.bytes.toString("utf8"), entry.name);
    if (front === null) {
      leftOut.push(`${entry.name}: its SKILL.md has no name and description to read`);
      continue;
    }
    skill.bytes = Buffer.from(front.text, "utf8");
    const size = found.reduce((sum, file) => sum + file.bytes.length, 0);
    if (files + found.length > MAX_FILES || bytes + size > MAX_BYTES) {
      leftOut.push(`${entry.name}: more than the skills given to a run may hold in all`);
      continue;
    }
    if (names.includes(front.name)) {
      leftOut.push(`${entry.name}: another skill has the name ${front.name}`);
      continue;
    }
    // Names that start with ap- are Autopilot's own (its library, below): the repository's
    // skill by such a name would pass for one of them.
    if (skillOwnerOf(front.name) === "autopilot") {
      leftOut.push(`${entry.name}: its name, ${front.name}, starts with ap-, which only Autopilot's own skills use`);
      continue;
    }
    files += found.length;
    bytes += size;
    await writeSkill(staging, front.name, found);
    names.push(front.name);
  }
  return { names, leftOut };
}

/** Collects a skill's files below `dir`. Says why when the skill cannot be given. */
async function collect(dir: string, rel: string, depth: number, found: Found[]): Promise<string | null> {
  if (depth > MAX_DEPTH) return "its folders are nested too deep";
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const name = entry.name;
    const inside = rel === "" ? name : `${rel}/${name}`;
    if (!SEGMENT.test(name)) {
      // A hidden file (.DS_Store, .gitkeep) is not part of a skill. Any other odd name is.
      if (name.startsWith(".")) continue;
      return `the name ${oneLine(inside)} is not plain`;
    }
    const full = path.join(dir, name);
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) return `${inside} is a link`;
    if (stat.isDirectory()) {
      const why = await collect(full, inside, depth + 1, found);
      if (why) return why;
      continue;
    }
    if (!stat.isFile()) return `${inside} is not a regular file`;
    if (stat.size > MAX_FILE_BYTES) return `${inside} is larger than a skill's file may be`;
    if (found.length >= MAX_FILES) return "it has more files than a run is given";
    found.push({ rel: inside, bytes: await readPlain(full) });
  }
  return null;
}

/** A regular file's bytes, never through a link (O_NOFOLLOW), and never more than a skill's file may hold. */
async function readPlain(file: string): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error(`${file} is not a small regular file`);
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * A SKILL.md with only the name and description in its frontmatter, and its body as it was.
 * The name is the frontmatter's when it is one Claude Code takes, or else the folder's. Null
 * when there is no frontmatter, or no description in it (see skillHeader in core).
 */
export function skillFrontmatter(text: string, folder: string): { name: string; text: string } | null {
  const header = skillHeader(text, folder);
  if (!header) return null;
  // JSON's strings are YAML's double-quoted strings: whatever the description holds, it stays one.
  return { name: header.name, text: `---\nname: ${header.name}\ndescription: ${JSON.stringify(header.description)}\n---\n${header.body}` };
}

const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, "?").slice(0, 100);

/* ------------------------------------------------------------------ Autopilot's library */

/**
 * Autopilot's own skills (core's skill-library.ts), placed beside the repository's: read from
 * the image's folder (library.ts) into the same staging folder, so the agent copies them into its
 * ~/.claude/skills with the repository's. Never into the repository's tree: nothing placed here
 * can be committed.
 *
 * Each skill is read as the repository's are (no link, plain names, small files), its manifest
 * strictly. The author is given SKILL.md and the files beside it, with their placeholders filled
 * (fillPlaceholders); not the manifest, and not `reviewers/`, the rubrics its reviewers are given. A skill
 * switched off for the repository is carried and not placed.
 */
export interface StagedLibrary {
  /** The library's skills the image carries and can be read, switched off or not, by name. */
  carried: string[];
  /** The skills placed, by name, in order. */
  names: string[];
  /** Skills found and not placed (switched off ones are not), each with why. */
  leftOut: string[];
}

export async function stageLibrary(
  dir: string,
  staging: string,
  options: { off: readonly string[]; values: Partial<Record<SkillPlaceholder, string | null>> },
): Promise<StagedLibrary> {
  const out: StagedLibrary = { carried: [], names: [], leftOut: [] };
  const stat = await lstat(dir).catch(() => null);
  if (!stat?.isDirectory()) return out;
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    if (!entry.isDirectory() || !LIBRARY_SKILL_NAME.test(entry.name)) continue;
    const name = entry.name;
    const found: Found[] = [];
    const why = await collect(path.join(dir, name), "", 0, found);
    if (why) {
      out.leftOut.push(`${name}: ${why}`);
      continue;
    }
    const manifestFile = found.find((file) => file.rel === MANIFEST_FILE);
    const manifest = manifestFile ? readSkillManifest(manifestFile.bytes.toString("utf8"), name) : "it has no manifest";
    if (typeof manifest === "string") {
      out.leftOut.push(`${name}: ${manifest}`);
      continue;
    }
    const given = found.filter((file) => file.rel !== MANIFEST_FILE && !file.rel.startsWith("reviewers/"));
    const skill = given.find((file) => file.rel === "SKILL.md");
    const front = skill ? skillFrontmatter(fillPlaceholders(skill.bytes.toString("utf8"), options.values), name) : null;
    if (!skill || front === null || front.name !== name) {
      out.leftOut.push(`${name}: its SKILL.md has no name and description to read, or another name`);
      continue;
    }
    out.carried.push(name);
    if (options.off.includes(name)) continue;
    for (const file of given) {
      const bytes =
        file === skill
          ? Buffer.from(front.text, "utf8")
          : file.rel.endsWith(".md")
            ? Buffer.from(fillPlaceholders(file.bytes.toString("utf8"), options.values), "utf8")
            : file.bytes;
      const target = path.join(staging, name, ...file.rel.split("/"));
      await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
      await writeFile(target, bytes, { mode: 0o644 });
    }
    out.names.push(name);
  }
  return out;
}

/**
 * The values a library skill's placeholders are filled with: the repository's invariants file
 * (Settings → Skills) and the command of its whole suite (the registry). Each is a value, never
 * an instruction: one that is not one short plain line is taken as not set, and fillPlaceholders
 * shows the rest as code.
 */
export function placeholderValues(invariants: string | null, test: string | null): Record<SkillPlaceholder, string | null> {
  const plain = (value: string | null) =>
    value !== null && value.trim() !== "" && value.length <= 300 && !/[\u0000-\u001f\u007f`]/.test(value) ? value.trim() : null;
  return { invariants: plain(invariants), test: plain(test) };
}

/** The run's line on its skill (core's skill-events.ts): which skill, and who holds each role. */
export function skillLineOf(use: SkillUse, skills: Pick<RunSkills, "bindings">, author: RoleBinding): SkillLine {
  return {
    skill: use.skill,
    owner: use.owner,
    why: use.why,
    fallback: use.fallback,
    ...(use.fallbackImported ? { fallbackImported: true as const } : {}),
    rubric: use.rubric,
    missed: use.missed ?? null,
    author: bindingName(author),
    planReviewer: bindingName(skills.bindings.planReviewer),
    codeReviewer: bindingName(skills.bindings.codeReviewer),
  };
}

/** The title of the `run` event that carries the skill line. */
export function skillLineTitle(line: SkillLine): string {
  if (line.missed) {
    const { skill, why } = line.missed;
    if (why === "off") return `The skill ${skill} is switched off for this repository`;
    if (why === "gone") return `The skill ${skill} is not available`;
    if (why === "removed") return `The imported skill ${skill} was removed from the library`;
    return `The imported skill ${skill} was left out`;
  }
  if (line.why === "repository") return "Claude Code picks the repository's skill that fits";
  if (line.skill === null) return "Claude Code uses no skill";
  if (line.owner === "imported") return `Claude Code uses the imported skill ${line.skill}`;
  return line.owner === "autopilot" ? `Claude Code uses Autopilot's skill ${line.skill}` : `Claude Code uses the skill ${line.skill}`;
}

/**
 * The skill line's event, as the activity shows it: its title, and its note. A run that loads an
 * imported skill first says where it is from (its meta) and why, in a few words, as drawn; every
 * other run's note is the line itself.
 */
export function skillLineEvent(line: SkillLine): { title: string; meta?: string; note: string } {
  const title = skillLineTitle(line);
  if (!line.missed && line.owner === "imported" && line.skill !== null) {
    const given = (line.imported ?? []).find((one) => one.name === line.skill);
    return {
      title,
      ...(given ? { meta: `${given.source} at ${given.commit.slice(0, 7)}` } : {}),
      note: line.why === "picked" ? "Picked for this ticket on the Send sheet." : "This repository's default skill, when Autopilot decides.",
    };
  }
  return { title, note: skillLineText(line) };
}

/**
 * What a run goes by for skills: its input's (RunInput.skills), or the defaults for an input from
 * before there were any. The ticket's pick is the input's, or else the one the worker was told.
 */
export function runSkillsFor(given: RunSkills | undefined, claudeSkill: string | undefined): RunSkills {
  const skills = given ?? defaultRunSkills(null);
  return { ...skills, picked: skills.picked ?? claudeSkill ?? null };
}

/** The command of a repository's whole suite, as Autopilot runs it: the `{{test}}` placeholder's value. */
export const testCommandOf = (suite: TestSuite | null): string | null => (suite ? suiteCommand(suite) : null);

/** Which skill a run uses, from what it was given: see chooseSkill. */
export const skillUseOf = (skills: RunSkills, repo: readonly string[], library: readonly string[], imports?: ImportsStaged): SkillUse =>
  chooseSkill(skills, repo, library, imports);

/* ------------------------------------------------------------------ imported skills */

/** An imported skill the run's input names, with its copy as the control function handed it (null: none came). */
export interface ImportHanded {
  run: RunImport;
  value: unknown;
}

export interface StagedImports {
  /** Staged, each with its source and commit, for the run page's line. */
  given: ImportedGiven[];
  /** Left out, each with why: the run page says so. */
  leftOut: { name: string; why: ImportLeftOut }[];
}

/**
 * Stages the imported skills a run was given (docs/skills-from-outside.md), as a repository's own
 * are staged: only the name and description of SKILL.md's top block, files only inside the
 * skill's folder, a program kept as one, nothing in the repository's tree.
 *
 * Only with the relay's verdict (claude-access.ts, throughRelay): without it every import is left
 * out, before anything of it is read. Each copy is checked as if nothing were trusted: against its
 * key, then every path, size and count by the rules a Look checks, then its name. One whose name a
 * skill of the repository has, or that starts with ap-, is left out too.
 */
export async function stageImported(
  verdict: ThroughRelay | null,
  handed: readonly ImportHanded[],
  staging: string,
  taken: { repo: readonly string[]; library: readonly string[] },
): Promise<StagedImports> {
  const out: StagedImports = { given: [], leftOut: [] };
  if (!isThroughRelay(verdict)) {
    out.leftOut = handed.map(({ run }) => ({ name: run.name, why: "relay" as const }));
    return out;
  }
  for (const { run, value } of handed) {
    const leave = (why: ImportLeftOut) => out.leftOut.push({ name: run.name, why });
    if (run.name.startsWith("ap-")) {
      leave("autopilot");
      continue;
    }
    if (taken.repo.includes(run.name) || taken.library.includes(run.name)) {
      leave("repository");
      continue;
    }
    const read = value === null || value === undefined ? null : readSkillCopy(value);
    if (read === null || "why" in read || createHash("sha256").update(copyCanonical(read.files), "utf8").digest("hex") !== run.copy) {
      leave("copy");
      continue;
    }
    const folder = run.path === "" ? run.repo : run.path.split("/").pop()!;
    const header = headerOfCopy(read.files, folder);
    const front = "why" in header ? null : skillFrontmatter(header.text, folder);
    if (front === null || "why" in header || front.name !== run.name || out.given.some((one) => one.name === run.name)) {
      leave("copy");
      continue;
    }
    const files: Found[] = read.files.map((file) => ({
      rel: file.path,
      bytes: file.path === "SKILL.md" ? Buffer.from(front.text, "utf8") : Buffer.from(file.data),
      program: file.program,
    }));
    try {
      await writeSkill(staging, run.name, files);
    } catch {
      leave("copy");
      continue;
    }
    out.given.push({ name: run.name, source: `${run.owner}/${run.repo}`, commit: run.commit });
  }
  return out;
}
