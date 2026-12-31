import { describe, expect, it } from "vitest";
import {
  CLAUDE_MODELS,
  DEFAULT_CLAUDE,
  EARLIER_CLAUDE_MODELS,
  MODEL_ID_MAX,
  MODEL_NAME_MAX,
  SHIPPED_MODELS,
  isModelId,
  keptModelsFrame,
  keptOfFrame,
  setKeptClaudeModels,
  isModelName,
  isOfferedIn,
  modelNameIn,
  suggestModelName,
} from "../src/screens";

describe("a model's id and name, as Settings, Models takes them", () => {
  it("takes an id as a lab writes it", () => {
    for (const id of ["claude-opus-5-7", "claude-opus-5-7[1m]", "us.anthropic.claude-opus-5-7-v1:0", "claude-opus-5-7@20270102", "gpt-6.3-astra"]) {
      expect(isModelId(id), id).toBe(true);
    }
  });

  it("refuses what could read as a flag, hold a space, or run on", () => {
    for (const id of ["", "-m", "--model", "claude opus", "claude-opus-5-7 --dangerously", "claude\nopus", "claude-opus[", "claude-opus[1m]x", "a".repeat(MODEL_ID_MAX + 1), 7, null]) {
      expect(isModelId(id), String(id)).toBe(false);
    }
    expect(isModelId("a".repeat(MODEL_ID_MAX))).toBe(true);
  });

  it("takes a one-line name of a sensible length", () => {
    expect(isModelName("Opus 5.7")).toBe(true);
    expect(isModelName("a".repeat(MODEL_NAME_MAX))).toBe(true);
    for (const name of ["", "   ", "a".repeat(MODEL_NAME_MAX + 1), "Opus\n5.7", 5]) expect(isModelName(name), String(name)).toBe(false);
  });

  it("offers a name for an id", () => {
    expect(suggestModelName("claude-opus-5-7")).toBe("Opus 5.7");
    expect(suggestModelName("claude-sonnet-5-6[1m]")).toBe("Sonnet 5.6 (1m)");
    expect(suggestModelName("claude-haiku-6")).toBe("Haiku 6");
    expect(suggestModelName("us.anthropic.claude-opus-5-7-v1:0")).toBe("Opus 5.7");
    expect(suggestModelName("some-other-model")).toBe("some-other-model");
    for (const model of CLAUDE_MODELS) expect(suggestModelName(model.id)).toBe(model.name);
  });
});

describe("the list of an install where nobody added a model", () => {
  it("is what comes with Autopilot, and names the earlier models too", () => {
    expect(SHIPPED_MODELS.claude.models.map((model) => model.id)).toEqual(CLAUDE_MODELS.map((model) => model.id));
    expect(SHIPPED_MODELS.claude.default).toEqual({ model: DEFAULT_CLAUDE.model, effort: DEFAULT_CLAUDE.effort });
    for (const model of [...CLAUDE_MODELS, ...EARLIER_CLAUDE_MODELS]) expect(modelNameIn(SHIPPED_MODELS, model.id)).toBe(model.name);
    expect(modelNameIn(SHIPPED_MODELS, "claude-opus-9-9")).toBe("claude-opus-9-9");
    expect(isOfferedIn(SHIPPED_MODELS, DEFAULT_CLAUDE.model)).toBe(true);
    expect(isOfferedIn(SHIPPED_MODELS, EARLIER_CLAUDE_MODELS[0].id)).toBe(false);
    expect(isOfferedIn(SHIPPED_MODELS, 5)).toBe(false);
  });
});

describe("the way back from a frame's models to a kept list (keptOfFrame)", () => {
  const kept = { added: [{ id: "claude-opus-9-1", name: "Opus 9.1" }], removed: [{ id: "claude-opus-8-8", name: "Opus 8.8" }], default: "claude-opus-9-1" };

  it("gives the list the frame was made from: added, removed and the default", () => {
    setKeptClaudeModels(kept);
    expect(keptOfFrame(keptModelsFrame())).toEqual(kept);
    // No default kept: the frame's is the one that comes with Autopilot, which means the same.
    setKeptClaudeModels({ ...kept, default: null });
    expect(keptOfFrame(keptModelsFrame())).toEqual({ ...kept, default: DEFAULT_CLAUDE.model });
  });

  it("gives nothing added or removed for what comes with Autopilot, and no default that is not offered", () => {
    expect(keptOfFrame(SHIPPED_MODELS)).toEqual({ added: [], removed: [], default: DEFAULT_CLAUDE.model });
    const odd = { claude: { ...SHIPPED_MODELS.claude, default: { model: "claude-opus-8-8", effort: "max" as const } } };
    expect(keptOfFrame(odd).default).toBeNull();
  });
});
