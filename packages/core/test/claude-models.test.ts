import { describe, expect, it } from "vitest";
import {
  CHECK_CLAUDE,
  CLAUDE_MODELS,
  CONFLICTS_CLAUDE,
  DEFAULT_CLAUDE,
  EARLIER_CLAUDE_MODELS,
  QUICK_CLAUDE_MODEL,
  bindingName,
  bindingsRefusal,
  checkRepoSkillSettings,
  claudeChoiceName,
  claudeModelName,
  currentClaudeChoice,
  currentClaudeModel,
  currentRunSkills,
  defaultClaude,
  defaultRepoSkillSettings,
  defaultRunSkills,
  isClaudeModel,
  isOfferedClaudeModel,
  readRunSkills,
  readSkillsSettings,
  repoSkillSettingsIn,
  setKeptClaudeModels,
  trustHandedClaudeModels,
  usageGroupName,
  usageModelWords,
} from "../src/screens";

const codex = { model: "default", effort: "high" };
const at = "2026-12-01T10:00:00.000Z";

describe("the models a person picks from", () => {
  it("are Opus 5.6, Sonnet 5.6 and Haiku 5.5, in that order, and the 5.5 Opus and Sonnet are no longer offered", () => {
    expect(CLAUDE_MODELS.map((model) => model.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);
    expect(CLAUDE_MODELS.map((model) => model.name)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
    expect(isOfferedClaudeModel("claude-opus-5-5")).toBe(false);
    expect(isOfferedClaudeModel("claude-sonnet-5-5")).toBe(false);
  });

  it("start a run on Opus 5.6 at max, a conflict fix on Sonnet 5.6 at high, the repository check on Sonnet 5.6 at medium, the sign-in check on Haiku 5.5", () => {
    expect(DEFAULT_CLAUDE).toEqual({ model: "claude-opus-5-6", effort: "max" });
    expect(CONFLICTS_CLAUDE).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    expect(CHECK_CLAUDE).toEqual({ model: "claude-sonnet-5-6", effort: "medium" });
    expect(QUICK_CLAUDE_MODEL).toBe("claude-haiku-5-5");
    for (const model of [DEFAULT_CLAUDE.model, CONFLICTS_CLAUDE.model, CHECK_CLAUDE.model, QUICK_CLAUDE_MODEL]) {
      expect(isOfferedClaudeModel(model)).toBe(true);
    }
  });
});

describe("earlier models", () => {
  it("each name the model that took its place, and every way on ends on the list, without a loop", () => {
    expect(EARLIER_CLAUDE_MODELS.map((model) => [model.id, model.next])).toEqual([
      ["claude-opus-5-5", "claude-opus-5-6"],
      ["claude-sonnet-5-5", "claude-sonnet-5-6"],
    ]);
    const ids = [...CLAUDE_MODELS, ...EARLIER_CLAUDE_MODELS].map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const earlier of EARLIER_CLAUDE_MODELS) {
      expect(ids).toContain(earlier.next);
      expect(isOfferedClaudeModel(earlier.id)).toBe(false);
      expect(isOfferedClaudeModel(currentClaudeModel(earlier.id))).toBe(true);
    }
  });

  it("stay known (rule a), so what was started with one reads as it is", () => {
    for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]) {
      expect(isClaudeModel(id)).toBe(true);
    }
    expect(isClaudeModel("claude-opus-4-1")).toBe(false);
    expect(isClaudeModel("claude-opus-5-5[1m]")).toBe(false);
    expect(isClaudeModel(undefined)).toBe(false);
  });

  it("are named by their own names (rule b), never as Claude or by their ids", () => {
    expect(claudeModelName("claude-opus-5-5")).toBe("Opus 5.5");
    expect(claudeModelName("claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(claudeModelName("claude-opus-5-6")).toBe("Opus 5.6");
    expect(claudeChoiceName({ model: "claude-sonnet-5-5", effort: "high" })).toBe("Sonnet 5.5 · High effort");
    expect(bindingName({ model: "claude-opus-5-5", effort: "max" })).toBe("Opus 5.5 · Max effort");
    expect(usageModelWords("anthropic", "claude-opus-5-5")).toBe("Opus 5.5");
    expect(usageGroupName({ company: "anthropic", model: "claude-sonnet-5-5", effort: "high" })).toBe("Sonnet 5.5 · High effort");
    // One Autopilot never knew is still not taken for a known one.
    expect(usageModelWords("anthropic", "claude-opus-4-1")).toBe("Claude");
  });

  it("mean the model that took its place in a new choice (rule c), the effort and skill kept", () => {
    expect(currentClaudeModel("claude-opus-5-5")).toBe("claude-opus-5-6");
    expect(currentClaudeModel("claude-sonnet-5-5")).toBe("claude-sonnet-5-6");
    expect(currentClaudeModel("claude-opus-5-6")).toBe("claude-opus-5-6");
    expect(currentClaudeModel("claude-haiku-5-5")).toBe("claude-haiku-5-5");
    expect(currentClaudeModel("claude-opus-4-1")).toBeNull();
    expect(currentClaudeModel(null)).toBeNull();
    expect(currentClaudeChoice({ model: "claude-opus-5-5", effort: "high", skill: "ap-bug" })).toEqual({ model: "claude-opus-5-6", effort: "high", skill: "ap-bug" });
    expect(currentClaudeChoice({ model: "claude-sonnet-5-5", effort: "low" })).toEqual({ model: "claude-sonnet-5-6", effort: "low" });
  });
});

describe("a repository's skill settings with an earlier author", () => {
  const settings = (author: { model: string; effort: string }, reviewer = codex) => ({
    ...defaultRepoSkillSettings(),
    bindings: { author, planReviewer: reviewer, codeReviewer: codex },
  });

  it("are saved as the model that took its place, the effort kept (rule c)", () => {
    const saved = checkRepoSkillSettings(settings({ model: "claude-opus-5-5", effort: "high" }));
    expect(saved.ok && saved.value.bindings.author).toEqual({ model: "claude-opus-5-6", effort: "high" });
  });

  it("read as the model that took its place, for Settings, the Send sheet and a new run, with nothing saved again", () => {
    const doc = readSkillsSettings({ v: 1, repos: { "acme/api": { ...settings({ model: "claude-sonnet-5-5", effort: "xhigh" }), by: "someone", at } } });
    expect(doc).not.toBeNull();
    expect(repoSkillSettingsIn(doc, "acme/api").bindings.author).toEqual({ model: "claude-sonnet-5-6", effort: "xhigh" });
    expect(bindingName(repoSkillSettingsIn(doc, "acme/api").bindings.author)).toBe("Sonnet 5.6 · Extra high effort");
  });

  it("check the judge-and-author rule on the models after that", () => {
    // Kept as they were, an Opus 5.5 reviewer of an Opus 5.6 author is another model; taken as
    // a new choice, it is the author's own model, and refused.
    const same = { ...settings({ model: "claude-opus-5-6", effort: "max" }, { model: "claude-opus-5-5", effort: "low" }), sameKindAllowed: true };
    const saved = checkRepoSkillSettings(same);
    expect(saved.ok).toBe(false);
    expect(!saved.ok && saved.why).toMatch(/same model as the author/);
  });

  it("stay as they were kept in a run's settings (rule a), and a run that goes on from it takes them as a new start", () => {
    const kept = { ...defaultRunSkills("ap-bug"), bindings: { author: { model: "claude-sonnet-5-5", effort: "high" }, planReviewer: codex, codeReviewer: codex } };
    const read = readRunSkills(JSON.parse(JSON.stringify(kept)));
    expect(read?.bindings.author).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
    expect(read?.picked).toBe("ap-bug");
    expect(currentRunSkills(read!).bindings.author).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    expect(currentRunSkills(read!).picked).toBe("ap-bug");
  });
});

describe("models an admin added in Settings, Models, once the control function put them in force", () => {
  const kept = { added: [{ id: "claude-opus-9-1", name: "Opus 9.1" }], removed: [{ id: "claude-opus-8-8", name: "Opus 8.8" }], default: "claude-opus-9-1" };

  it("are offered, named, and the default, and a removed one means the default, its effort kept", () => {
    setKeptClaudeModels(kept);
    expect(isOfferedClaudeModel("claude-opus-9-1")).toBe(true);
    expect(isClaudeModel("claude-opus-8-8")).toBe(true);
    expect(isOfferedClaudeModel("claude-opus-8-8")).toBe(false);
    expect(currentClaudeModel("claude-opus-8-8")).toBe("claude-opus-9-1");
    expect(currentClaudeChoice({ model: "claude-opus-8-8", effort: "low" })).toEqual({ model: "claude-opus-9-1", effort: "low" });
    // The rule for an earlier model stays.
    expect(currentClaudeModel("claude-opus-5-5")).toBe("claude-opus-5-6");
    expect(defaultClaude()).toEqual({ model: "claude-opus-9-1", effort: "max" });
    expect(defaultRepoSkillSettings().bindings.author).toEqual({ model: "claude-opus-9-1", effort: "max" });
    expect(claudeModelName("claude-opus-9-1")).toBe("Opus 9.1");
    expect(claudeChoiceName({ model: "claude-opus-8-8", effort: "high" })).toBe("Opus 8.8 · High effort");
    expect(usageModelWords("anthropic", "claude-opus-9-1")).toBe("Opus 9.1");
    expect(bindingName({ model: "claude-opus-9-1", effort: "max" })).toBe("Opus 9.1 · Max effort");
    // Nobody added this one.
    expect(currentClaudeModel("claude-sonnet-9-1")).toBeNull();
  });

  it("mean what they always have while nothing is kept", () => {
    setKeptClaudeModels(kept);
    setKeptClaudeModels(null);
    expect(isOfferedClaudeModel("claude-opus-9-1")).toBe(false);
    expect(currentClaudeModel("claude-opus-8-8")).toBeNull();
    expect(defaultClaude()).toEqual(DEFAULT_CLAUDE);
    expect(claudeModelName("claude-opus-9-1")).toBe("claude-opus-9-1");
  });

  it("keep a default no longer on the list from counting", () => {
    setKeptClaudeModels({ ...kept, default: "claude-opus-8-8" });
    expect(defaultClaude()).toEqual(DEFAULT_CLAUDE);
  });
});

describe("a model the control function handed the worker, which never has the kept list", () => {
  // Added in Settings, Models after this build: the worker's copy of core does not know it.
  const added = "claude-opus-9-1";
  const settings = (author: string) => ({
    ...defaultRunSkills("ap-bug"),
    sameKindAllowed: false,
    bindings: { author: { model: author, effort: "high" }, planReviewer: { model: "default", effort: "xhigh" }, codeReviewer: { model: "default", effort: "low" } },
  });

  it("is a Claude model in the worker, so the judge-and-author rule lets its reviews run and its settings are read whole", () => {
    trustHandedClaudeModels();
    expect(isClaudeModel(added)).toBe(true);
    expect(isClaudeModel("us.anthropic.claude-opus-9-1-v1:0")).toBe(true);
    const run = settings(added);
    expect(bindingsRefusal(run.bindings, false)).toBeNull();
    const read = readRunSkills(JSON.parse(JSON.stringify(run)));
    expect(read?.bindings).toEqual(run.bindings);
    expect(read?.sameKindAllowed).toBe(false);
    expect(read?.picked).toBe("ap-bug");
    // A run that goes on from it keeps it: no model took its place.
    expect(currentRunSkills(read!).bindings.author).toEqual({ model: added, effort: "high" });
  });

  it("never makes Codex's model, or what has no model's shape, a Claude model, and the judge is still never the author", () => {
    trustHandedClaudeModels();
    expect(isClaudeModel("default")).toBe(false);
    for (const id of ["", "--model", "claude opus", null, 7]) expect(isClaudeModel(id), String(id)).toBe(false);
    expect(bindingsRefusal(settings("default").bindings, false)).toBe("The author must be a Claude model.");
    const own = { ...settings(added).bindings, codeReviewer: { model: added, effort: "max" } };
    expect(bindingsRefusal(own, true)).toMatch(/same model as the author/);
    expect(bindingsRefusal({ ...own, codeReviewer: { model: "claude-opus-5-6", effort: "max" } }, false)).toMatch(/like the author/);
  });

  it("is no model where the strict rule holds, as in the control function and the web app", () => {
    trustHandedClaudeModels();
    trustHandedClaudeModels(false);
    expect(isClaudeModel(added)).toBe(false);
    expect(bindingsRefusal(settings(added).bindings, false)).toBe("The author must be a Claude model.");
    expect(readRunSkills(JSON.parse(JSON.stringify(settings(added))))).toBeUndefined();
    // Settings, Skills saved with an author nobody added is refused.
    const saved = checkRepoSkillSettings({ ...defaultRepoSkillSettings(), bindings: settings(added).bindings });
    expect(saved.ok).toBe(false);
  });
});
