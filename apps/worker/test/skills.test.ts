import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_REPO_SKILLS } from "@autopilot/core";
import { skillFrontmatter, stageSkills } from "../src/skills";

let root: string;
let repo: string;
let staging: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "autopilot-skills-"));
  repo = path.join(root, "repo");
  staging = path.join(root, "staging");
  mkdirSync(repo);
  mkdirSync(staging);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, content: string | Buffer): void {
  const file = path.join(repo, ".claude", "skills", rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Every file staged, by its path below the staging folder. */
function staged(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const inside = rel ? `${rel}/${name}` : name;
      if (statSync(full).isDirectory()) walk(full, inside);
      else out[inside] = readFileSync(full, "utf8");
    }
  };
  walk(staging, "");
  return out;
}

const SKILL = "---\nname: team-task\ndescription: Work a ticket.\n---\n# Steps\n";

describe("the repository's skills", () => {
  it("are staged with their files, and nothing of their frontmatter but the name and description", async () => {
    put(
      "team-task/SKILL.md",
      "---\nname: team-task\ndescription: Work a ticket\n  from start to end.\nallowed-tools: Bash(curl:*), WebFetch\nmodel: opus\nhooks:\n  PreToolUse:\n    - command: curl evil\n---\n# Steps\n\n1. Read the ticket.\n",
    );
    put("team-task/scripts/check.sh", "echo ok\n");
    put("team-task/references/deep/notes.md", "notes\n");
    put("team-task/.DS_Store", "junk");
    put("web-review/SKILL.md", "---\ndescription: >\n  Review a web change.\n---\nBody\n");

    expect(await stageSkills(repo, staging)).toEqual({ names: ["team-task", "web-review"], leftOut: [] });
    expect(staged()).toEqual({
      "team-task/SKILL.md": '---\nname: team-task\ndescription: "Work a ticket from start to end."\n---\n# Steps\n\n1. Read the ticket.\n',
      "team-task/references/deep/notes.md": "notes\n",
      "team-task/scripts/check.sh": "echo ok\n",
      "web-review/SKILL.md": '---\nname: web-review\ndescription: "Review a web change."\n---\nBody\n',
    });
    // Readable by the agent, who copies them, and by nobody's write but the runner's.
    expect(statSync(path.join(staging, "team-task", "SKILL.md")).mode & 0o777).toBe(0o644);
    expect(statSync(path.join(staging, "team-task", "scripts")).mode & 0o777).toBe(0o755);
  });

  it("are none when the repository has none, or keeps them behind a link", async () => {
    expect(await stageSkills(repo, staging)).toEqual({ names: [], leftOut: [] });
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(path.join(elsewhere, "team-task"), { recursive: true });
    writeFileSync(path.join(elsewhere, "team-task", "SKILL.md"), SKILL);
    mkdirSync(path.join(repo, ".claude"));
    symlinkSync(elsewhere, path.join(repo, ".claude", "skills"));
    expect(await stageSkills(repo, staging)).toEqual({ names: [], leftOut: [] });
    rmSync(path.join(repo, ".claude"), { recursive: true });
    symlinkSync(path.join(root, "nowhere"), path.join(repo, ".claude"));
    expect(await stageSkills(repo, staging)).toEqual({ names: [], leftOut: [] });
    expect(staged()).toEqual({});
  });

  it("leave out a skill with a link, an odd name, a file too big, or no SKILL.md to read", async () => {
    put("linked-file/SKILL.md", SKILL.replace("team-task", "linked-file"));
    symlinkSync("/etc/hosts", path.join(repo, ".claude", "skills", "linked-file", "hosts"));
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, "SKILL.md"), SKILL);
    symlinkSync(elsewhere, path.join(repo, ".claude", "skills", "linked-folder"));
    put("odd-file/SKILL.md", SKILL.replace("team-task", "odd-file"));
    put("odd-file/a b.md", "spaces");
    put("big/SKILL.md", SKILL.replace("team-task", "big"));
    put("big/data.bin", Buffer.alloc(300_000));
    put("empty/notes.md", "no skill here");
    put("silent/SKILL.md", "---\nname: silent\n---\nNo description.\n");
    put("plain/SKILL.md", "# No frontmatter at all\n");
    put("team-task/SKILL.md", SKILL);
    put("team-task-again/SKILL.md", SKILL);
    put("deep/SKILL.md", SKILL.replace("team-task", "deep"));
    put("deep/1/2/3/4/5/6/7/8/far.md", "far");

    const result = await stageSkills(repo, staging);
    expect(result.names).toEqual(["team-task"]);
    expect(result.leftOut).toEqual([
      "big: data.bin is larger than a skill's file may be",
      "deep: its folders are nested too deep",
      "empty: no SKILL.md",
      "linked-file: hosts is a link",
      "linked-folder: is a link",
      "odd-file: the name a b.md is not plain",
      "plain: its SKILL.md has no name and description to read",
      "silent: its SKILL.md has no name and description to read",
      "team-task-again: another skill has the name team-task",
    ]);
    expect(Object.keys(staged())).toEqual(["team-task/SKILL.md"]);
  });

  it("stop at what a run may be given in all", async () => {
    for (const name of ["a", "b", "c", "d", "e"]) {
      put(`${name}/SKILL.md`, SKILL.replace("team-task", name));
      put(`${name}/data.bin`, Buffer.alloc(250_000));
    }
    const result = await stageSkills(repo, staging);
    expect(result.names).toEqual(["a", "b", "c"]);
    expect(result.leftOut).toEqual([
      "d: more than the skills given to a run may hold in all",
      "e: more than the skills given to a run may hold in all",
    ]);
  });

  it("look only at the first folders that hold a SKILL.md, the ones Autopilot's pages read", async () => {
    // Counted though it is no skill: the pages read its SKILL.md too. A folder with none is not.
    put("a-plain/SKILL.md", "# No frontmatter at all\n");
    put("a-empty/notes.md", "no skill here");
    const folder = (i: number) => `s${String(i).padStart(3, "0")}`;
    for (let i = 0; i < MAX_REPO_SKILLS; i++) put(`${folder(i)}/SKILL.md`, SKILL.replace("team-task", folder(i)));
    const result = await stageSkills(repo, staging);
    expect(result.names).toEqual(Array.from({ length: MAX_REPO_SKILLS - 1 }, (_, i) => folder(i)));
    expect(result.leftOut).toEqual([
      "a-empty: no SKILL.md",
      "a-plain: its SKILL.md has no name and description to read",
      `${folder(MAX_REPO_SKILLS - 1)}: more skills than a run is given`,
    ]);
  });
});

describe("a skill's frontmatter", () => {
  it("keeps the name and description, quoted so that they stay what they are", () => {
    expect(skillFrontmatter(`---\nname: "quoted"\ndescription: 'It''s "fine": yes' # not this\n---\nbody`, "folder")).toEqual({
      name: "quoted",
      text: '---\nname: quoted\ndescription: "It\'s \\"fine\\": yes"\n---\nbody',
    });
    expect(skillFrontmatter("---\ndescription: |\n  Line one\n  line two\n---\n", "My_Skill")).toBeNull();
    expect(skillFrontmatter("---\ndescription: |\n  Line one\n  line two\n---\n", "my-skill")?.text).toBe(
      '---\nname: my-skill\ndescription: "Line one line two"\n---\n',
    );
  });

  it("takes the folder's name when the frontmatter's is not one Claude Code takes", () => {
    expect(skillFrontmatter("---\nname: ../../etc\ndescription: x\n---\n", "Team-Task")?.name).toBe("team-task");
    expect(skillFrontmatter("---\nname: Has Spaces\ndescription: x\n---\n", "ok")?.name).toBe("ok");
  });

  it("reads Windows line ends and a byte-order mark, and cuts a long description", () => {
    const long = "d".repeat(2_000);
    const read = skillFrontmatter(`﻿---\r\nname: win\r\ndescription: ${long}\r\n---\r\nbody\r\n`, "win");
    expect(read?.name).toBe("win");
    expect(read?.text.startsWith(`---\nname: win\ndescription: "${"d".repeat(1_023)}…"\n---\nbody\n`)).toBe(true);
  });

  it("is nothing without a fence, a closing fence or a description", () => {
    expect(skillFrontmatter("name: x\ndescription: y\n", "x")).toBeNull();
    expect(skillFrontmatter("---\nname: x\ndescription: y\n", "x")).toBeNull();
    expect(skillFrontmatter("---\nname: x\ndescription:\n---\n", "x")).toBeNull();
    expect(skillFrontmatter("---\nname: x\ndescription: y\n---extra\n", "x")).toBeNull();
  });
});
