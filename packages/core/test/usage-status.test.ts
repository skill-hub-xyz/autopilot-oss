import { describe, expect, it } from "vitest";
import {
  READ_LOST_LINE,
  READ_LOST_MS,
  StreamUse,
  addReadings,
  addToRollup,
  apiKeySourceKind,
  usagePage,
  ROLLUP_TICKET_NAMES,
  billingOf,
  claudeTokenKind,
  freshReadOf,
  readEnded,
  readSignInSeen,
  readStarted,
  readUsageStatus,
  sessionsUsed,
  signInsOf,
  whyNoRead,
  withSeen,
  type LimitReading,
  type SessionUsage,
} from "../src/index";

// Every figure, id and token here is made up.
const NOW = Date.UTC(2026, 11, 13, 7, 0, 0);
const MIN = 60_000;
const RUN = "aaaaaaaaaaa1";

const reading = (at: number, share = 0.2): LimitReading => ({
  at,
  status: "allowed",
  limiting: "seven_day",
  windows: [{ name: "seven_day", share, resetsAt: NOW + 86_400_000, status: "allowed" }],
});

describe("how an agent signs in", () => {
  it("reads Claude Code's apiKeySource: none is the plan's token, any key source is a key", () => {
    expect(apiKeySourceKind("none")).toBe("subscription");
    expect(apiKeySourceKind("ANTHROPIC_API_KEY")).toBe("api_key");
    expect(apiKeySourceKind("apiKeyHelper")).toBe("api_key");
    expect(apiKeySourceKind("/login managed key")).toBe("api_key");
    expect(apiKeySourceKind(undefined)).toBeNull();
    expect(apiKeySourceKind(42)).toBeNull();
  });

  it("tells a saved token's kind from its shape alone", () => {
    expect(claudeTokenKind("sk-ant-oat01-made-up")).toBe("subscription");
    expect(claudeTokenKind("sk-ant-api03-made-up")).toBe("api_key");
    expect(claudeTokenKind("something-else")).toBeNull();
    expect(billingOf("api_key")).toBe("tokens");
    expect(billingOf("subscription")).toBe("subscription");
  });

  it("keeps the newer report per agent, and drops what does not read", () => {
    const one = withSeen(null, { anthropic: { kind: "subscription", at: NOW } })!;
    expect(withSeen(one, { anthropic: { kind: "api_key", at: NOW - MIN } })).toBeNull();
    const two = withSeen(one, { anthropic: { kind: "api_key", at: NOW + MIN }, openai: { kind: "api_key", at: NOW } })!;
    expect(two.seen).toEqual({ anthropic: { kind: "api_key", at: NOW + MIN }, openai: { kind: "api_key", at: NOW } });
    expect(readSignInSeen({ anthropic: { kind: "plan", at: NOW }, openai: { kind: "api_key", at: "now" }, other: {} })).toEqual({});
    expect(readUsageStatus(two)).toEqual(two);
  });

  it("puts what was seen before what was saved, and says both agents always", () => {
    expect(signInsOf({ openai: { kind: "api_key", at: NOW } }, { anthropic: { kind: "subscription", at: NOW - MIN }, openai: { kind: "api_key", at: NOW - MIN } })).toEqual([
      { company: "anthropic", kind: "subscription", how: "saved", at: NOW - MIN },
      { company: "openai", kind: "api_key", how: "seen", at: NOW },
    ]);
    expect(signInsOf({}, {}).map((one) => one.kind)).toEqual([null, null]);
  });
});

describe("the fresh read of the plan", () => {
  it("starts one at a time, never on a key or when a reading is fresh", () => {
    expect(whyNoRead(null, "api_key", null, NOW)).toBe("api_key");
    expect(whyNoRead(null, "subscription", NOW - 5 * MIN, NOW)).toBe("fresh");
    const started = readStarted(null, RUN, NOW, null, NOW - 60 * MIN)!;
    expect(started.read).toEqual({ runId: RUN, startedAt: NOW, endedAt: null, failed: null });
    expect(readStarted(started, "aaaaaaaaaaa2", NOW + MIN, null, null)).toBeNull();
    expect(whyNoRead(started, null, null, NOW + MIN)).toBe("under_way");
    expect(freshReadOf(started, NOW - 60 * MIN, NOW + MIN)).toEqual({ state: "reading", at: NOW, failed: null });
  });

  it("says a read failed with one line, until a newer reading comes; a read lost is said too", () => {
    const started = readStarted(null, RUN, NOW, null, null)!;
    expect(readEnded(started, "aaaaaaaaaaa2", NOW, null)).toBeNull();
    const failed = readEnded(started, RUN, NOW + MIN, "Claude could not be reached.")!;
    expect(readEnded(failed, RUN, NOW + 2 * MIN, null)).toBeNull();
    expect(freshReadOf(failed, NOW - 60 * MIN, NOW + 2 * MIN)).toEqual({ state: "failed", at: NOW + MIN, failed: "Claude could not be reached." });
    expect(freshReadOf(failed, NOW + 5 * MIN, NOW + 6 * MIN).state).toBe("idle");
    // Not asked again at once after a failure.
    expect(whyNoRead(failed, null, NOW - 60 * MIN, NOW + 2 * MIN)).toBe("fresh");
    expect(whyNoRead(failed, null, NOW - 60 * MIN, NOW + 20 * MIN)).toBeNull();
    expect(freshReadOf(started, null, NOW + READ_LOST_MS + 1)).toEqual({ state: "failed", at: NOW + READ_LOST_MS, failed: READ_LOST_LINE });
  });
});

describe("readings sent live and handed in again", () => {
  it("are kept once; the hand-in alone marks the run as handed in", () => {
    const live = reading(NOW - 5 * MIN, 0.3);
    const first = addReadings(null, RUN, [live], { from: "run", ticket: "ENG-42", handIn: false })!;
    expect(first.ids).toEqual([]);
    expect(first.latest).toMatchObject({ at: live.at, from: "run", ticket: "ENG-42" });
    // The same reading again, live: nothing to change.
    expect(addReadings(first, RUN, [live], { from: "run", ticket: "ENG-42", handIn: false })).toBeNull();
    const handed = addReadings(first, RUN, [live, reading(NOW - MIN, 0.31)], { from: "run", ticket: "ENG-42", handIn: true })!;
    expect(handed.readings.map((one) => one.at)).toEqual([live.at, NOW - MIN]);
    expect(handed.ids).toEqual([RUN]);
    expect(addReadings(handed, RUN, [reading(NOW, 0.5)])).toBeNull();
    // Only ids changed: a hand-in of what was all sent live.
    const onlyLive = addReadings(first, RUN, [live])!;
    expect(onlyLive.readings).toHaveLength(1);
    expect(onlyLive.ids).toEqual([RUN]);
  });

  it("an older reading from the fill does not take the latest's place", () => {
    const kept = addReadings(null, RUN, [reading(NOW, 0.4)])!;
    const filled = addReadings(kept, "aaaaaaaaaaa2", [reading(NOW - 86_400_000, 0.1)], { from: "fill", ticket: null, handIn: true })!;
    expect(filled.latest?.at).toBe(NOW);
    expect(filled.readings).toHaveLength(2);
  });
});

const SECONDS = (ms: number) => ms / 1000;
const limitLine = (at: number, windows: Record<string, number>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      ...extra,
      unifiedWindows: Object.fromEntries(Object.entries(windows).map(([name, share]) => [name, { utilization: share, resetsAt: SECONDS(NOW + 86_400_000), status: "allowed" }])),
    },
    written_at: new Date(at).toISOString(),
  });
const result = (session: string, cost: number, output: number, at: number) =>
  JSON.stringify({
    type: "result",
    session_id: session,
    total_cost_usd: cost,
    modelUsage: { "claude-opus-5-5[1m]": { inputTokens: 1, outputTokens: output, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, costUSD: cost } },
    written_at: new Date(at).toISOString(),
  });
const assistant = (session: string, id: string, output: number) =>
  JSON.stringify({ type: "assistant", session_id: session, message: { id: `msg_${id}`, model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });

describe("what a run's stream says it used", () => {
  it("reads windows of one and of three, the init's sign-in, and the last time", () => {
    const use = new StreamUse();
    use.take(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", apiKeySource: "none" }));
    use.take(limitLine(NOW - 2 * MIN, { seven_day: 0.2 }));
    use.take(limitLine(NOW - MIN, { seven_day: 0.3, five_hour: 0.1, seven_day_opus: 0.05 }));
    use.take("not json at all");
    const summary = use.summary();
    // Seen last with the last reading: a reading comes only to a subscription.
    expect(summary.seen).toEqual({ kind: "subscription", at: NOW - MIN });
    expect(summary.readings.map((one) => one.windows.length)).toEqual([1, 3]);
    expect(summary.lastAt).toBe(NOW - MIN);
  });

  it("falls back to the documented fields when there are no windows", () => {
    const use = new StreamUse();
    use.take(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: SECONDS(NOW + 5000), rateLimitType: "five_hour" }, written_at: new Date(NOW).toISOString() }));
    const [one] = use.summary().readings;
    expect(one).toMatchObject({ at: NOW, status: "allowed_warning", limiting: "five_hour" });
  });

  it("takes a resumed session's share by difference, and a session with no result by its messages, each once", () => {
    const first = new StreamUse();
    first.take(assistant("s1", "a", 10));
    first.take(result("s1", 2, 10, NOW - 60 * MIN));
    const second = new StreamUse();
    second.take(assistant("s1", "b", 5));
    second.take(result("s1", 2.5, 15, NOW - 30 * MIN));
    second.take(assistant("s2", "c", 7));
    second.take(assistant("s2", "c", 7));
    second.take(assistant("s2", "d", 1));
    const before = new Map(first.summary().sessions.map((one) => [one.id, one.totals!]));
    const used = sessionsUsed(second.summary(), before, { step: "work", effort: "max" });
    expect(used.map((one) => [one.model, one.costUsd, one.tokens.output])).toEqual([
      ["claude-opus-5-5", 0.5, 5],
      ["claude-opus-5-5", null, 8],
    ]);
    expect(used[0]).toMatchObject({ company: "anthropic", step: "work", effort: "max" });
  });
});

describe("the roll-up's runs and calls", () => {
  const session = (company: "anthropic" | "openai", costUsd: number | null): SessionUsage => ({
    company,
    step: company === "openai" ? "review" : "work",
    model: company === "openai" ? "gpt-5.6-sol" : "claude-opus-5-5",
    effort: "high",
    costUsd,
    tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    turns: 1,
    ms: 1000,
  });

  it("keeps each run's use by company, and counts calls", () => {
    const doc = addToRollup(null, RUN, NOW, [session("anthropic", 1), session("openai", 0.2), session("openai", null)], { ticket: "ENG-42", repo: null })!;
    expect(doc.runUses?.map((one) => [one.company, one.costUsd, one.costMissing, one.calls, one.ticket])).toEqual([
      ["anthropic", 1, 0, 1, "ENG-42"],
      ["openai", 0.2, 1, 2, "ENG-42"],
    ]);
    expect(doc.days[0]?.models.find((one) => one.company === "openai")?.calls).toBe(2);
    // On a past day, with now its own: the day is the run's.
    const past = addToRollup(doc, "aaaaaaaaaaa2", NOW - 3 * 86_400_000, [session("anthropic", 1)], { ticket: null, repo: null }, undefined, NOW)!;
    expect(past.days.map((one) => one.day)).toEqual([new Date(NOW - 3 * 86_400_000).toISOString().slice(0, 10), new Date(NOW).toISOString().slice(0, 10)]);
    expect(addToRollup(past, RUN, NOW, [session("anthropic", 1)])).toBeNull();
  });

  it("adds a read of the plan to the sums and the ledger, but as no run", () => {
    const at = NOW - 60 * MIN;
    const read = { ...session("anthropic", 0.01), step: "plan_read" as const, model: "claude-haiku-5-5" };
    const limits = [reading(at, 0.3)];
    const doc = addToRollup(null, RUN, at, [read], { ticket: null, repo: null, waits: [], readings: limits, notARun: true }, undefined, NOW)!;
    expect(doc.runUses ?? []).toEqual([]);
    const day = doc.days[0]!;
    expect(day.runs).toEqual({});
    expect(day.models).toMatchObject([{ costUsd: 0.01, calls: 1, runs: 0 }]);
    expect(day.cuts?.steps).toMatchObject([{ key: "plan_read", costUsd: 0.01, runs: 0 }]);
    expect(doc.weekly?.[0]?.pieces.at(-1)?.hi).toBe(0.3);
    expect(doc.ids).toEqual([RUN]);
    // A day with only reads: its cost, and no run, no row.
    const page = usagePage(doc, NOW, 7);
    const claude = page.agents.find((one) => one.company === "anthropic")!;
    expect(claude.total).toMatchObject({ costUsd: 0.01, calls: 1, runs: 0 });
    expect(claude.byDay).toMatchObject([{ runs: 0, costUsd: 0.01 }]);
    expect(claude.byRun).toEqual([]);
    expect(claude.runsInPeriod).toBe(0);
    expect(JSON.stringify(page)).not.toMatch(/NaN|Infinity|null,"runs":0,"costUsd":null/);
  });

  it("keeps a given title among the named tickets, within their bound", () => {
    let doc: ReturnType<typeof addToRollup> = null;
    for (let i = 0; i < ROLLUP_TICKET_NAMES + 5; i++) {
      const runId = `b${String(i).padStart(11, "0")}`;
      doc = addToRollup(doc, runId, NOW - i * MIN, [session("anthropic", 1)], { ticket: `ENG-${i + 1}`, repo: null, title: ` Ticket\t${i + 1} ` }, undefined, NOW) ?? doc;
    }
    expect(doc!.tickets!.length).toBe(ROLLUP_TICKET_NAMES);
    expect(doc!.tickets!.every((one) => one.title === `Ticket ${Number(one.key.slice(4))}`)).toBe(true);
    // A later hand-in with no title keeps it.
    const again = addToRollup(doc, "c00000000000", NOW, [session("anthropic", 1)], { ticket: doc!.tickets!.at(-1)!.key, repo: null }, undefined, NOW)!;
    expect(again.tickets!.at(-1)!.title).toBe(doc!.tickets!.at(-1)!.title);
  });
});

