import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_BINDINGS,
  DEFAULT_LIBRARY_SKILL,
  LIBRARY_SKILLS,
  MANIFEST_FILE,
  PLACEHOLDER_FALLBACKS,
  SKILLS_SAID,
  SKILLS_SETTINGS_KEY,
  SKILL_PLACEHOLDERS,
  bindingName,
  bindingsRefusal,
  checkRepoSkillSettings,
  chooseSkill,
  defaultRepoSkillSettings,
  defaultRunSkills,
  fillPlaceholders,
  isInvariantsPath,
  libraryEntryOf,
  modelKind,
  placeholdersIn,
  readBindings,
  readReviewAnswer,
  readRunSkills,
  readSkillManifest,
  readSkillsSettings,
  repoSkillSettingsIn,
  runSkillsOf,
  skillHeader,
  skillOwnerOf,
  type RoleBindings,
  type SkillManifest,
} from "../src/screens";

const SKILLS_DIR = fileURLToPath(new URL("../../../skills", import.meta.url));
const read = (...parts: string[]) => readFileSync(path.join(SKILLS_DIR, ...parts), "utf8");
const folders = () =>
  readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

/** Every text file of a library skill, by its path in the skill's folder. */
function textsOf(folder: string): Map<string, string> {
  const texts = new Map<string, string>();
  const walk = (rel: string) => {
    for (const entry of readdirSync(path.join(SKILLS_DIR, folder, rel), { withFileTypes: true })) {
      const inside = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(inside);
      else texts.set(inside, read(folder, inside));
    }
  };
  walk("");
  return texts;
}

const manifestOf = (folder: string): SkillManifest => {
  const manifest = readSkillManifest(read(folder, MANIFEST_FILE), folder);
  if (typeof manifest === "string") throw new Error(`${folder}: ${manifest}`);
  return manifest;
};

describe("the library in skills/", () => {
  it("is what LIBRARY_SKILLS says, the default first", () => {
    expect(folders()).toEqual(LIBRARY_SKILLS.map((skill) => skill.name).sort());
    expect(LIBRARY_SKILLS[0]!.name).toBe(DEFAULT_LIBRARY_SKILL);
    for (const folder of folders()) {
      expect(LIBRARY_SKILLS.find((skill) => skill.name === folder)).toEqual(libraryEntryOf(manifestOf(folder)));
    }
  });

  it("has a SKILL.md today's reader takes, by the folder's name, and every rubric it names", () => {
    for (const folder of folders()) {
      const header = skillHeader(read(folder, "SKILL.md"), folder);
      expect(header?.name).toBe(folder);
      expect(header!.description.length).toBeGreaterThan(40);
      for (const rubric of Object.values(manifestOf(folder).roles)) {
        expect(existsSync(path.join(SKILLS_DIR, folder, rubric!))).toBe(true);
      }
    }
  });

  it("uses only the placeholders its manifest names, all of them known", () => {
    for (const folder of folders()) {
      const manifest = manifestOf(folder);
      const used = new Set([...textsOf(folder).values()].flatMap(placeholdersIn));
      expect([...used].sort()).toEqual([...manifest.placeholders].sort());
      for (const name of used) expect(SKILL_PLACEHOLDERS).toContain(name);
    }
  });

  it("never tells the author to run a review, a reviewer's tool, git or a tracker, and names no team", () => {
    const forbidden = [
      /codex/i,
      /sub-?agent/i,
      /\bgit\b/i,
      /github/i,
      /\blinear\b/i,
      /\bgh\b/,
      /\b[A-Z]{2,5}-\d+\b/,
      /example-org|acme/i,
      /kafka/i,
      /stripe/i,
      /firebase/i,
      /\bECS\b/,
      /figma/i,
      /pull request/i,
    ];
    for (const folder of folders()) {
      for (const [file, text] of textsOf(folder)) {
        for (const word of forbidden) expect(`${folder}/${file}: ${word.test(text) ? word : ""}`).toBe(`${folder}/${file}: `);
      }
    }
  });

  it("has rubrics that end by asking for the exact block the reader takes, and whose example reads", () => {
    for (const folder of folders()) {
      for (const rubric of Object.values(manifestOf(folder).roles)) {
        const text = read(folder, rubric!);
        const example = /<autopilot-review>\n[^\n]+\n<\/autopilot-review>/.exec(text);
        expect(example).not.toBeNull();
        const answer = readReviewAnswer(`Some words first.\n\n${example![0]}`);
        expect(answer.verdict).toBe("request_changes");
        expect(answer.findings).toHaveLength(1);
        for (const word of ["critical", "high", "medium", "low", "security", "architecture", "bugs", "business_flow", "delivery"]) {
          expect(text).toContain(`"${word}"`);
        }
        expect(text).toContain("`same`");
        // The block is the last thing the rubric asks for.
        const last = text.slice(text.lastIndexOf("## "));
        expect(last.startsWith("## Your answer")).toBe(true);
      }
    }
  });
});

describe("a skill's manifest", () => {
  const good = {
    v: 1,
    name: "ap-thing",
    summary: "One line.",
    suits: ["feature"],
    roles: { codeReviewer: "reviewers/code.md" },
    placeholders: ["test"],
  };
  const of = (value: unknown, folder = "ap-thing") => readSkillManifest(JSON.stringify(value), folder);

  it("is read whole", () => {
    expect(of(good)).toEqual(good);
    expect(libraryEntryOf(of(good) as SkillManifest).roles).toEqual(["author", "codeReviewer"]);
  });

  it("is refused for an unknown key, a wrong name, or a value out of bounds", () => {
    expect(of({ ...good, extra: true })).toMatch(/unknown key/);
    expect(of(good, "ap-other")).toMatch(/folder/);
    expect(of({ ...good, name: "thing" }, "thing")).toMatch(/library/);
    expect(of({ ...good, v: 2 })).toMatch(/version/);
    expect(of({ ...good, summary: "a\nb" })).toMatch(/one line/);
    expect(of({ ...good, summary: "x".repeat(161) })).toMatch(/one line/);
    expect(of({ ...good, suits: [] })).toMatch(/suits/);
    expect(of({ ...good, suits: ["feature", "feature"] })).toMatch(/twice/);
    expect(of({ ...good, roles: { author: "reviewers/a.md" } })).toMatch(/not a reviewing role/);
    expect(of({ ...good, roles: { codeReviewer: "../code.md" } })).toMatch(/under reviewers/);
    expect(of({ ...good, placeholders: ["secret"] })).toMatch(/placeholders/);
    expect(readSkillManifest("{", "ap-thing")).toMatch(/JSON/);
    expect(readSkillManifest(" ".repeat(5_000), "ap-thing")).toMatch(/too large/);
  });
});

describe("placeholders", () => {
  it("are filled with the repository's values as code, or read as a sentence when not set", () => {
    const text = "Read {{invariants}}, then run {{test}}. Keep {{other}}.";
    expect(fillPlaceholders(text, { invariants: "docs/invariants.md", test: "npm test" })).toBe(
      "Read `docs/invariants.md`, then run `npm test`. Keep {{other}}.",
    );
    expect(fillPlaceholders(text, { invariants: null })).toBe(
      `Read ${PLACEHOLDER_FALLBACKS.invariants}, then run ${PLACEHOLDER_FALLBACKS.test}. Keep {{other}}.`,
    );
    expect(fillPlaceholders("{{test}}", { test: "a `b`" })).toBe("`a 'b'`");
    expect(placeholdersIn("{{a}} {{b}} {{a}}")).toEqual(["a", "b"]);
  });
});

describe("roles and their bindings", () => {
  const codex = { model: "default", effort: "high" };
  const withReviewers = (planReviewer: { model: string; effort: string }, codeReviewer = codex): RoleBindings => ({
    author: { ...DEFAULT_BINDINGS.author },
    planReviewer,
    codeReviewer,
  });

  it("default to Opus 5.6 at max writing, and Codex at high effort reviewing", () => {
    expect(DEFAULT_BINDINGS.author).toEqual({ model: "claude-opus-5-6", effort: "max" });
    expect(bindingName(DEFAULT_BINDINGS.author)).toBe("Opus 5.6 · Max effort");
    expect(bindingName(DEFAULT_BINDINGS.planReviewer)).toBe("Codex · High effort");
    expect(bindingsRefusal(DEFAULT_BINDINGS, false)).toBeNull();
  });

  it("know each model's kind", () => {
    expect(modelKind("claude-sonnet-5-5")).toBe("claude");
    expect(modelKind("default")).toBe("codex");
    expect(modelKind("gpt-0")).toBeNull();
  });

  it("refuse a reviewer of the author's kind unless the repository allows it, and never the author's own model", () => {
    const sonnet = { model: "claude-sonnet-5-5", effort: "high" };
    expect(bindingsRefusal(withReviewers(sonnet), false)).toMatch(/plan reviewer is a Claude model, like the author/);
    expect(bindingsRefusal(withReviewers(codex, sonnet), false)).toMatch(/code reviewer is a Claude model/);
    // Allowed, the kind passes, and Claude as a reviewer is still not built.
    expect(bindingsRefusal(withReviewers(sonnet), true)).toMatch(/Claude cannot review yet/);
    expect(bindingsRefusal(withReviewers({ model: "claude-opus-5-6", effort: "low" }), true)).toMatch(/same model as the author/);
    // An earlier Opus is another model, as kept: Claude as a reviewer is what is refused.
    expect(bindingsRefusal(withReviewers({ model: "claude-opus-5-5", effort: "low" }), true)).toMatch(/Claude cannot review yet/);
    expect(bindingsRefusal({ ...withReviewers(codex), author: { model: "default", effort: "high" } }, false)).toMatch(/author must be a Claude model/);
  });

  it("are read strictly: the author is Claude, each effort is its kind's", () => {
    expect(readBindings(DEFAULT_BINDINGS)).toEqual(DEFAULT_BINDINGS);
    expect(readBindings({ ...DEFAULT_BINDINGS, author: codex })).toBeNull();
    expect(readBindings({ ...DEFAULT_BINDINGS, planReviewer: { model: "default", effort: "max" } })).toBeNull();
    expect(readBindings({ ...DEFAULT_BINDINGS, codeReviewer: { model: "nope", effort: "high" } })).toBeNull();
    expect(readBindings(null)).toBeNull();
  });
});

describe("a repository's settings for skills", () => {
  const save = (change: Record<string, unknown>) => checkRepoSkillSettings({ ...defaultRepoSkillSettings(), ...change });

  it("default to ap-feature, nothing off, no invariants, the default bindings, kept at one key", () => {
    expect(defaultRepoSkillSettings()).toEqual({
      off: [],
      defaultSkill: "ap-feature",
      bindings: DEFAULT_BINDINGS,
      invariants: null,
      sameKindAllowed: false,
    });
    expect(SKILLS_SETTINGS_KEY).toBe("config/skills/settings.json");
  });

  it("are checked when saved, with a sentence for each refusal", () => {
    expect(save({}).ok).toBe(true);
    expect(save({ invariants: "docs/invariants.md" })).toEqual({ ok: true, value: { ...defaultRepoSkillSettings(), invariants: "docs/invariants.md" } });
    expect(save({ off: ["ap-feature"] })).toEqual({ ok: false, why: SKILLS_SAID.defaultOff });
    expect(save({ off: ["ap-gone"] })).toEqual({ ok: false, why: SKILLS_SAID.unknownSkill });
    expect(save({ defaultSkill: "team-task" })).toEqual({ ok: false, why: SKILLS_SAID.unknownSkill });
    expect(save({ invariants: "../etc/passwd" })).toEqual({ ok: false, why: SKILLS_SAID.invariants });
    expect(save({ bindings: { author: DEFAULT_BINDINGS.author } })).toEqual({ ok: false, why: SKILLS_SAID.bindings });
    const sameKind = save({ bindings: { ...DEFAULT_BINDINGS, codeReviewer: { model: "claude-haiku-5-5", effort: "low" } } });
    expect(sameKind.ok).toBe(false);
    expect(checkRepoSkillSettings("x")).toEqual({ ok: false, why: SKILLS_SAID.unreadable });
  });

  it("take a plain path in the repository for the invariants", () => {
    for (const good of ["INVARIANTS.md", "docs/invariants.md", ".claude/skills/task/references/invariants.md"]) expect(isInvariantsPath(good)).toBe(true);
    expect(isInvariantsPath(".git/config")).toBe(false);
    expect(isInvariantsPath("./a.md")).toBe(false);
    expect(isInvariantsPath("a/../b")).toBe(false);
    expect(isInvariantsPath("/abs")).toBe(false);
    expect(isInvariantsPath("a//b")).toBe(false);
    expect(isInvariantsPath("x".repeat(201))).toBe(false);
  });

  it("are read from the bucket per repository, the defaults for one it does not name", () => {
    const kept = { ...defaultRepoSkillSettings(), invariants: "docs/inv.md", by: "someone", at: "2026-12-11T10:00:00.000Z" };
    const doc = readSkillsSettings({ v: 1, repos: { "acme/api": kept } });
    expect(doc).not.toBeNull();
    expect(repoSkillSettingsIn(doc, "Acme/API").invariants).toBe("docs/inv.md");
    expect(repoSkillSettingsIn(doc, "acme/web")).toEqual(defaultRepoSkillSettings());
    expect(repoSkillSettingsIn(null, "acme/api")).toEqual(defaultRepoSkillSettings());
  });

  it("mend a skill gone from the library, and refuse a document that cannot be read", () => {
    const at = "2026-12-11T10:00:00.000Z";
    const doc = readSkillsSettings({ v: 1, repos: { "acme/api": { ...defaultRepoSkillSettings(), off: ["ap-gone"], defaultSkill: "ap-gone", by: "a", at } } });
    expect(doc?.repos["acme/api"]).toMatchObject({ off: [], defaultSkill: "ap-feature" });
    expect(readSkillsSettings({ v: 2, repos: {} })).toBeNull();
    expect(readSkillsSettings({ v: 1, repos: { "Acme/API": { ...defaultRepoSkillSettings(), by: "a", at } } })).toBeNull();
    expect(readSkillsSettings({ v: 1, repos: { "acme/api": { ...defaultRepoSkillSettings(), by: "a", at: "never" } } })).toBeNull();
  });
});

describe("what a run's input carries about skills", () => {
  it("is the repository's settings and the ticket's pick, and reads back", () => {
    const skills = runSkillsOf(defaultRepoSkillSettings(), "team-task");
    expect(readRunSkills(JSON.parse(JSON.stringify(skills)))).toEqual(skills);
    expect(runSkillsOf(defaultRepoSkillSettings(), undefined).picked).toBeNull();
    expect(defaultRunSkills()).toEqual({ ...defaultRepoSkillSettings(), picked: null });
  });

  it("gives the reviewers the repository only when it says true: absent or false is off, anything else is refused", () => {
    expect(defaultRunSkills().reviewersReadRepository).toBeUndefined();
    const on = runSkillsOf({ ...defaultRepoSkillSettings(), reviewersReadRepository: true }, null);
    expect(readRunSkills(JSON.parse(JSON.stringify(on)))?.reviewersReadRepository).toBe(true);
    const checked = checkRepoSkillSettings({ ...defaultRepoSkillSettings(), reviewersReadRepository: true });
    expect(checked).toMatchObject({ ok: true, value: { reviewersReadRepository: true } });
    const off = readRunSkills({ ...defaultRunSkills(), reviewersReadRepository: false });
    expect(off).toBeDefined();
    expect(off).not.toHaveProperty("reviewersReadRepository");
    for (const odd of ["true", 1, null]) {
      expect(checkRepoSkillSettings({ ...defaultRepoSkillSettings(), reviewersReadRepository: odd })).toEqual({ ok: false, why: SKILLS_SAID.unreadable });
      // A run's input that says so is not read: the worker goes by the defaults, where it is off.
      expect(readRunSkills({ ...defaultRunSkills(), reviewersReadRepository: odd })).toBeUndefined();
    }
  });

  it("is left out when it cannot be read: the worker goes by the defaults", () => {
    expect(readRunSkills(undefined)).toBeUndefined();
    expect(readRunSkills({ ...defaultRunSkills(), picked: "Bad Name" })).toBeUndefined();
    expect(readRunSkills({ ...defaultRunSkills(), off: ["ap-feature"] })).toBeUndefined();
  });
});

describe("which skill a run uses", () => {
  const settings = (picked: string | null, change: { off?: string[]; defaultSkill?: string } = {}) => ({
    picked,
    off: change.off ?? [],
    defaultSkill: change.defaultSkill ?? "ap-feature",
  });
  const library = ["ap-feature", "ap-bugfix"];

  it("is a picked library skill, with its own rubrics", () => {
    expect(chooseSkill(settings("ap-bugfix"), ["team-task"], library)).toEqual({
      skill: "ap-bugfix",
      owner: "autopilot",
      why: "picked",
      fallback: null,
      rubric: "ap-bugfix",
    });
  });

  it("is a picked repository skill, judged with the default library skill's rubrics", () => {
    expect(chooseSkill(settings("team-task", { defaultSkill: "ap-bugfix" }), ["team-task"], library)).toEqual({
      skill: "team-task",
      owner: "repository",
      why: "picked",
      fallback: null,
      rubric: "ap-bugfix",
    });
  });

  it("under Autopilot decides, prefers the repository's skills, and falls to the default library skill", () => {
    expect(chooseSkill(settings(null), ["team-task", "other"], library)).toEqual({
      skill: null,
      owner: "repository",
      why: "repository",
      fallback: "ap-feature",
      rubric: "ap-feature",
    });
    expect(chooseSkill(settings(null), [], library)).toEqual({ skill: "ap-feature", owner: "autopilot", why: "default", fallback: null, rubric: "ap-feature" });
  });

  it("goes as if none was picked when the pick is switched off or gone, and says which", () => {
    expect(chooseSkill(settings("ap-bugfix", { off: ["ap-bugfix"] }), [], library)).toEqual({
      skill: "ap-feature",
      owner: "autopilot",
      why: "default",
      fallback: null,
      rubric: "ap-feature",
      missed: { skill: "ap-bugfix", why: "off" },
    });
    expect(chooseSkill(settings("ap-old"), ["team-task"], library).missed).toEqual({ skill: "ap-old", why: "gone" });
    expect(chooseSkill(settings("team-task"), [], library)).toMatchObject({ skill: "ap-feature", why: "default", missed: { skill: "team-task", why: "gone" } });
  });

  it("falls to ap-feature when the repository's default is gone, and to no skill when nothing is on", () => {
    expect(chooseSkill(settings(null, { defaultSkill: "ap-gone" }), [], library)).toMatchObject({ skill: "ap-feature", why: "default" });
    expect(chooseSkill(settings(null, { off: ["ap-feature", "ap-bugfix"] }), [], library)).toEqual({
      skill: null,
      owner: null,
      why: "none",
      fallback: null,
      rubric: "ap-feature",
    });
  });

  it("names the owner of a skill by its name", () => {
    expect(skillOwnerOf("ap-feature")).toBe("autopilot");
    expect(skillOwnerOf("team-task")).toBe("repository");
  });
});
