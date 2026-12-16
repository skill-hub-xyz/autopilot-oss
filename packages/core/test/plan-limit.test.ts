import { describe, expect, it } from "vitest";
import {
  LIMIT_KEPT_READINGS,
  LIMIT_READINGS_PER_SESSION,
  LIMIT_WAITS_PER_RUN,
  addReadings,
  keepReading,
  limitReadingOf,
  limitWindowName,
  limitWindowPhrase,
  nearlyUsed,
  readLimitReading,
  readLimitWaits,
  readPlanLimitDoc,
  readPlanLimitView,
  readRunRecord,
  readSessionUsage,
  runEnded,
  runStarted,
  shareWords,
  shownWindows,
  type LimitReading,
} from "../src/index";

// Every figure here is made up.
const NOW = Date.UTC(2026, 11, 13, 7, 0, 0);
const SECONDS = (ms: number) => ms / 1000;

const withWindows = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed",
    resetsAt: SECONDS(NOW + 86_400_000),
    rateLimitType: "seven_day",
    overageStatus: "rejected",
    isUsingOverage: false,
    unifiedWindows: {
      seven_day: { utilization: 0.41, resetsAt: SECONDS(NOW + 86_400_000), status: "allowed" },
      five_hour: { utilization: 0.12, resetsAt: SECONDS(NOW + 3_600_000), status: "allowed", surpassedThreshold: 0.1 },
    },
  },
};

describe("a reading of the plan's limit", () => {
  it("has every window the event gave, the shortest first, and nothing it did not", () => {
    const reading = limitReadingOf(withWindows, NOW)!;
    expect(reading).toEqual({
      at: NOW,
      status: "allowed",
      limiting: "seven_day",
      windows: [
        { name: "five_hour", share: 0.12, resetsAt: NOW + 3_600_000, status: "allowed" },
        { name: "seven_day", share: 0.41, resetsAt: NOW + 86_400_000, status: "allowed" },
      ],
    });
  });

  it("draws only the weekly window when that is all the plan reports", () => {
    const only = { type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.3, resetsAt: SECONDS(NOW + 1000) } } } };
    expect(limitReadingOf(only, NOW)!.windows.map((one) => one.name)).toEqual(["seven_day"]);
  });

  it("falls back on the window that limits now, with its share only when given (an older Claude Code)", () => {
    const old = { type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: SECONDS(NOW + 5000), rateLimitType: "five_hour" } };
    expect(limitReadingOf(old, NOW)!.windows).toEqual([{ name: "five_hour", share: null, resetsAt: NOW + 5000, status: "allowed_warning" }]);
    const given = { ...old, rate_limit_info: { ...old.rate_limit_info, utilization: 0.8 } };
    expect(limitReadingOf(given, NOW)!.windows[0]!.share).toBe(0.8);
    // No window named at all: the status only.
    expect(limitReadingOf({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }, NOW)!.windows).toEqual([]);
  });

  it("reads tolerantly: odd windows and odd fields are left out, other messages are none", () => {
    const odd = {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        unifiedWindows: { "Bad Name": { utilization: 0.5 }, five_hour: { utilization: "high", resetsAt: -1, status: 4 }, seven_day: "x" },
      },
    };
    expect(limitReadingOf(odd, NOW)!.windows).toEqual([{ name: "five_hour", share: null, resetsAt: null, status: null }]);
    expect(limitReadingOf({ type: "assistant" }, NOW)).toBeNull();
    expect(limitReadingOf({ type: "rate_limit_event", rate_limit_info: {} }, NOW)).toBeNull();
    // Past the cap is a little over 1, and still a share.
    const over = { type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: { five_hour: { utilization: 1.04 } } } };
    expect(limitReadingOf(over, NOW)!.windows[0]!.share).toBe(1.04);
  });

  it("keeps a session's first reading and its latest, a bounded few", () => {
    let kept: LimitReading[] = [];
    for (let i = 0; i < 20; i++) kept = keepReading(kept, { at: i, status: "allowed", limiting: null, windows: [] });
    expect(kept).toHaveLength(LIMIT_READINGS_PER_SESSION);
    expect(kept.map((one) => one.at)).toEqual([0, 15, 16, 17, 18, 19]);
  });

  it("travels with what a session used, and an old record without it still reads", () => {
    const reading = limitReadingOf(withWindows, NOW)!;
    const base = { step: "work", model: "opus-5.5", effort: "max", costUsd: 1, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, turns: 3, ms: 1000 };
    expect(readSessionUsage({ ...base, limits: [reading] })!.limits).toEqual([reading]);
    expect(readSessionUsage(base)).not.toHaveProperty("limits");
    // Codex has no plan window.
    expect(readSessionUsage({ ...base, company: "openai", model: "gpt-5.6-sol", effort: "high", limits: [reading] })).not.toHaveProperty("limits");
    expect(readLimitReading({ ...reading, windows: "no" })).toBeNull();
  });
});

describe("the plan's limit on a page", () => {
  const reading = limitReadingOf(withWindows, NOW)!;

  it("names each window, and says Reset for one whose reset has passed", () => {
    expect(limitWindowName("five_hour")).toBe("Five-hour");
    expect(limitWindowName("seven_day")).toBe("Weekly");
    expect(limitWindowName("some_new_window")).toBe("Some new window");
    expect(limitWindowPhrase("seven_day")).toBe("weekly");
    const later = shownWindows(reading, NOW + 2 * 3_600_000);
    expect(later.map((one) => [one.label, one.resetSince])).toEqual([
      ["Five-hour", true],
      ["Weekly", false],
    ]);
    expect(shareWords(0.004)).toBe("under 1%");
    expect(shareWords(0.655)).toBe("66%");
  });

  it("is nearly used only from 90%, and never for a window that has reset since", () => {
    expect(nearlyUsed(reading, NOW)).toBeNull();
    const near: LimitReading = { ...reading, windows: [{ name: "five_hour", share: 0.95, resetsAt: NOW + 1000, status: "allowed_warning" }, { name: "seven_day", share: 0.9, resetsAt: NOW + 9000, status: "allowed" }] };
    expect(nearlyUsed(near, NOW)!.name).toBe("five_hour");
    expect(nearlyUsed(near, NOW + 2000)!.name).toBe("seven_day");
    expect(nearlyUsed(null, NOW)).toBeNull();
  });

  it("reads the answer back, and refuses one that is not", () => {
    expect(readPlanLimitView({ billing: "subscription", reading, read: true })).toEqual({ billing: "subscription", reading, from: null, fresh: { state: "idle", at: null, failed: null }, read: true });
    expect(readPlanLimitView({ billing: "tokens", reading: null, read: true })!.billing).toBe("tokens");
    expect(readPlanLimitView({ billing: "free", reading: null, read: true })).toBeNull();
  });
});

describe("the kept readings", () => {
  const at = (ms: number): LimitReading => ({ at: ms, status: "allowed", limiting: "seven_day", windows: [{ name: "seven_day", share: ms / 1e6, resetsAt: NOW, status: "allowed" }] });

  it("adds a run's readings once, and the latest only moves forward", () => {
    const one = addReadings(null, "aaaaaaaaaaaa", [at(10), at(20)])!;
    expect(one.latest).toMatchObject({ runId: "aaaaaaaaaaaa", at: 20 });
    expect(addReadings(one, "aaaaaaaaaaaa", [at(30)])).toBeNull();
    // A run that hands in late, with older readings, leaves the latest as it is.
    const late = addReadings(one, "bbbbbbbbbbbb", [at(5)])!;
    expect(late.latest!.at).toBe(20);
    expect(late.readings.map((r) => r.at)).toEqual([5, 10, 20]);
    expect(addReadings(late, "cccccccccccc", [])).toBeNull();
  });

  it("is bounded, and a document that does not read is started again", () => {
    let doc = null as ReturnType<typeof addReadings>;
    for (let i = 0; i < LIMIT_KEPT_READINGS + 40; i++) doc = addReadings(doc, `run-${i}`, [at(i + 1)]) ?? doc;
    expect(doc!.readings).toHaveLength(LIMIT_KEPT_READINGS);
    expect(doc!.readings[0]!.at).toBe(41);
    expect(readPlanLimitDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(readPlanLimitDoc({ v: 2 })).toBeNull();
  });
});

describe("a run's record", () => {
  const FACTS = { ticket: "ENG-12", kind: "code" as const, repos: ["example-org/web"], model: "claude-opus-5-5", effort: "max", sentBy: "sample-person", sentAt: NOW - 1000 };
  const used = (limits?: LimitReading[]) => ({
    company: "anthropic" as const,
    step: "work" as const,
    model: "claude-opus-5-5",
    effort: "max",
    costUsd: 1.5,
    tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
    turns: 4,
    ms: 1000,
    ...(limits ? { limits } : {}),
  });

  it("has where it ran, on what, who sent it and how it signed in from its start; what it used, its waits and readings from its end", () => {
    const started = runStarted("aaaaaaaaaaaa", NOW, "subscription", FACTS);
    expect(started).toMatchObject({ ...FACTS, startedAt: NOW, billing: "subscription", endedAt: null, used: [], waits: [], readings: [] });
    const wait = { step: "work" as const, from: NOW + 10, to: NOW + 20, window: "five_hour" };
    const reading = limitReadingOf(withWindows, NOW + 30)!;
    const ended = runEnded(started, "aaaaaaaaaaaa", NOW + 100, { used: [used([reading])], waits: [wait] })!;
    expect(ended).toMatchObject({ billing: "subscription", ticket: "ENG-12", startedAt: NOW, endedAt: NOW + 100, waits: [wait], readings: [reading] });
    // The readings are kept once, apart from the sessions.
    expect(ended.used).toEqual([used()]);
    // A result handed in twice changes nothing.
    expect(runEnded(ended, "aaaaaaaaaaaa", NOW + 200)).toBeNull();
    expect(readRunRecord(JSON.parse(JSON.stringify(ended)), "aaaaaaaaaaaa")).toEqual(ended);
    expect(readRunRecord(ended, "bbbbbbbbbbbb")).toBeNull();
  });

  it("begins one for a run from before, and reads one from part 2 with the rest empty", () => {
    expect(runEnded(null, "aaaaaaaaaaaa", NOW)).toMatchObject({ billing: null, startedAt: null, endedAt: NOW, repos: [], sentBy: null });
    const part2 = { v: 1, runId: "aaaaaaaaaaaa", ticket: "ENG-12", startedAt: NOW, billing: "subscription", endedAt: null, waits: [] };
    expect(readRunRecord(part2, "aaaaaaaaaaaa")).toMatchObject({ ticket: "ENG-12", title: null, billing: "subscription", kind: null, used: [], readings: [] });
  });

  it("keeps the ticket's title from its start, on one line and cut as the daily sums cut it", () => {
    const started = runStarted("aaaaaaaaaaaa", NOW, "subscription", { ...FACTS, title: "Debounce the\tsearch box" });
    expect(started.title).toBe("Debounce the search box");
    expect(readRunRecord(JSON.parse(JSON.stringify(started)), "aaaaaaaaaaaa")!.title).toBe("Debounce the search box");
    expect(runStarted("aaaaaaaaaaaa", NOW, "subscription", FACTS).title).toBeNull();
  });

  it("reads waits tolerantly and keeps a bounded number", () => {
    const good = { step: "tests", from: 10, to: null, window: null };
    expect(readLimitWaits([good, { step: "nope", from: 1, to: 2, window: null }, { step: "work", from: 5, to: 2, window: null }])).toEqual([good]);
    expect(readLimitWaits(Array.from({ length: 80 }, () => good))).toHaveLength(LIMIT_WAITS_PER_RUN);
    expect(readLimitWaits("no")).toBeUndefined();
  });
});
