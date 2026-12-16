import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SECURITY_SOURCES } from "@autopilot/core/security";
import type { SecuritySettingsData } from "../src/api/types";

/**
 * The sample's Settings, Sources says of each source what the engine's own list says: what it
 * reads and which kinds of finding it makes. The worker's scanners set that list, so a source
 * that changes what it scans changes here too.
 */

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("says of each source what the engine's list says", async () => {
  const sample = await import("../src/sample/security");
  const route = sample.SECURITY_SAMPLES.find((one) => one.method === "GET" && one.path === "/api/security/settings")!;
  const answer = Promise.resolve(route.answer({ params: {}, query: new URLSearchParams(), body: undefined, scenario: null }));
  await vi.runAllTimersAsync();
  const { sources } = (await answer).body as SecuritySettingsData;
  const shown = Object.fromEntries(sources.map((source) => [source.key, { what: source.what, kinds: [...source.kinds].sort() }]));
  const engine = Object.fromEntries(SECURITY_SOURCES.map((source) => [source.key, { what: source.what, kinds: [...source.kinds].sort() }]));
  expect(shown).toEqual(engine);
});
