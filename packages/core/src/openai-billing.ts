import { NO_TOKENS, addTokens, type UsageTokens } from "./usage";

/**
 * What OpenAI charged Autopilot's Codex, from OpenAI's own billing (docs/how-it-works.md, "What
 * OpenAI charged"). Codex signs in with an API key and OpenAI bills by the token, but only its
 * administration endpoints say what was charged, and only an organization admin key may call them.
 * With one saved in Settings, the control function reads, at most every BILLING_EVERY_MS:
 * - which of the account's keys is Autopilot's (the key Codex runs with), matched by the redacted
 *   value OpenAI lists for each key, or chosen by a person when none or several match: kept in
 *   OPENAI_KEY_KEY, never a value;
 * - the costs by day, by key and line item, and the completions' tokens by day and model of
 *   Autopilot's key: kept in one bounded document, OPENAI_BILLING_KEY, per day Autopilot's key's
 *   cost by line item and tokens by model, and every other key's cost together, never their names.
 *
 * The account is shared with other things than Autopilot, so the account's total is never called
 * Autopilot's. A run's own figure stays Codex's estimate at list prices: OpenAI bills by day.
 *
 * Browser-safe: the Usage page reads its shape (CodexCharged) from here.
 */

export const OPENAI_BILLING_KEY = "config/usage/openai-billing.json";
export const OPENAI_KEY_KEY = "config/usage/openai-key.json";

/** How often OpenAI's billing is read, at most: the tick runs every minute. */
export const BILLING_EVERY_MS = 30 * 60_000;
/** The first read goes back this many days, today with them. */
export const BILLING_FIRST_DAYS = 30;
/** Each read after it reads these days again, today with them: OpenAI's newest days settle late. */
export const BILLING_AGAIN_DAYS = 3;
/** The days the document keeps, the newest. */
export const BILLING_DAYS_KEPT = 100;
/** Line items and models a day keeps, the costliest and the most used. */
const LINES_KEPT = 60;
const MODELS_KEPT = 30;
/** Keys a person may choose from. */
export const KEY_CHOICES_KEPT = 100;
const LINE_MAX = 300;

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const KEY_ID = /^[\w-]{1,100}$/;
const NAME_MAX = 120;
const ITEM_MAX = 120;

export const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: string, n: number): string => dayOfMs(dayMs(day) + n * DAY_MS);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isCount = (value: unknown): value is number => isNumber(value) && value >= 0 && value <= 1e13;
const isTime = (value: unknown): value is number => isNumber(value) && value > 0;
const round = (n: number) => Math.round(n * 1e6) / 1e6;
const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : null;

// What OpenAI's answers are read into (packages/connectors' openai-admin.ts reads them).

/** One cost result: a day's charge for one key and line item. `keyId` null: not tied to a key. */
export interface CostRow {
  day: string;
  keyId: string | null;
  item: string | null;
  model: string | null;
  usd: number;
}

/** One completions result: a day's tokens for one key and model. */
export interface UsageRow {
  day: string;
  keyId: string | null;
  model: string | null;
  tokens: UsageTokens;
  requests: number;
}

// The document of billing as read.

/** One line item Autopilot's key was charged for on a day, "gpt-5.6-sol, input" and its model. */
export interface BillingLine {
  item: string;
  model: string | null;
  costUsd: number;
}

/** One model's tokens on Autopilot's key on a day, as OpenAI counted them. */
export interface BillingModel {
  model: string | null;
  tokens: UsageTokens;
  requests: number;
}

export interface BillingDay {
  /** YYYY-MM-DD, UTC: OpenAI's day buckets. */
  day: string;
  /** What OpenAI charged Autopilot's key that day, in US dollars. */
  costUsd: number;
  lines: BillingLine[];
  models: BillingModel[];
  /** Every other key on the account that day, and charges tied to no key, together. */
  othersUsd: number;
}

export interface OpenAIBillingDoc {
  v: 1;
  /** The key the days are Autopilot's for. Another key read again from nothing. */
  keyId: string | null;
  /** YYYY-MM-DD: the first day the reads cover. Null before any read. */
  from: string | null;
  /** Days with any charge or tokens, oldest first. A day read with none is left out. */
  days: BillingDay[];
  /** When billing was last read whole, epoch ms. */
  readAt: number | null;
  /** When a read last started, epoch ms: one at most every BILLING_EVERY_MS, across copies. */
  triedAt: number | null;
  /** The copy that claimed it: a random id, so that two claims written at once never read alike. */
  claim: string | null;
  /** The last read's failure, in one plain line: what was read before stays. Null after a read. */
  failed: { at: number; line: string } | null;
}

export const NO_BILLING: Readonly<OpenAIBillingDoc> = { v: 1, keyId: null, from: null, days: [], readAt: null, triedAt: null, claim: null, failed: null };

function readTokens(value: unknown): UsageTokens | null {
  if (!isRecord(value)) return null;
  const { input, output, cacheRead, cacheWrite } = value;
  if (!isCount(input) || !isCount(output) || !isCount(cacheRead) || !isCount(cacheWrite)) return null;
  return { input, output, cacheRead, cacheWrite };
}

function readLine(value: unknown): BillingLine | null {
  if (!isRecord(value) || !isNumber(value.costUsd)) return null;
  const item = text(value.item, ITEM_MAX);
  if (item === null) return null;
  return { item, model: text(value.model, ITEM_MAX), costUsd: value.costUsd };
}

function readModel(value: unknown): BillingModel | null {
  if (!isRecord(value)) return null;
  const tokens = readTokens(value.tokens);
  if (tokens === null || !isCount(value.requests)) return null;
  return { model: text(value.model, ITEM_MAX), tokens, requests: value.requests };
}

const list = <T,>(value: unknown, read: (one: unknown) => T | null, max: number): T[] =>
  Array.isArray(value) ? value.slice(0, max).map(read).filter((one): one is T => one !== null) : [];

function readDay(value: unknown): BillingDay | null {
  if (!isRecord(value) || typeof value.day !== "string" || !DAY.test(value.day) || !isNumber(value.costUsd) || !isNumber(value.othersUsd)) return null;
  return {
    day: value.day,
    costUsd: value.costUsd,
    lines: list(value.lines, readLine, LINES_KEPT),
    models: list(value.models, readModel, MODELS_KEPT),
    othersUsd: value.othersUsd,
  };
}

/** The document as kept, checked. Null when it is not one: it is read again from nothing. */
export function readOpenAIBilling(value: unknown): OpenAIBillingDoc | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const keyId = typeof value.keyId === "string" && KEY_ID.test(value.keyId) ? value.keyId : null;
  const days = list(value.days, readDay, BILLING_DAYS_KEPT * 2)
    .sort((a, b) => a.day.localeCompare(b.day))
    .filter((one, i, all) => i === 0 || all[i - 1]!.day !== one.day);
  const failed =
    isRecord(value.failed) && isTime(value.failed.at) && text(value.failed.line, LINE_MAX) !== null
      ? { at: value.failed.at, line: text(value.failed.line, LINE_MAX)! }
      : null;
  return {
    v: 1,
    keyId,
    from: typeof value.from === "string" && DAY.test(value.from) ? value.from : null,
    days,
    readAt: isTime(value.readAt) ? value.readAt : null,
    triedAt: isTime(value.triedAt) ? value.triedAt : null,
    claim: typeof value.claim === "string" && /^[\w-]{1,40}$/.test(value.claim) ? value.claim : null,
    failed,
  };
}

/** Whether a read is due: none started within BILLING_EVERY_MS. */
export const billingDue = (doc: OpenAIBillingDoc | null, nowMs: number): boolean =>
  doc?.triedAt == null || nowMs - doc.triedAt >= BILLING_EVERY_MS || doc.triedAt > nowMs;

/** The document with a read started now: the claim one copy makes, by its own id, before it reads. */
export const withBillingTried = (doc: OpenAIBillingDoc | null, nowMs: number, claim: string): OpenAIBillingDoc => ({ ...(doc ?? NO_BILLING), triedAt: nowMs, claim });

/** The document with the next read due at once (a key was saved or chosen). Null when it is due already. */
export function withBillingDue(doc: OpenAIBillingDoc | null): OpenAIBillingDoc | null {
  if (doc === null || doc.triedAt === null) return null;
  return { ...doc, triedAt: null };
}

/**
 * The first day to read: back BILLING_FIRST_DAYS on the first read, or when the key changed;
 * else BILLING_AGAIN_DAYS, today with them. `full` says which.
 */
export function billingStart(doc: OpenAIBillingDoc | null, keyId: string, nowMs: number): { start: string; full: boolean } {
  const today = dayOfMs(nowMs);
  const full = doc === null || doc.readAt === null || doc.keyId !== keyId || doc.from === null;
  return { start: addDays(today, -((full ? BILLING_FIRST_DAYS : BILLING_AGAIN_DAYS) - 1)), full };
}

/**
 * The days of one read, from OpenAI's cost and completions results: Autopilot's key's charge by
 * line item and its tokens by model, and every other key's charge together. Only days from
 * `start` count; a day with no charge and no token is left out.
 */
export function billingDays(costs: readonly CostRow[], usage: readonly UsageRow[], keyId: string, start: string): BillingDay[] {
  const by = new Map<string, { costUsd: number; othersUsd: number; lines: Map<string, BillingLine>; models: Map<string, BillingModel> }>();
  const dayOf = (day: string) => {
    let one = by.get(day);
    if (!one) by.set(day, (one = { costUsd: 0, othersUsd: 0, lines: new Map(), models: new Map() }));
    return one;
  };
  for (const row of costs) {
    if (!DAY.test(row.day) || row.day < start || !isNumber(row.usd)) continue;
    const day = dayOf(row.day);
    if (row.keyId !== keyId) {
      day.othersUsd += row.usd;
      continue;
    }
    day.costUsd += row.usd;
    const item = text(row.item, ITEM_MAX) ?? "Other charges";
    const was = day.lines.get(item);
    day.lines.set(item, { item, model: was?.model ?? text(row.model, ITEM_MAX), costUsd: (was?.costUsd ?? 0) + row.usd });
  }
  for (const row of usage) {
    if (!DAY.test(row.day) || row.day < start || row.keyId !== keyId) continue;
    const day = dayOf(row.day);
    const model = text(row.model, ITEM_MAX);
    const was = day.models.get(model ?? "");
    day.models.set(model ?? "", {
      model,
      tokens: addTokens(was?.tokens ?? NO_TOKENS, row.tokens),
      requests: (was?.requests ?? 0) + row.requests,
    });
  }
  return [...by.entries()]
    .map(([day, one]) => ({
      day,
      costUsd: round(one.costUsd),
      othersUsd: round(one.othersUsd),
      lines: [...one.lines.values()]
        .sort((a, b) => b.costUsd - a.costUsd)
        .slice(0, LINES_KEPT)
        .map((line) => ({ ...line, costUsd: round(line.costUsd) })),
      models: [...one.models.values()].sort((a, b) => tokenSum(b.tokens) - tokenSum(a.tokens)).slice(0, MODELS_KEPT),
    }))
    .filter((one) => one.costUsd !== 0 || one.othersUsd !== 0 || one.models.some((model) => tokenSum(model.tokens) > 0))
    .sort((a, b) => a.day.localeCompare(b.day));
}

const tokenSum = (tokens: UsageTokens) => tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;

/**
 * The document after a read from `start`: the days read take the place of every kept day from
 * `start` on (a day OpenAI now says had nothing goes), the days before stay, bounded to
 * BILLING_DAYS_KEPT. Another key than the kept one starts from nothing. The failure is cleared.
 */
export function withBillingRead(doc: OpenAIBillingDoc | null, read: { keyId: string; start: string; days: readonly BillingDay[]; at: number }): OpenAIBillingDoc {
  const was = doc ?? NO_BILLING;
  const same = was.keyId === read.keyId && was.from !== null && was.readAt !== null;
  const kept = same ? was.days.filter((one) => one.day < read.start) : [];
  const oldest = addDays(dayOfMs(read.at), -(BILLING_DAYS_KEPT - 1));
  const days = [...kept, ...read.days.filter((one) => one.day >= read.start)].filter((one) => one.day >= oldest).sort((a, b) => a.day.localeCompare(b.day));
  const from = same && was.from! < read.start ? was.from! : read.start;
  return { ...was, keyId: read.keyId, from: from < oldest ? oldest : from, days, readAt: read.at, failed: null };
}

/** The document after a read that failed: what was read stays, with the one line. */
export function withBillingFailed(doc: OpenAIBillingDoc | null, at: number, line: string): OpenAIBillingDoc {
  return { ...(doc ?? NO_BILLING), failed: { at, line: line.trim().slice(0, LINE_MAX) || "OpenAI's billing could not be read." } };
}

// Which key is Autopilot's.

/** One of the account's keys, as a person may choose it: its name and its project's, never its value. */
export interface KeyChoice {
  id: string;
  name: string;
  project: string | null;
}

export interface OpenAIKeyDoc {
  v: 1;
  /** The key Autopilot's Codex runs with. Null: not known. */
  keyId: string | null;
  /** Its name, as OpenAI lists it. */
  name: string | null;
  /** Found by its redacted value, or chosen by a person. Null with no key. */
  how: "matched" | "chosen" | null;
  /**
   * The two saves it was made for, by the Settings record's time of each ("outside" when set
   * outside Autopilot): another save makes it again.
   */
  admin: string | null;
  codex: string | null;
  /** When it was made, epoch ms. */
  at: number;
  /** When none or several matched: the account's keys, to choose from. Empty otherwise. */
  choices: KeyChoice[];
  /** One plain line when the keys could not be listed. Null otherwise. */
  failed: string | null;
}

function readChoice(value: unknown): KeyChoice | null {
  if (!isRecord(value) || typeof value.id !== "string" || !KEY_ID.test(value.id)) return null;
  const name = text(value.name, NAME_MAX);
  return name === null ? null : { id: value.id, name, project: text(value.project, NAME_MAX) };
}

/** The key document as kept, checked. Null when it is not one. */
export function readOpenAIKeyDoc(value: unknown): OpenAIKeyDoc | null {
  if (!isRecord(value) || value.v !== 1 || !isTime(value.at)) return null;
  const keyId = typeof value.keyId === "string" && KEY_ID.test(value.keyId) ? value.keyId : null;
  const how = keyId !== null && (value.how === "matched" || value.how === "chosen") ? value.how : null;
  return {
    v: 1,
    keyId: how === null ? null : keyId,
    name: how === null ? null : text(value.name, NAME_MAX),
    how,
    admin: text(value.admin, 60),
    codex: text(value.codex, 60),
    at: value.at,
    choices: list(value.choices, readChoice, KEY_CHOICES_KEPT),
    failed: text(value.failed, LINE_MAX),
  };
}

/**
 * Whether a redacted value OpenAI lists ("sk-abc...def", "sk-proj-****wxyz") can be this key: it
 * starts with the part before the gap and ends with the part after, asterisks dropped. Compared in
 * memory only.
 */
export function redactedMatches(redacted: string, key: string): boolean {
  const parts = redacted.trim().split(/\.{3}|…|\*{3,}/);
  if (parts.length !== 2) return false;
  const head = parts[0]!.replace(/\*+$/, "");
  const tail = parts[1]!.replace(/^\*+/, "");
  if (head.length < 2 || tail.length < 2 || key.length < head.length + tail.length) return false;
  return key.startsWith(head) && key.endsWith(tail);
}

/** One key as the account lists it, with its redacted value: never kept. */
export interface ListedKey extends KeyChoice {
  redacted: string;
}

/**
 * Which listed key is the saved one: the one whose redacted value matches it. None or several:
 * no key, and every listed key to choose from, by name.
 */
export function matchKey(keys: readonly ListedKey[], key: string): { key: KeyChoice | null; choices: KeyChoice[] } {
  const found = keys.filter((one) => redactedMatches(one.redacted, key));
  const plain = (one: ListedKey): KeyChoice => ({ id: one.id, name: one.name, project: one.project });
  if (found.length === 1) return { key: plain(found[0]!), choices: [] };
  const seen = new Set<string>();
  const choices = keys.filter((one) => !seen.has(one.id) && seen.add(one.id)).map(plain);
  return { key: null, choices: choices.slice(0, KEY_CHOICES_KEPT) };
}

// The Usage page's Codex card.

export interface ChargedSpan {
  /** What OpenAI charged Autopilot's key, in US dollars. */
  costUsd: number;
  tokens: UsageTokens;
  requests: number;
}

export interface ChargedDay extends ChargedSpan {
  day: string;
  /** Today, UTC: OpenAI has not settled it, so the figure is so far. */
  soFar: boolean;
}

export interface ChargedMonth extends ChargedSpan {
  /** YYYY-MM. */
  month: string;
  /** The first and last day of the month the kept days cover. */
  firstDay: string;
  lastDay: string;
}

/** A model's charge (its line items) and tokens over the period. `model` null: charges of no model. */
export interface ChargedModel extends ChargedSpan {
  model: string | null;
}

/**
 * What OpenAI charged, for the Usage page's Codex card:
 * - "none": no admin key is saved: the card is Codex's estimate, and says how to see the charge;
 * - "choose": the account's keys are listed, and none or several is the Codex key: Settings asks;
 * - "reading": an admin key and Autopilot's key, and billing not read for it (a read is under way,
 *   or failed: `failed` says);
 * - "read": billing read for Autopilot's key: the period's charge, by day, month and model.
 */
export interface CodexCharged {
  state: "none" | "choose" | "reading" | "read";
  /** When billing was last read, epoch ms. */
  readAt: number | null;
  /** One plain line when the last read, or the listing of the keys, failed. What was read stays. */
  failed: string | null;
  /** YYYY-MM-DD: the first day billing covers. */
  from: string | null;
  /** The period's charge. Zero before any read. */
  total: ChargedSpan;
  /** Every other key on the account, and charges tied to no key, in the period: never their names. */
  othersUsd: number;
  /** The period's days with any of Autopilot's key's use, oldest first. */
  byDay: ChargedDay[];
  /** Every calendar month the kept days touch, oldest first. */
  byMonth: ChargedMonth[];
  /** The period's models, the costliest first. */
  byModel: ChargedModel[];
}

const NO_SPAN: Readonly<ChargedSpan> = { costUsd: 0, tokens: { ...NO_TOKENS }, requests: 0 };

const addSpan = <T extends ChargedSpan>(into: T, one: ChargedSpan): T => ({
  ...into,
  costUsd: round(into.costUsd + one.costUsd),
  tokens: addTokens(into.tokens, one.tokens),
  requests: into.requests + one.requests,
});

const daySpan = (day: BillingDay): ChargedSpan => ({
  costUsd: day.costUsd,
  tokens: day.models.reduce((sum, one) => addTokens(sum, one.tokens), { ...NO_TOKENS }),
  requests: day.models.reduce((sum, one) => sum + one.requests, 0),
});

/**
 * The card's view for the last `days` days up to `nowMs`. `adminSet`: whether an admin key is
 * saved; `keyDoc` which key is Autopilot's; `doc` what was read.
 */
export function codexCharged(input: { doc: OpenAIBillingDoc | null; keyDoc: OpenAIKeyDoc | null; adminSet: boolean; nowMs: number; days: number }): CodexCharged {
  const { doc, keyDoc, adminSet, nowMs, days } = input;
  const empty: CodexCharged = { state: "none", readAt: null, failed: null, from: null, total: { ...NO_SPAN, tokens: { ...NO_TOKENS } }, othersUsd: 0, byDay: [], byMonth: [], byModel: [] };
  if (!adminSet) return empty;
  const keyId = keyDoc?.keyId ?? null;
  if (keyId === null) return { ...empty, state: keyDoc !== null && keyDoc.choices.length > 0 ? "choose" : "reading", failed: keyDoc?.failed ?? null };
  const failed = doc?.failed?.line ?? null;
  if (doc === null || doc.keyId !== keyId || doc.readAt === null) return { ...empty, state: "reading", failed };
  const today = dayOfMs(nowMs);
  const start = addDays(today, -(days - 1));
  const inPeriod = doc.days.filter((one) => one.day >= start && one.day <= today);
  // Days of the other keys alone count in their total, and make no row of Autopilot's.
  const mine = (one: BillingDay) => one.costUsd !== 0 || one.models.some((model) => tokenSum(model.tokens) > 0);
  const months = new Map<string, ChargedMonth>();
  for (const one of doc.days) {
    if (one.day > today || !mine(one)) continue;
    const month = one.day.slice(0, 7);
    const was = months.get(month) ?? { month, firstDay: one.day, lastDay: one.day, ...NO_SPAN, tokens: { ...NO_TOKENS } };
    months.set(month, { ...addSpan(was, daySpan(one)), firstDay: was.firstDay < one.day ? was.firstDay : one.day, lastDay: was.lastDay > one.day ? was.lastDay : one.day });
  }
  const models = new Map<string, ChargedModel>();
  const modelOf = (model: string | null) => models.get(model ?? "") ?? { model, ...NO_SPAN, tokens: { ...NO_TOKENS } };
  for (const one of inPeriod) {
    for (const line of one.lines) models.set(line.model ?? "", { ...modelOf(line.model), costUsd: round(modelOf(line.model).costUsd + line.costUsd) });
    for (const used of one.models) models.set(used.model ?? "", addSpan(modelOf(used.model), { costUsd: 0, tokens: used.tokens, requests: used.requests }));
  }
  return {
    state: "read",
    readAt: doc.readAt,
    failed,
    from: doc.from,
    total: inPeriod.reduce<ChargedSpan>((sum, one) => addSpan(sum, daySpan(one)), { ...NO_SPAN, tokens: { ...NO_TOKENS } }),
    othersUsd: round(inPeriod.reduce((sum, one) => sum + one.othersUsd, 0)),
    byDay: inPeriod.filter(mine).map((one) => ({ day: one.day, soFar: one.day === today, ...daySpan(one) })),
    byMonth: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
    byModel: [...models.values()].sort((a, b) => b.costUsd - a.costUsd || tokenSum(b.tokens) - tokenSum(a.tokens)),
  };
}

function readSpan(value: unknown): ChargedSpan | null {
  if (!isRecord(value) || !isNumber(value.costUsd) || !isCount(value.requests)) return null;
  const tokens = readTokens(value.tokens);
  return tokens === null ? null : { costUsd: value.costUsd, tokens, requests: value.requests };
}

/** The card's view read back on the page, checked. Null when it is not one (an older control function). */
export function readCodexCharged(value: unknown): CodexCharged | null {
  if (!isRecord(value)) return null;
  const state = value.state;
  if (state !== "none" && state !== "choose" && state !== "reading" && state !== "read") return null;
  const total = readSpan(value.total);
  if (total === null || !isNumber(value.othersUsd)) return null;
  const days = Array.isArray(value.byDay) ? value.byDay : [];
  const months = Array.isArray(value.byMonth) ? value.byMonth : [];
  const models = Array.isArray(value.byModel) ? value.byModel : [];
  return {
    state,
    readAt: isTime(value.readAt) ? value.readAt : null,
    failed: text(value.failed, LINE_MAX),
    from: typeof value.from === "string" && DAY.test(value.from) ? value.from : null,
    total,
    othersUsd: value.othersUsd,
    byDay: days.flatMap((one) => {
      const span = readSpan(one);
      return span && isRecord(one) && typeof one.day === "string" && DAY.test(one.day) ? [{ ...span, day: one.day, soFar: one.soFar === true }] : [];
    }),
    byMonth: months.flatMap((one) => {
      const span = readSpan(one);
      if (!span || !isRecord(one) || typeof one.month !== "string" || !/^\d{4}-\d{2}$/.test(one.month)) return [];
      if (typeof one.firstDay !== "string" || !DAY.test(one.firstDay) || typeof one.lastDay !== "string" || !DAY.test(one.lastDay)) return [];
      return [{ ...span, month: one.month, firstDay: one.firstDay, lastDay: one.lastDay }];
    }),
    byModel: models.flatMap((one) => {
      const span = readSpan(one);
      return span && isRecord(one) ? [{ ...span, model: text(one.model, ITEM_MAX) }] : [];
    }),
  };
}
