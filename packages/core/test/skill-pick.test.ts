import { describe, expect, it } from "vitest";
import {
  SKILLS_SAID,
  checkRepoSkillSettings,
  chooseSkill,
  defaultRepoSkillSettings,
  defaultRunSkills,
  importSentences,
  missedText,
  readRunSkills,
  readSkillLine,
  readSkillsSettings,
  repoSkillSettingsIn,
  runSkillsOf,
  skillLineText,
  type SkillLine,
} from "../src/index";

/**
 * Step 5 of skills from outside (docs/skills-from-outside.md): an imported skill picked on the
 * Send sheet, or chosen as a repository's default, among what the run staged. It never judges.
 */

const library = ["ap-feature", "ap-bugfix"];
const COMMIT = "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b";
const settings = (picked: string | null, change: { imported?: string[]; defaultImport?: string; defaultSkill?: string; off?: string[] } = {}) => ({
  picked,
  off: change.off ?? [],
  defaultSkill: change.defaultSkill ?? "ap-feature",
  imported: change.imported ?? ["safe-migrations"],
  ...(change.defaultImport ? { defaultImport: change.defaultImport } : {}),
});
const staged = { given: ["safe-migrations"], leftOut: [] };
const leftOut = (why: "relay" | "copy" | "repository") => ({ given: [], leftOut: [{ name: "safe-migrations", why }] });

describe("a picked imported skill", () => {
  it("is loaded first when it was staged, owned as imported, and judged by the default skill of Autopilot's", () => {
    expect(chooseSkill(settings("safe-migrations", { defaultSkill: "ap-bugfix" }), ["team-task"], library, staged)).toEqual({
      skill: "safe-migrations",
      owner: "imported",
      why: "picked",
      fallback: null,
      rubric: "ap-bugfix",
    });
  });

  it("is a missed pick, with why, when the relay's verdict was missing or its copy did not match", () => {
    for (const why of ["relay", "copy"] as const) {
      expect(chooseSkill(settings("safe-migrations"), [], library, leftOut(why))).toEqual({
        skill: "ap-feature",
        owner: "autopilot",
        why: "default",
        fallback: null,
        rubric: "ap-feature",
        missed: { skill: "safe-migrations", why },
      });
    }
  });

  it("is a missed pick when it was removed from the library (still on, not given) or switched off since (gone)", () => {
    expect(chooseSkill(settings("safe-migrations"), [], library).missed).toEqual({ skill: "safe-migrations", why: "removed" });
    expect(chooseSkill(settings("safe-migrations", { imported: [] }), [], library).missed).toEqual({ skill: "safe-migrations", why: "gone" });
  });

  it("goes to the repository's own skill of that name, the import left out apart, never both", () => {
    const use = chooseSkill(settings("safe-migrations"), ["safe-migrations"], library, leftOut("repository"));
    expect(use).toMatchObject({ skill: "safe-migrations", owner: "repository", why: "picked" });
    expect(use.missed).toBeUndefined();
  });

  it("chooses only among what was staged: a name given to no run is never used", () => {
    expect(chooseSkill(settings("other-skill"), [], library, staged)).toMatchObject({ skill: "ap-feature", missed: { skill: "other-skill", why: "gone" } });
  });
});

describe("a default imported skill", () => {
  it("is used when Autopilot decides and the repository has no skill of its own, with the kept default's rubrics", () => {
    expect(chooseSkill(settings(null, { defaultImport: "safe-migrations", defaultSkill: "ap-bugfix" }), [], library, staged)).toEqual({
      skill: "safe-migrations",
      owner: "imported",
      why: "default",
      fallback: null,
      rubric: "ap-bugfix",
    });
  });

  it("falls to the default skill of Autopilot's when it was left out", () => {
    expect(chooseSkill(settings(null, { defaultImport: "safe-migrations" }), [], library, leftOut("relay"))).toEqual({
      skill: "ap-feature",
      owner: "autopilot",
      why: "default",
      fallback: null,
      rubric: "ap-feature",
    });
  });

  it("is the fallback after the repository's own skills, or else Autopilot's", () => {
    expect(chooseSkill(settings(null, { defaultImport: "safe-migrations" }), ["team-task"], library, staged)).toEqual({
      skill: null,
      owner: "repository",
      why: "repository",
      fallback: "safe-migrations",
      fallbackImported: true,
      rubric: "ap-feature",
    });
    const left = chooseSkill(settings(null, { defaultImport: "safe-migrations" }), ["team-task"], library, leftOut("copy"));
    expect(left).toMatchObject({ fallback: "ap-feature" });
    expect(left).not.toHaveProperty("fallbackImported");
  });

  it("does not change a picked skill of Autopilot's, nor its rubrics", () => {
    expect(chooseSkill(settings("ap-bugfix", { defaultImport: "safe-migrations" }), [], library, staged)).toMatchObject({ skill: "ap-bugfix", rubric: "ap-bugfix" });
  });
});

describe("the setting", () => {
  const base = { ...defaultRepoSkillSettings(), imported: ["safe-migrations"] };

  it("is kept beside the default skill of Autopilot's, and only when it is switched on", () => {
    expect(checkRepoSkillSettings({ ...base, defaultImport: "safe-migrations" })).toEqual({
      ok: true,
      value: { ...base, defaultImport: "safe-migrations" },
    });
    expect(checkRepoSkillSettings({ ...base, defaultImport: "other" })).toEqual({ ok: false, why: SKILLS_SAID.defaultImportOff });
    expect(checkRepoSkillSettings({ ...defaultRepoSkillSettings(), defaultImport: "safe-migrations" })).toEqual({ ok: false, why: SKILLS_SAID.defaultImportOff });
    expect(checkRepoSkillSettings({ ...base, defaultImport: 3 })).toEqual({ ok: false, why: SKILLS_SAID.unreadable });
  });

  it("reads settings from before the same, and a kept default no longer on as none", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const before = readSkillsSettings({ v: 1, repos: { "example-org/web": { ...base, by: "dev-lee", at } } });
    // Saved before ids: each name stands for the record of that name in the library when it was saved.
    expect(repoSkillSettingsIn(before, "example-org/web")).toEqual({ ...base, importedUpTo: at });
    const odd = readSkillsSettings({ v: 1, repos: { "example-org/web": { ...defaultRepoSkillSettings(), defaultImport: "safe-migrations", by: "dev-lee", at } } });
    expect(odd).not.toBeNull();
    expect(repoSkillSettingsIn(odd, "example-org/web")).not.toHaveProperty("defaultImport");
  });

  it("travels in a run's input, and an input from before has none", () => {
    const skills = runSkillsOf({ ...base, defaultImport: "safe-migrations" }, "safe-migrations");
    expect(readRunSkills(JSON.parse(JSON.stringify(skills)))).toMatchObject({ defaultImport: "safe-migrations", picked: "safe-migrations" });
    expect(readRunSkills(defaultRunSkills(null))).not.toHaveProperty("defaultImport");
  });
});

describe("the run page's line", () => {
  const roles = { author: "Opus 5.5 · Max effort", planReviewer: "Codex · High effort", codeReviewer: "Codex · High effort" };
  const imported = [{ name: "safe-migrations", source: "example-org/agent-skills", commit: COMMIT }];
  const line = (part: Partial<SkillLine>): SkillLine => ({ skill: null, owner: null, why: "none", fallback: null, rubric: "ap-feature", missed: null, ...roles, ...part });

  it("says a picked import as drawn, with its source and commit, and the kept rubrics", () => {
    const picked = line({ skill: "safe-migrations", owner: "imported", why: "picked", imported });
    expect(skillLineText(picked)).toBe(
      "Uses the imported skill safe-migrations, from example-org/agent-skills at 8b41d07. Written by Opus 5.5 · Max effort. Plan and code reviewed by Codex · High effort, with ap-feature's rubrics.",
    );
    // Said once: not again when Claude Code's skill event names it.
    expect(importSentences(picked, ["safe-migrations"])).toEqual([]);
    expect(readSkillLine(JSON.parse(JSON.stringify(picked)))).toEqual(picked);
  });

  it("says a missed import once, first, with why, and never again as left out", () => {
    const missed = line({ skill: "ap-feature", owner: "autopilot", why: "default", missed: { skill: "safe-migrations", why: "relay" }, importsLeftOut: [{ name: "safe-migrations", why: "relay" }] });
    expect(skillLineText(missed)).toMatch(
      /^The imported skill safe-migrations picked for this ticket was left out: in this run Claude's sign-in is within the agent's reach\. Uses Autopilot's skill ap-feature\./,
    );
    expect(importSentences(missed, [])).toEqual([]);
    expect(missedText({ skill: "safe-migrations", why: "removed" })).toBe("The imported skill safe-migrations picked for this ticket was removed from the library.");
    expect(missedText({ skill: "safe-migrations", why: "copy" })).toMatch(/copy could not be read whole/);
    expect(readSkillLine(JSON.parse(JSON.stringify(missed)))?.missed).toEqual({ skill: "safe-migrations", why: "relay" });
  });

  it("names a default import as the repository's fallback", () => {
    const fallback = line({ owner: "repository", why: "repository", fallback: "safe-migrations", fallbackImported: true, imported });
    expect(skillLineText(fallback)).toMatch(/^Claude uses the repository's skill that fits, or else the imported skill safe-migrations\./);
    expect(readSkillLine(JSON.parse(JSON.stringify(fallback)))).toEqual(fallback);
    // A fallback that is not a library name is read only when it says it is imported.
    const { fallbackImported: _no, ...plain } = fallback;
    expect(readSkillLine(plain)).toBeUndefined();
  });

  it("reads a line from before the same", () => {
    const before = line({ skill: "ap-feature", owner: "autopilot", why: "default" });
    expect(readSkillLine(before)).toEqual(before);
    expect(readSkillLine({ ...before, missed: { skill: "x", why: "lost" } })).toBeUndefined();
  });
});
