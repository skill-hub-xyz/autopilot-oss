import { describe, expect, it } from "vitest";
import {
  ADDRESS_SAID,
  IMPORT_LIMITS,
  LISTING_LIMIT,
  LISTING_SAID,
  TREE_SAID,
  findSkillFolders,
  holdsPlugin,
  parseSkillAddress,
  type TreeEntry,
} from "../src/index";

/**
 * Step 3 of skills from outside (docs/skills-from-outside.md): a folder of several skills is
 * listed from its one recursive tree, each skill folder checked on its own; and a skills.sh
 * address is taken by its form alone, for the GitHub repository its parts name.
 */

const SHA = "a".repeat(40);
const blob = (path: string, size = 10, mode = "100644"): TreeEntry => ({ path, mode, type: "blob", size, sha: SHA });
const tree = (path: string): TreeEntry => ({ path, mode: "040000", type: "tree", sha: SHA });

describe("a skills.sh address", () => {
  it.each([
    ["skills.sh/example-org/agent-skills", { owner: "example-org", repo: "agent-skills", kind: "root", parts: [], shelf: { site: "skills.sh", skill: null } }],
    ["https://skills.sh/example-org/agent-skills/safe-migrations", { owner: "example-org", repo: "agent-skills", kind: "root", shelf: { skill: "safe-migrations" } }],
    ["https://www.skills.sh/example-org/agent-skills/safe-migrations/", { repo: "agent-skills", shelf: { skill: "safe-migrations" } }],
    ["WWW.Skills.SH/example-org/agent-skills/safe-migrations?tab=1#x", { shelf: { skill: "safe-migrations" } }],
    ["skills.sh/example-org/agent-skills/safe-migrations/security/scanner", { shelf: { skill: "safe-migrations" } }],
  ])("takes %s as the repository its parts name", (typed, want) => {
    expect(parseSkillAddress(typed)).toMatchObject(want);
  });

  it.each([
    ["skills.sh", ADDRESS_SAID.shelfNoRepo],
    ["https://skills.sh/", ADDRESS_SAID.shelfNoRepo],
    ["skills.sh/example-org", ADDRESS_SAID.shelfNoRepo],
    ["skills.sh/docs/cli", ADDRESS_SAID.shelfNoRepo],
    ["skills.sh/agent/claude-code", ADDRESS_SAID.shelfNoRepo],
    ["skills.sh/About/x", ADDRESS_SAID.shelfNoRepo],
    ["skills.sh/_next/static/x", ADDRESS_SAID.shelfNoRepo],
    ["skills.sh/example-org/agent-skills/a/b", ADDRESS_SAID.shelfNoRepo],
    ["skills.sh/example-org/agent-skills/a/security/x/y", ADDRESS_SAID.shelfNoRepo],
    ["skills.sh/example-org//agent-skills", ADDRESS_SAID.shelfNoRepo],
    ["http://skills.sh/example-org/agent-skills", ADDRESS_SAID.http],
    ["https://someone@skills.sh/example-org/agent-skills", ADDRESS_SAID.login],
    ["skills.sh/example-org/agent%2Fskills", ADDRESS_SAID.encoded],
    ["skills.sh.example.com/example-org/agent-skills", ADDRESS_SAID.shelf],
    ["evil-skills.sh/example-org/agent-skills", ADDRESS_SAID.shelf],
  ])("refuses %j in words", (typed, said) => {
    expect(parseSkillAddress(typed)).toBe(said);
  });

  it.each(["skills.sh/example-org/../x", "skills.sh/.hidden/x", "skills.sh/example-org/agent-skills/a$b"])("refuses a part outside the plain rule: %s", (typed) => {
    expect(parseSkillAddress(typed)).toMatch(/is not plain/);
  });
});

describe("the skill folders a tree holds", () => {
  it("finds every folder with a SKILL.md directly in it, by path, and checks each on its own entries", () => {
    const found = findSkillFolders(
      [
        blob("README.md"),
        tree("skills"),
        tree("skills/b"),
        blob("skills/b/SKILL.md", 20),
        blob("skills/b/run.sh", 5, "100755"),
        tree("skills/a"),
        blob("skills/a/SKILL.md", 30),
        tree("skills/a/notes"),
        blob("skills/a/notes/SKILL.md.txt"),
        blob("docs/guide.md"),
      ],
      false,
    );
    if ("why" in found) throw new Error(found.why);
    expect(found.found).toBe(2);
    expect(found.folders.map((folder) => folder.path)).toEqual(["skills/a", "skills/b"]);
    expect(found.folders[1]!.checked).toEqual({
      files: [
        { path: "SKILL.md", program: false, size: 20, sha: SHA },
        { path: "run.sh", program: true, size: 5, sha: SHA },
      ],
    });
  });

  it("lists a folder that breaks a rule, with the rule in words, and a hidden folder as not plain", () => {
    const found = findSkillFolders(
      [
        blob("big/SKILL.md"),
        blob("big/data.bin", IMPORT_LIMITS.fileBytes + 1),
        blob("linked/SKILL.md"),
        { path: "linked/tool", mode: "120000", type: "blob", size: 4, sha: SHA },
        blob(".claude/skills/own/SKILL.md"),
        blob("many/SKILL.md"),
        ...Array.from({ length: IMPORT_LIMITS.files }, (_, i) => blob(`many/f${i}.md`)),
      ],
      false,
    );
    if ("why" in found) throw new Error(found.why);
    const why = Object.fromEntries(found.folders.map((folder) => [folder.path, "why" in folder.checked ? folder.checked.why : null]));
    expect(why).toEqual({
      ".claude/skills/own": TREE_SAID.part(".claude/skills/own"),
      big: TREE_SAID.fileBytes("data.bin"),
      linked: TREE_SAID.link("tool"),
      many: TREE_SAID.files(IMPORT_LIMITS.files + 1),
    });
  });

  it("finds a skill inside another skill's folder too; the outer one's files include its own", () => {
    const found = findSkillFolders([blob("outer/SKILL.md"), blob("outer/inner/SKILL.md"), blob("outer/inner/x.md")], false);
    if ("why" in found) throw new Error(found.why);
    expect(found.folders.map((folder) => [folder.path, "files" in folder.checked ? folder.checked.files.length : 0])).toEqual([
      ["outer", 3],
      ["outer/inner", 2],
    ]);
  });

  it("finds skill folders at most as deep as a skill's own folders may go", () => {
    const deep = `${Array.from({ length: IMPORT_LIMITS.depth }, (_, i) => `d${i}`).join("/")}`;
    const found = findSkillFolders([blob(`${deep}/SKILL.md`), blob(`${deep}/too/SKILL.md`)], false);
    if ("why" in found) throw new Error(found.why);
    expect(found.folders.map((folder) => folder.path)).toEqual([deep]);
  });

  it("lists at most the first sixty by path, and counts them all", () => {
    const entries = Array.from({ length: 75 }, (_, i) => blob(`skills/s${String(i).padStart(2, "0")}/SKILL.md`)).reverse();
    const found = findSkillFolders(entries, false);
    if ("why" in found) throw new Error(found.why);
    expect(found.found).toBe(75);
    expect(found.folders).toHaveLength(LISTING_LIMIT);
    expect(found.folders[0]!.path).toBe("skills/s00");
    expect(found.folders.at(-1)!.path).toBe("skills/s59");
    expect(LISTING_SAID.more(75)).toBe("75 skills were found here. The first 60 by folder are listed: give a narrower address to see the rest.");
  });

  it("refuses a tree GitHub cut short, and a tree with no skill in it, in words", () => {
    expect(findSkillFolders([blob("a/SKILL.md")], true)).toEqual({ why: LISTING_SAID.truncated });
    expect(findSkillFolders([blob("README.md"), blob("SKILL.md.bak"), tree("SKILL.md")], false)).toEqual({ why: LISTING_SAID.none });
  });

  it("notices a Claude Code plugin's folder", () => {
    expect(holdsPlugin([tree("plugins/x/.claude-plugin"), blob("plugins/x/.claude-plugin/plugin.json")])).toBe(true);
    expect(holdsPlugin([blob(".claude-plugin")])).toBe(false);
    expect(holdsPlugin([blob("skills/a/SKILL.md")])).toBe(false);
  });
});

describe("the listing's words", () => {
  it("names the repositories that already have a skill by that name, in one sentence", () => {
    expect(LISTING_SAID.repoHas(["example-org/web"], "pdf")).toBe("example-org/web has a skill named pdf, so this one could not be switched on there.");
    expect(LISTING_SAID.repoHas(["example-org/backend", "example-org/mobile", "example-org/web"], "pdf")).toBe(
      "example-org/backend, example-org/mobile and example-org/web each have a skill named pdf, so this one could not be switched on there.",
    );
  });
});
