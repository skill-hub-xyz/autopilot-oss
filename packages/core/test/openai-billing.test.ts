import { describe, expect, it } from "vitest";
import {
  BILLING_DAYS_KEPT,
  BILLING_EVERY_MS,
  billingDays,
  billingDue,
  billingStart,
  codexCharged,
  matchKey,
  readCodexCharged,
  readOpenAIBilling,
  readOpenAIKeyDoc,
  redactedMatches,
  withBillingDue,
  withBillingFailed,
  withBillingRead,
  withBillingTried,
  type CostRow,
  type OpenAIBillingDoc,
  type OpenAIKeyDoc,
  type UsageRow,
} from "../src/index";

/** What OpenAI charged, read from its billing (openai-billing.ts). Every key, id and figure is made up. */

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);
const DAY = 86_400_000;
const KEY = "key_autopilot";
const today = "2026-12-14";
const dayBefore = (n: number) => new Date(Date.UTC(2026, 11, 14) - n * DAY).toISOString().slice(0, 10);
const tokens = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });

const cost = (day: string, keyId: string | null, usd: number, item: string | null = "gpt-5.6-sol, input", model: string | null = "gpt-5.6-sol"): CostRow => ({ day, keyId, item, model, usd });
const use = (day: string, keyId: string | null, model: string, t = tokens(100, 50, 400), requests = 2): UsageRow => ({ day, keyId, model, tokens: t, requests });

const keyDoc = (change: Partial<OpenAIKeyDoc> = {}): OpenAIKeyDoc => ({
  v: 1,
  keyId: KEY,
  name: "codex",
  how: "matched",
  admin: "a",
  codex: "c",
  at: NOW,
  choices: [],
  failed: null,
  ...change,
});

describe("which key is Autopilot's", () => {
  // Made at run time from parts: no literal key in the repository.
  const codex = ["sk", "proj", "x".repeat(20) + "AbCd"].join("-");

  it("matches a redacted value by its start and end, asterisks dropped", () => {
    expect(redactedMatches("sk-...AbCd", codex)).toBe(true);
    expect(redactedMatches("sk-proj-...AbCd", codex)).toBe(true);
    expect(redactedMatches("sk-proj-****AbCd", codex)).toBe(true);
    expect(redactedMatches("sk-proj…AbCd", codex)).toBe(true);
    expect(redactedMatches("sk-...AbCe", codex)).toBe(false);
    expect(redactedMatches("sk-admin...AbCd", codex)).toBe(false);
    // No gap, or too little on either side, says nothing.
    expect(redactedMatches("sk-projAbCd", codex)).toBe(false);
    expect(redactedMatches("s...d", codex)).toBe(false);
    expect(redactedMatches("sk-...AbCd", "sk-AbC")).toBe(false);
  });

  it("finds the one key that matches; none or several leaves every key to choose, by name", () => {
    const keys = [
      { id: "key_a", name: "laptop", project: "Default project", redacted: "sk-...zzzz" },
      { id: KEY, name: "codex", project: "Reviews", redacted: "sk-...AbCd" },
    ];
    expect(matchKey(keys, codex)).toEqual({ key: { id: KEY, name: "codex", project: "Reviews" }, choices: [] });
    const none = matchKey(keys, "sk-proj-somethingelse");
    expect(none.key).toBeNull();
    expect(none.choices.map((one) => one.name)).toEqual(["laptop", "codex"]);
    // Never a redacted value in what is kept.
    expect(JSON.stringify(none)).not.toContain("...");
    const twice = matchKey([...keys, { id: "key_b", name: "copy", project: null, redacted: "sk-p...AbCd" }], codex);
    expect(twice.key).toBeNull();
    expect(twice.choices).toHaveLength(3);
  });

  it("reads a kept document field by field", () => {
    expect(readOpenAIKeyDoc(keyDoc())).toEqual(keyDoc());
    expect(readOpenAIKeyDoc({ ...keyDoc(), how: "guessed" })).toMatchObject({ keyId: null, how: null, name: null });
    expect(readOpenAIKeyDoc({ ...keyDoc(), choices: [{ id: "bad id!", name: "x" }, { id: "key_ok", name: "ok", project: 7 }] })?.choices).toEqual([{ id: "key_ok", name: "ok", project: null }]);
    expect(readOpenAIKeyDoc({ v: 2 })).toBeNull();
    expect(readOpenAIKeyDoc(null)).toBeNull();
  });
});

describe("the days of a read", () => {
  it("puts Autopilot's key's charge by line item and its tokens by model, and every other key together", () => {
    const days = billingDays(
      [
        cost(today, KEY, 0.5),
        cost(today, KEY, 1.25, "gpt-5.6-sol, output"),
        cost(today, "key_other", 3),
        cost(today, null, 0.75, null, null),
        cost(dayBefore(1), KEY, 0.2),
        // Before the read's first day: left out.
        cost(dayBefore(9), KEY, 99),
      ],
      [use(today, KEY, "gpt-5.6-sol"), use(today, KEY, "gpt-5.6-sol", tokens(1, 1)), use(today, "key_other", "gpt-5.6-sol", tokens(9999, 9999))],
      KEY,
      dayBefore(2),
    );
    expect(days.map((one) => one.day)).toEqual([dayBefore(1), today]);
    const now = days[1]!;
    expect(now.costUsd).toBe(1.75);
    expect(now.othersUsd).toBe(3.75);
    expect(now.lines).toEqual([
      { item: "gpt-5.6-sol, output", model: "gpt-5.6-sol", costUsd: 1.25 },
      { item: "gpt-5.6-sol, input", model: "gpt-5.6-sol", costUsd: 0.5 },
    ]);
    expect(now.models).toEqual([{ model: "gpt-5.6-sol", tokens: tokens(101, 51, 400), requests: 4 }]);
  });

  it("leaves out a day with nothing", () => {
    expect(billingDays([cost(today, KEY, 0)], [], KEY, dayBefore(2))).toEqual([]);
  });
});

describe("the document of reads", () => {
  const read = (start: string, days: ReturnType<typeof billingDays>, at = NOW, keyId = KEY) => ({ keyId, start, days, at });

  it("goes back 30 days on the first read and 3 after; another key starts again", () => {
    expect(billingStart(null, KEY, NOW)).toEqual({ start: dayBefore(29), full: true });
    const doc = withBillingRead(null, read(dayBefore(29), billingDays([cost(dayBefore(20), KEY, 1)], [], KEY, dayBefore(29))));
    expect(billingStart(doc, KEY, NOW)).toEqual({ start: dayBefore(2), full: false });
    expect(billingStart(doc, "key_new", NOW)).toEqual({ start: dayBefore(29), full: true });
  });

  it("puts the days read in place of the kept ones from the read's first day, and keeps the older", () => {
    const first = withBillingRead(null, read(dayBefore(29), billingDays([cost(dayBefore(20), KEY, 1), cost(dayBefore(1), KEY, 2), cost(today, KEY, 3)], [], KEY, dayBefore(29))));
    expect(first.from).toBe(dayBefore(29));
    // OpenAI settled yesterday lower, and today has nothing more: today goes.
    const again = withBillingRead(first, read(dayBefore(2), billingDays([cost(dayBefore(1), KEY, 1.5)], [], KEY, dayBefore(2)), NOW + 1));
    expect(again.days.map((one) => [one.day, one.costUsd])).toEqual([
      [dayBefore(20), 1],
      [dayBefore(1), 1.5],
    ]);
    expect(again.from).toBe(dayBefore(29));
    expect(again.readAt).toBe(NOW + 1);
    // Another key: from nothing.
    const other = withBillingRead(again, read(dayBefore(29), [], NOW + 2, "key_new"));
    expect(other.days).toEqual([]);
    expect(other.keyId).toBe("key_new");
  });

  it("keeps at most a hundred days", () => {
    const many = Array.from({ length: 140 }, (_, n) => cost(dayBefore(n), KEY, 1));
    const doc = withBillingRead(null, read(dayBefore(139), billingDays(many, [], KEY, dayBefore(139))));
    expect(doc.days).toHaveLength(BILLING_DAYS_KEPT);
    expect(doc.from).toBe(dayBefore(BILLING_DAYS_KEPT - 1));
  });

  it("claims a read once every half hour, and a save makes the next one due", () => {
    expect(billingDue(null, NOW)).toBe(true);
    const tried = withBillingTried(null, NOW, "copy-1");
    expect(billingDue(tried, NOW + BILLING_EVERY_MS - 1)).toBe(false);
    expect(billingDue(tried, NOW + BILLING_EVERY_MS)).toBe(true);
    expect(billingDue(withBillingDue(tried), NOW + 1)).toBe(true);
    expect(withBillingDue(withBillingDue(tried))).toBeNull();
  });

  it("keeps what was read when a read fails, with one line, cleared by the next read", () => {
    const doc = withBillingRead(null, read(dayBefore(29), billingDays([cost(today, KEY, 2)], [], KEY, dayBefore(29))));
    const failed = withBillingFailed(doc, NOW + 5, "OpenAI refused the admin key, so what OpenAI charged could not be read.");
    expect(failed.days).toEqual(doc.days);
    expect(failed.failed?.line).toMatch(/refused/);
    expect(withBillingRead(failed, read(dayBefore(2), [], NOW + 6)).failed).toBeNull();
  });

  it("reads a kept document field by field, and refuses another shape", () => {
    const doc = withBillingFailed(withBillingRead(null, read(dayBefore(29), billingDays([cost(today, KEY, 2)], [use(today, KEY, "gpt-5.6-sol")], KEY, dayBefore(29)))), NOW, "a line");
    expect(readOpenAIBilling(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(readOpenAIBilling({ ...doc, days: [{ day: "yesterday", costUsd: 1, othersUsd: 0 }, ...doc.days] })?.days).toEqual(doc.days);
    expect(readOpenAIBilling({ v: 2 })).toBeNull();
  });
});

describe("the Usage page's Codex card", () => {
  const doc = (): OpenAIBillingDoc =>
    withBillingRead(
      null,
      {
        keyId: KEY,
        start: dayBefore(29),
        at: NOW - 60_000,
        days: billingDays(
          [
            cost(today, KEY, 0.4),
            cost(dayBefore(1), KEY, 1.1),
            cost(dayBefore(1), KEY, 0.3, "web search", null),
            cost(dayBefore(1), "key_other", 5),
            cost(dayBefore(10), KEY, 2),
            cost(dayBefore(20), "key_other", 4),
          ],
          [use(today, KEY, "gpt-5.6-sol"), use(dayBefore(1), KEY, "gpt-5.6-sol"), use(dayBefore(10), KEY, "gpt-5.6-terra")],
          KEY,
          dayBefore(29),
        ),
      },
    );

  it("says nothing was charged without an admin key, and asks for a key's choice when none matched", () => {
    expect(codexCharged({ doc: doc(), keyDoc: keyDoc(), adminSet: false, nowMs: NOW, days: 30 }).state).toBe("none");
    expect(codexCharged({ doc: null, keyDoc: keyDoc({ keyId: null, how: null, choices: [{ id: "key_a", name: "a", project: null }] }), adminSet: true, nowMs: NOW, days: 30 }).state).toBe("choose");
    const failed = codexCharged({ doc: null, keyDoc: keyDoc({ keyId: null, how: null, failed: "OpenAI could not be reached, so the account's keys could not be read." }), adminSet: true, nowMs: NOW, days: 30 });
    expect(failed).toMatchObject({ state: "reading", failed: expect.stringMatching(/could not be reached/) });
    // Billing read for another key is not this one's.
    expect(codexCharged({ doc: doc(), keyDoc: keyDoc({ keyId: "key_new" }), adminSet: true, nowMs: NOW, days: 30 }).state).toBe("reading");
  });

  it("gives the period's charge by day, month and model, with the other keys together and today so far", () => {
    const week = codexCharged({ doc: doc(), keyDoc: keyDoc(), adminSet: true, nowMs: NOW, days: 7 });
    expect(week.state).toBe("read");
    expect(week.total.costUsd).toBe(1.8);
    expect(week.othersUsd).toBe(5);
    expect(week.total.tokens).toEqual(tokens(200, 100, 800));
    expect(week.byDay.map((one) => [one.day, one.costUsd, one.soFar])).toEqual([
      [dayBefore(1), 1.4, false],
      [today, 0.4, true],
    ]);
    expect(week.byModel.map((one) => [one.model, one.costUsd, one.requests])).toEqual([
      ["gpt-5.6-sol", 1.5, 4],
      [null, 0.3, 0],
    ]);
    // By month: every kept day, whatever the period.
    expect(week.byMonth.map((one) => [one.month, one.costUsd, one.firstDay, one.lastDay])).toEqual([["2026-12", 3.8, dayBefore(10), today]]);
    const month = codexCharged({ doc: doc(), keyDoc: keyDoc(), adminSet: true, nowMs: NOW, days: 30 });
    expect(month.total.costUsd).toBe(3.8);
    expect(month.othersUsd).toBe(9);
    expect(month.from).toBe(dayBefore(29));
  });

  it("is read back on the page, and an older answer has none", () => {
    const view = codexCharged({ doc: withBillingFailed(doc(), NOW, "a line"), keyDoc: keyDoc(), adminSet: true, nowMs: NOW, days: 30 });
    expect(readCodexCharged(JSON.parse(JSON.stringify(view)))).toEqual(view);
    expect(readCodexCharged(undefined)).toBeNull();
    expect(readCodexCharged({ state: "spent" })).toBeNull();
  });
});
