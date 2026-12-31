/**
 * Settings, Models' made-up answers: the frame with one added model, the list, and a check that
 * runs, then passes or fails, so every state can be seen without a server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelsSettingsData } from "@autopilot/core/screens";
import type { SampleAnswer } from "../src/sample/registry";

type Sample = typeof import("../src/sample/models");

let sample: Sample;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-30T12:00:00Z"));
  // Each test starts from the sample as the page loads it.
  vi.resetModules();
  sample = await import("../src/sample/models");
});

afterEach(() => {
  vi.useRealTimers();
});

async function ask(method: "GET" | "POST", path: string, { body, scenario = null }: { body?: unknown; scenario?: string | null } = {}): Promise<SampleAnswer> {
  const route = sample.MODELS_SAMPLES.find((one) => one.method === method && one.path === path);
  if (!route) throw new Error(`the sample has no ${method} ${path}`);
  return route.answer({ params: {}, query: new URLSearchParams(), body, scenario });
}

const read = async (scenario: string | null = null) => (await ask("GET", "/api/settings/models", { scenario })).body as ModelsSettingsData;

describe("the sample's models", () => {
  it("has one added model, made up, in the frame and in the list", async () => {
    const frame = sample.sampleModelsFrame(null);
    expect(frame.claude.models.map((model) => model.name)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Opus 5.7"]);
    expect(frame.claude.default).toEqual({ model: "claude-opus-5-6", effort: "max" });
    const list = await read();
    expect(list.models.find((row) => row.id === "claude-opus-5-7")).toMatchObject({ from: "added", isDefault: false, addedBy: "sample-approver" });
    expect(list.models.filter((row) => row.isDefault).map((row) => row.id)).toEqual(["claude-opus-5-6"]);
  });

  it("runs a check, which passes for an id the made-up lab knows and adds the model", async () => {
    expect((await ask("POST", "/api/settings/models/check", { body: { id: "claude-sonnet-5-7", name: "Sonnet 5.7" } })).body).toEqual({ ok: true });
    expect((await read()).check).toMatchObject({ id: "claude-sonnet-5-7", state: "running" });
    // No second check while one runs.
    expect((await ask("POST", "/api/settings/models/check", { body: { id: "claude-haiku-5-7", name: "Haiku 5.7" } })).body).toEqual({ error: "A check is running already. Wait for it to end." });
    vi.advanceTimersByTime(sample.SAMPLE_CHECK_MS);
    const after = await read();
    expect(after.check).toMatchObject({ state: "passed" });
    expect(after.models.map((row) => row.id)).toContain("claude-sonnet-5-7");
    expect(sample.sampleModelsFrame(null).claude.names["claude-sonnet-5-7"]).toBe("Sonnet 5.7");
  });

  it("fails a check for an id the made-up lab does not know, with words a lab would say", async () => {
    await ask("POST", "/api/settings/models/check", { body: { id: "claude-opus-6-preview", name: "Opus 6 preview" } });
    vi.advanceTimersByTime(sample.SAMPLE_CHECK_MS);
    const after = await read();
    expect(after.check).toMatchObject({ state: "failed", said: sample.SAMPLE_NOT_FOUND });
    expect(after.models.map((row) => row.id)).not.toContain("claude-opus-6-preview");
  });

  it("makes a model the default, and removes an added one but not the default or one that comes with Autopilot", async () => {
    expect((await ask("POST", "/api/settings/models/remove", { body: { id: "claude-opus-5-6" } })).status).toBe(400);
    expect((await ask("POST", "/api/settings/models/default", { body: { id: "claude-opus-5-7" } })).status).toBe(200);
    expect(sample.sampleModelsFrame(null).claude.default).toEqual({ model: "claude-opus-5-7", effort: "max" });
    expect((await ask("POST", "/api/settings/models/remove", { body: { id: "claude-opus-5-7" } })).status).toBe(409);
    await ask("POST", "/api/settings/models/default", { body: { id: "claude-opus-5-6" } });
    expect((await ask("POST", "/api/settings/models/remove", { body: { id: "claude-opus-5-7" } })).status).toBe(200);
    const frame = sample.sampleModelsFrame(null);
    expect(frame.claude.models.map((model) => model.id)).not.toContain("claude-opus-5-7");
    // What happened on it keeps its name.
    expect(frame.claude.names["claude-opus-5-7"]).toBe("Opus 5.7");
  });

  it("refuses in the server's words: an id that is not one, a model it knows already", async () => {
    expect(await ask("POST", "/api/settings/models/check", { body: { id: "claude opus", name: "Opus" } })).toEqual({
      status: 400,
      body: { error: "That is not a model's id. Copy it as the lab gives it, such as claude-opus-5-7." },
    });
    for (const id of ["claude-opus-5-7", "claude-opus-5-5"]) {
      expect((await ask("POST", "/api/settings/models/check", { body: { id, name: "Again" } })).body).toEqual({ error: "Autopilot knows this model already." });
    }
  });

  it("sends a repository's author left at what comes with Autopilot as the default kept here", async () => {
    await ask("POST", "/api/settings/models/default", { body: { id: "claude-opus-5-7" } });
    expect(sample.sampleAuthor({ model: "claude-opus-5-6", effort: "max" }, null)).toEqual({ model: "claude-opus-5-7", effort: "max" });
    expect(sample.sampleAuthor({ model: "claude-sonnet-5-6", effort: "high" }, null)).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
  });

  it("opens on a running check, or a failed one, for the pictures", async () => {
    expect((await read("model-running")).check?.state).toBe("running");
    vi.resetModules();
    sample = await import("../src/sample/models");
    expect((await read("model-failed")).check).toMatchObject({ state: "failed", said: sample.SAMPLE_NOT_FOUND });
  });
});
