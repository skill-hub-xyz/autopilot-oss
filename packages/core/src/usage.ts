import { CLAUDE_EFFORT_NAMES, claudeModelName, isClaudeEffort, isClaudeModel, isModelId } from "./claude";
import { readLimitReadings, type LimitReading } from "./plan-limit";
import { CODEX_EFFORT_NAMES, isCodexEffort } from "./skill-library";

/**
 * What a run used, by company and model: for each Claude Code session and each Codex call the
 * worker ran, its cost, its tokens by kind, its turns, how long it worked, the model and effort,
 * and which step of the run it was for. One record, one reader, for both companies.
 *
 * How each company is paid is a fact of how the worker signs in, kept in one place
 * (USAGE_COMPANIES): Claude Code on a Claude plan, a subscription; Codex with an API key, paid by
 * the token. A change of sign-in changes that one line.
 *
 * The cost is Claude Code's own `total_cost_usd`: what the same work would cost through the API.
 * Autopilot's Claude Code signs in with a Claude plan, a subscription, so nothing is billed by
 * the token. Words on screen never call it a charge.
 *
 * Claude Code reports a resumed session's cost and its tokens by model for the whole session so
 * far (it carries them in the session's file), but its turns and its time for the new part only.
 * The worker keeps what each session reported last and records only the difference, so a
 * session picked up again is never counted twice (apps/worker/src/usage.ts).
 *
 * The record goes with the run's result, and the control function writes it on the run's end
 * note, in lines of Autopilot's own that it reads back for the run and ticket pages. While a
 * run goes, each session's share also goes out on a run event (`used`) as the session ends.
 *
 * Browser-safe: the pages read the words and the sums from here.
 */

/**
 * The steps of a run that run a Claude Code session or a Codex call of their own. Codex's three:
 * the plan's review, the code review, and Ask Codex (a review task of its own). The tasks of no
 * run (an explanation, a draft, a fix of conflicts, a test of Claude and Codex) have one each.
 */
export const USAGE_STEPS = [
  "plan",
  "work",
  "tests",
  "checks",
  "merge",
  "look_again",
  "explain",
  "review",
  "plan_review",
  "code_review",
  "review_task",
  "explain_task",
  "draft_task",
  "conflicts_task",
  "connector_test",
  "skill_reading",
  "plan_read",
  "order_task",
  // A run filled from its stream (apps/api's usage-fill.ts): a stream does not name its steps.
  "past_run",
] as const;
export type UsageStep = (typeof USAGE_STEPS)[number];

/** Each step, as people say it. */
export const USAGE_STEP_NAMES: Readonly<Record<UsageStep, string>> = {
  plan: "planning",
  work: "the work",
  tests: "fixing the tests",
  checks: "fixing the checks",
  merge: "merging the default branch",
  look_again: "looking at the change again",
  explain: "explaining the fix",
  review: "answering the code review",
  plan_review: "reviewing the plan",
  code_review: "reviewing the change",
  review_task: "reviewing a pull request",
  explain_task: "explaining a pull request",
  draft_task: "drafting a ticket",
  conflicts_task: "fixing a pull request's conflicts",
  connector_test: "testing Claude and Codex",
  skill_reading: "reading an outside skill",
  plan_read: "reading the plan's limit",
  order_task: "working out the order of tickets",
  past_run: "a past run, its steps not told apart",
};

/** The companies whose models a run uses. */
export type UsageCompany = "anthropic" | "openai";

/** How a company's use is paid, by how the worker signs in. */
export type UsagePaid = "subscription" | "token";

/**
 * Each company: its name as people say it, the tool the worker runs, and how it is paid. This is
 * the one place that says how: Claude Code signs in with a Claude plan, so nothing is charged by
 * the token and its cost is what the same work would cost at API prices; Codex signs in with an
 * API key, so OpenAI charges each token and its cost is an estimate at list prices
 * (CODEX_PRICES).
 */
export const USAGE_COMPANIES: Readonly<Record<UsageCompany, { name: string; tool: string; paid: UsagePaid }>> = {
  anthropic: { name: "Anthropic", tool: "Claude Code", paid: "subscription" },
  openai: { name: "OpenAI", tool: "Codex", paid: "token" },
};

/** The companies in the order the pages list them. */
export const USAGE_COMPANY_ORDER: readonly UsageCompany[] = ["anthropic", "openai"];

const isCompany = (value: unknown): value is UsageCompany => value === "anthropic" || value === "openai";

/** How a model is paid. */
export const paidOf = (company: UsageCompany): UsagePaid => USAGE_COMPANIES[company].paid;

/**
 * OpenAI's list prices, in US dollars per million tokens, standard tier, short context: the
 * table on https://developers.openai.com/api/docs/pricing, read 2026-12-12. `cacheWrite` is the
 * 30-minute cache write; a 12-hour write costs twice that and cannot be told apart, so it is
 * priced as a 30-minute one. Where the page lists no write price, the input price is used.
 * Prompts over 272K input tokens are priced higher ("Long context"); a turn's sum cannot tell
 * that, so it is not applied, and the cost is an estimate. A model not here has no price: its
 * tokens are kept and its cost is not known. Never guess one.
 */
export const CODEX_PRICES: Readonly<Record<string, { input: number; cachedInput: number; cacheWrite: number | null; output: number }>> = {
  "gpt-6.3-astra": { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 },
  "gpt-6.2-astra": { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  "gpt-6.1-sol": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 },
  "gpt-6-astra": { input: 10, cachedInput: 1, cacheWrite: 12.5, output: 50 },
  "gpt-6-sol": { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  "gpt-5.6-sol": { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 30 },
  "gpt-5.6-terra": { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 12 },
  "gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2 },
  "gpt-5.5": { input: 5, cachedInput: 0.5, cacheWrite: null, output: 30 },
};

/**
 * What Codex's tokens cost at list prices. `tokens.input` is the input neither read from nor
 * written to the cache, `cacheRead` the cached input, `cacheWrite` the input written to the
 * cache. Null when the model has no price, or its name is not known.
 */
export function codexCostUsd(model: string | null, tokens: UsageTokens): number | null {
  const price = model === null ? undefined : Object.hasOwn(CODEX_PRICES, model) ? CODEX_PRICES[model] : undefined;
  if (price === undefined) return null;
  return (
    (tokens.input * price.input + tokens.cacheRead * price.cachedInput + tokens.cacheWrite * (price.cacheWrite ?? price.input) + tokens.output * price.output) /
    1_000_000
  );
}

export interface UsageTokens {
  input: number;
  output: number;
  /** Read from the prompt cache. */
  cacheRead: number;
  /** Written to the prompt cache. */
  cacheWrite: number;
}

export interface SessionUsage {
  /** Whose model it was. A record from before Codex was recorded has none: it is Anthropic's. */
  company: UsageCompany;
  step: UsageStep;
  /**
   * The model and effort it was started with. For Claude, null when it is not one a person may
   * pick. For Codex, the model it was given, or the one Codex said it used; null when neither is
   * known (said "Codex's default model").
   */
  model: string | null;
  effort: string | null;
  /**
   * In US dollars. Claude: what it would cost at API prices, null when Claude Code said none (it
   * ended without a result). Codex: an estimate at list prices, null when the model has no price.
   */
  costUsd: number | null;
  tokens: UsageTokens;
  /** Null when Claude Code said none. */
  turns: number | null;
  /** How long Claude Code worked, in milliseconds: waits on the person and on the plan's usage limit are not counted. */
  ms: number;
  /**
   * The Claude plan's limit as the session read it (plan-limit.ts): its first reading and the
   * latest after it. Left out when it read none: a Codex call, a sign-in that is not a
   * subscription, a Claude Code that sends none, or a record from before.
   */
  limits?: LimitReading[];
  /**
   * When the worker joined entries past USAGE_MAX_SESSIONS: how many this one stands for (2 or
   * more), and how many of those had no cost known. Left out for one entry.
   */
  joined?: number;
  joinedMissing?: number;
}

/** The sessions an entry stands for: one, or the entries it joined. */
export const sessionsIn = (one: Pick<SessionUsage, "joined">): number => one.joined ?? 1;
/** The sessions in an entry whose cost is not known. */
export const costMissingIn = (one: Pick<SessionUsage, "joinedMissing" | "costUsd">): number => one.joinedMissing ?? (one.costUsd === null ? 1 : 0);
/** At most this many entries joined into one. */
const MAX_JOINED = 100_000;

/** The sum of the sessions and calls of one company's model at one effort. */
export interface UsageGroup {
  company: UsageCompany;
  model: string | null;
  effort: string | null;
  /** The cost of those that said theirs, as USAGE_COMPANIES says it is paid. Null when none did. */
  costUsd: number | null;
  /** Those whose cost is not known: the cost is then at least costUsd. */
  costMissing: number;
  tokens: UsageTokens;
  ms: number;
  sessions: number;
}

/**
 * The sum of one or more sessions, for a page. The figures at the top are Claude Code's, as they
 * were before Codex was recorded, but for the tokens, which are every company's: a subscription's
 * cost at API prices and a real charge are never added into one number. `by` has each company's
 * model at each effort, Anthropic's first.
 */
export interface UsageTotal {
  /** Claude Code's cost at API prices, of the sessions that said theirs. Null when none did. */
  costUsd: number | null;
  /** Claude Code sessions that ended without saying their cost: the cost is then at least costUsd. */
  costMissing: number;
  /** Every company's tokens. */
  tokens: UsageTokens;
  /** How long Claude Code worked. */
  ms: number;
  /** Every session and call. */
  sessions: number;
  by: UsageGroup[];
}

/** The most sessions one run records: a run runs a handful. */
export const USAGE_MAX_SESSIONS = 40;

const COUNT_MAX = 1e13;
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= COUNT_MAX;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const NO_TOKENS: Readonly<UsageTokens> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export const tokenTotal = (tokens: UsageTokens): number => tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;

export function addTokens(one: UsageTokens, other: UsageTokens): UsageTokens {
  return {
    input: one.input + other.input,
    output: one.output + other.output,
    cacheRead: one.cacheRead + other.cacheRead,
    cacheWrite: one.cacheWrite + other.cacheWrite,
  };
}

function readTokens(value: unknown): UsageTokens | null {
  if (!isRecord(value)) return null;
  const { input, output, cacheRead, cacheWrite } = value;
  if (!isCount(input) || !isCount(output) || !isCount(cacheRead) || !isCount(cacheWrite)) return null;
  return { input: Math.round(input), output: Math.round(output), cacheRead: Math.round(cacheRead), cacheWrite: Math.round(cacheWrite) };
}

/** A model's name as Codex may give it: "gpt-5.6-sol". */
const MODEL_NAME = /^[A-Za-z0-9][\w.:-]{0,59}$/;

/**
 * Whether this is a Claude model's id as a record keeps it: one Autopilot knows, or any id of a
 * model's shape that names Claude, as one an admin added in Settings, Models does, whether or not
 * the code reading it knows that model.
 */
export const isClaudeModelId = (model: unknown): model is string => isClaudeModel(model) || (isModelId(model) && /claude/i.test(model));

/** A model as a record keeps it: Claude's by its id (isClaudeModelId); Codex's any plain name. */
function modelOf(company: UsageCompany, model: unknown): string | null {
  if (company === "anthropic") return isClaudeModelId(model) ? model : null;
  return typeof model === "string" && MODEL_NAME.test(model) ? model : null;
}

function effortOf(company: UsageCompany, effort: unknown): string | null {
  if (company === "anthropic") return isClaudeEffort(effort) ? effort : null;
  return isCodexEffort(effort) ? effort : null;
}

/** One session's record, checked field by field. Null when it is not one. One without a company is Anthropic's. */
export function readSessionUsage(value: unknown): SessionUsage | null {
  if (!isRecord(value)) return null;
  const { step, model, effort, costUsd, turns, ms } = value;
  const company = value.company === undefined ? "anthropic" : value.company;
  if (!isCompany(company)) return null;
  if (!(USAGE_STEPS as readonly unknown[]).includes(step)) return null;
  const tokens = readTokens(value.tokens);
  if (tokens === null) return null;
  if (costUsd !== null && !isCount(costUsd)) return null;
  if (turns !== null && !(isCount(turns) && Number.isInteger(turns))) return null;
  if (!isCount(ms)) return null;
  const limits = company === "anthropic" ? readLimitReadings(value.limits) : undefined;
  const joined = Number.isInteger(value.joined) && (value.joined as number) >= 2 && (value.joined as number) <= MAX_JOINED ? (value.joined as number) : undefined;
  const missing = joined !== undefined && Number.isInteger(value.joinedMissing) && (value.joinedMissing as number) >= 0 ? Math.min(joined, value.joinedMissing as number) : undefined;
  return {
    company,
    step: step as UsageStep,
    model: modelOf(company, model),
    effort: effortOf(company, effort),
    costUsd,
    tokens,
    turns,
    ms: Math.round(ms),
    ...(limits !== undefined && limits.length > 0 ? { limits } : {}),
    ...(joined !== undefined ? { joined } : {}),
    // A cost not known is at least one missing; a known cost joined from known ones, none.
    ...(missing !== undefined ? { joinedMissing: costUsd === null ? Math.max(1, missing) : missing } : {}),
  };
}

/** A run's record, as a worker sent it: the sessions that read, at most USAGE_MAX_SESSIONS. Undefined when it is not a list. */
export function readUsage(value: unknown): SessionUsage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .slice(0, USAGE_MAX_SESSIONS)
    .map(readSessionUsage)
    .filter((one): one is SessionUsage => one !== null);
}

const groupKey = (one: { company: UsageCompany; model: string | null; effort: string | null }) =>
  `${one.company} ${one.model ?? ""} ${one.effort ?? ""}`;

const byCompanyOrder = (a: UsageGroup, b: UsageGroup) =>
  USAGE_COMPANY_ORDER.indexOf(a.company) - USAGE_COMPANY_ORDER.indexOf(b.company) || b.sessions - a.sessions;

/** Groups added up: the same company, model and effort make one. Anthropic's first, then the most used. */
export function addGroups(groups: readonly UsageGroup[]): UsageGroup[] {
  const by = new Map<string, UsageGroup>();
  for (const one of groups) {
    const key = groupKey(one);
    const was = by.get(key);
    if (!was) {
      by.set(key, { ...one, tokens: { ...one.tokens } });
      continue;
    }
    by.set(key, {
      ...was,
      costUsd: was.costUsd === null ? one.costUsd : one.costUsd === null ? was.costUsd : was.costUsd + one.costUsd,
      costMissing: was.costMissing + one.costMissing,
      tokens: addTokens(was.tokens, one.tokens),
      ms: was.ms + one.ms,
      sessions: was.sessions + one.sessions,
    });
  }
  return [...by.values()].sort(byCompanyOrder);
}

const groupOf = (one: SessionUsage): UsageGroup => ({
  company: one.company,
  model: one.model,
  effort: one.effort,
  costUsd: one.costUsd,
  costMissing: costMissingIn(one),
  tokens: one.tokens,
  ms: one.ms,
  sessions: sessionsIn(one),
});

/** The figures at the top of a total, from its groups. */
function totalOf(by: UsageGroup[]): UsageTotal {
  const claude = by.filter((one) => one.company === "anthropic");
  const costs = claude.filter((one) => one.costUsd !== null);
  return {
    costUsd: costs.length === 0 ? null : costs.reduce((sum, one) => sum + one.costUsd!, 0),
    costMissing: claude.reduce((sum, one) => sum + one.costMissing, 0),
    tokens: by.reduce((sum, one) => addTokens(sum, one.tokens), { ...NO_TOKENS }),
    ms: claude.reduce((sum, one) => sum + one.ms, 0),
    sessions: by.reduce((sum, one) => sum + one.sessions, 0),
    by,
  };
}

/** The sum of sessions. Null for none: nothing was recorded. */
export function usageTotal(sessions: readonly SessionUsage[]): UsageTotal | null {
  if (sessions.length === 0) return null;
  return totalOf(addGroups(sessions.map(groupOf)));
}

/** The sum of totals: a ticket's, across its runs. Null for none. */
export function addTotals(totals: readonly (UsageTotal | null | undefined)[]): UsageTotal | null {
  const given = totals.filter((one): one is UsageTotal => one !== null && one !== undefined);
  if (given.length === 0) return null;
  return totalOf(addGroups(given.flatMap((one) => one.by)));
}

/** One company's share of a total: its cost as it is paid, and how many of its sessions or calls have no cost. */
export interface CompanyCost {
  company: UsageCompany;
  costUsd: number | null;
  costMissing: number;
  tokens: number;
}

/** Each company in a total, Anthropic's first. Their costs are never added together. */
export function companyCosts(total: Pick<UsageTotal, "by">): CompanyCost[] {
  return USAGE_COMPANY_ORDER.flatMap((company) => {
    const mine = total.by.filter((one) => one.company === company);
    if (mine.length === 0) return [];
    const known = mine.filter((one) => one.costUsd !== null);
    return [
      {
        company,
        costUsd: known.length === 0 ? null : known.reduce((sum, one) => sum + one.costUsd!, 0),
        costMissing: mine.reduce((sum, one) => sum + one.costMissing, 0),
        tokens: mine.reduce((sum, one) => sum + tokenTotal(one.tokens), 0),
      },
    ];
  });
}

/** A group read back from a page's answer, checked. Null when it is not one. */
export function readUsageGroup(value: unknown): UsageGroup | null {
  if (!isRecord(value) || !isCompany(value.company)) return null;
  const tokens = readTokens(value.tokens);
  const { company, costUsd, costMissing, ms, sessions } = value;
  if (tokens === null || (costUsd !== null && !isCount(costUsd)) || !isCount(costMissing) || !isCount(ms) || !isCount(sessions)) return null;
  return { company, model: modelOf(company, value.model), effort: effortOf(company, value.effort), costUsd, costMissing, tokens, ms, sessions };
}

/** A total read back from a page's answer, checked. Null when it is not one. One without its groups has none. */
export function readUsageTotal(value: unknown): UsageTotal | null {
  if (!isRecord(value)) return null;
  const tokens = readTokens(value.tokens);
  const { costUsd, costMissing, ms, sessions } = value;
  if (tokens === null || (costUsd !== null && !isCount(costUsd)) || !isCount(costMissing) || !isCount(ms) || !isCount(sessions)) return null;
  const by = Array.isArray(value.by) ? value.by.map(readUsageGroup).filter((one): one is UsageGroup => one !== null) : [];
  return { costUsd, costMissing, tokens, ms, sessions, by };
}

// Words, rounded for people. The exact figure goes on hover (the `exact` words).

const grouped = (n: number): string => Math.round(n).toLocaleString("en-US");

/** "$0.42", "$12", "$1,240", "under $0.01". */
export function costWords(usd: number): string {
  if (usd < 0.005) return usd === 0 ? "$0.00" : "under $0.01";
  if (usd < 10) return `$${usd.toFixed(2)}`;
  return `$${grouped(usd)}`;
}

/** The exact cost: "$0.4213". */
export const costExact = (usd: number): string => `$${usd.toFixed(4)}`;

/** "840 tokens", "12K tokens", "1.3M tokens". */
export function tokenWords(n: number): string {
  if (n < 1_000) return `${Math.round(n)} ${Math.round(n) === 1 ? "token" : "tokens"}`;
  if (n < 1_000_000) return `${n < 9_950 ? (n / 1_000).toFixed(1).replace(/\.0$/, "") : Math.round(n / 1_000)}K tokens`;
  return `${n < 9_950_000 ? (n / 1_000_000).toFixed(1).replace(/\.0$/, "") : Math.round(n / 1_000_000)}M tokens`;
}

/** "1,234,567 tokens". */
export const tokenExact = (n: number): string => `${grouped(n)} ${n === 1 ? "token" : "tokens"}`;

/** Each kind, exactly: "1,200 input, 34,000 output, 2,100,000 cache read, 90,000 cache written". */
export const tokenKinds = (tokens: UsageTokens): string =>
  `${grouped(tokens.input)} input, ${grouped(tokens.output)} output, ${grouped(tokens.cacheRead)} read from the cache, ${grouped(tokens.cacheWrite)} written to the cache`;

/** "under 1 min", "14 min", "2 h 5 min". */
export function minutesWords(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (ms < 30_000) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** "13 min 42 s", "1 h 2 min 5 s". */
export function minutesExact(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  const h = Math.floor(seconds / 3_600);
  const m = Math.floor((seconds % 3_600) / 60);
  const s = seconds % 60;
  return [h > 0 ? `${h} h` : "", h > 0 || m > 0 ? `${m} min` : "", `${s} s`].filter(Boolean).join(" ");
}

/** The cost of a total in words: "$0.42 at API prices", "at least $0.42 at API prices", or null when no session said its cost. */
export function totalCostWords(total: UsageTotal): string | null {
  if (total.costUsd === null) return null;
  return `${total.costMissing > 0 ? "at least " : ""}${costWords(total.costUsd)} at API prices`;
}

/** Said where a person would wonder what the cost is. */
export const API_PRICES_HELP =
  "Your Claude plan is a subscription, so this is what the same work would cost through the API.";

/** Said where a person would wonder what Codex's cost is. */
export const LIST_PRICES_HELP =
  "Codex signs in with an API key, so OpenAI charges for each token. This is an estimate at its list prices.";

/** Said for a model whose price Autopilot does not know. */
export const NO_PRICE_WORDS = "price not known for this model";

/** Said when a Claude Code session ended before Claude Code said its cost. */
export const COST_MISSING_HELP = "A Claude Code session ended before it said what it cost, so the cost is at least this.";

/** Said when some of Codex's calls were of a model whose price is not known. */
export const PRICE_MISSING_HELP = "Some of Codex's calls were of a model whose price Autopilot does not know, so the cost is at least this.";

/** How a company is paid, in words: "On a subscription", "Paid by the token". */
export const paidWords = (company: UsageCompany): string =>
  paidOf(company) === "subscription" ? "On a subscription" : "Paid by the token";

/** What a company's cost is, for the hover: the subscription's or the token's. */
export const paidHelp = (company: UsageCompany): string => (paidOf(company) === "subscription" ? API_PRICES_HELP : LIST_PRICES_HELP);

/** The words after a cost: "at API prices", "at list prices". */
export const pricesWords = (company: UsageCompany): string => (paidOf(company) === "subscription" ? "at API prices" : "at list prices");

/**
 * A company's cost, or a group's, in words: "$0.42 at API prices", "at least $0.18 at list
 * prices", or, when none is known, null for a subscription (nothing said) and "price not known
 * for this model" for a model paid by the token.
 */
export function companyCostWords(company: UsageCompany, cost: { costUsd: number | null; costMissing: number }): string | null {
  if (cost.costUsd === null) return paidOf(company) === "subscription" ? null : NO_PRICE_WORDS;
  return `${cost.costMissing > 0 ? "at least " : ""}${costWords(cost.costUsd)} ${pricesWords(company)}`;
}

/** Why a company's cost reads "at least". */
export const costMissingHelp = (company: UsageCompany): string => (company === "anthropic" ? COST_MISSING_HELP : PRICE_MISSING_HELP);

/** A model as people name it: "Opus 5.6", "gpt-5.6-sol", "Codex's default model". */
export function usageModelWords(company: UsageCompany, model: string | null): string {
  if (company === "anthropic") return model !== null && isClaudeModel(model) ? claudeModelName(model) : "Claude";
  return model ?? "Codex's default model";
}

/** An effort as people say it: "Max effort". Null when it is not known. */
export function usageEffortWords(company: UsageCompany, effort: string | null): string | null {
  if (company === "anthropic") return effort !== null && isClaudeEffort(effort) ? CLAUDE_EFFORT_NAMES[effort] : null;
  return effort !== null && isCodexEffort(effort) ? CODEX_EFFORT_NAMES[effort] : null;
}

/** A group's name: "Opus 5.6 · Max effort", "Codex's default model · High effort". */
export function usageGroupName(group: Pick<UsageGroup, "company" | "model" | "effort">): string {
  const effort = usageEffortWords(group.company, group.effort);
  return `${usageModelWords(group.company, group.model)}${effort === null ? "" : ` · ${effort}`}`;
}

// The lines on a run's end note. Autopilot's own, never quoted: the pages read them back.

const NOTE_HEAD =
  "Claude Code's use in this run, at API prices. The Claude plan is a subscription, so this is what the same work would cost through the API:";
/** The head when Codex is in the record too: how each is paid. */
const NOTE_HEAD_BOTH =
  "What this run used. Claude Code's cost is at API prices: the Claude plan is a subscription, so it is what the same work would cost through the API. Codex is paid by the token: its cost is an estimate at list prices:";
const NOTE_LINE =
  /^- (Claude Code|Codex), ([a-z_]{1,20}): `([\w.:@/[\]-]{1,80})` at `([a-z]{1,10})`, (\d{1,9}|\?) turns, (\d{1,12}) s, (\d{1,15}) input, (\d{1,15}) output, (\d{1,15}) cache read and (\d{1,15}) cache written tokens, (?:\$(\d{1,9}(?:\.\d{1,8})?) at (API|list) prices|cost not said|price not known)$/;

const TOOL_COMPANY: Readonly<Record<string, UsageCompany>> = { "Claude Code": "anthropic", Codex: "openai" };

/** The note's lines for a run's sessions. Empty for none. */
export function usageNoteLines(sessions: readonly SessionUsage[]): string[] {
  if (sessions.length === 0) return [];
  const both = sessions.some((one) => one.company !== "anthropic");
  return [
    both ? NOTE_HEAD_BOTH : NOTE_HEAD,
    "",
    ...sessions.slice(0, USAGE_MAX_SESSIONS).map(
      (one) =>
        `- ${USAGE_COMPANIES[one.company].tool}, ${one.step}: \`${one.model ?? "unknown"}\` at \`${one.effort ?? "unknown"}\`, ${one.turns ?? "?"} turns, ${Math.round(one.ms / 1_000)} s, ` +
        `${one.tokens.input} input, ${one.tokens.output} output, ${one.tokens.cacheRead} cache read and ${one.tokens.cacheWrite} cache written tokens, ` +
        (one.costUsd === null
          ? one.company === "anthropic"
            ? "cost not said"
            : "price not known"
          : `$${one.costUsd.toFixed(6).replace(/0+$/, "").replace(/\.$/, "")} ${pricesWords(one.company)}`),
    ),
  ];
}

/** The sessions a note's lines record, in their order. Empty when it has none. */
export function readUsageNote(body: string): SessionUsage[] {
  const sessions: SessionUsage[] = [];
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const found = NOTE_LINE.exec(line.trim());
    if (!found) continue;
    const [, tool, step, model, effort, turns, seconds, input, output, cacheRead, cacheWrite, cost, prices] = found;
    const company = TOOL_COMPANY[tool!]!;
    // A cost said in the other company's words is not one this wrote.
    if (prices !== undefined && prices !== (company === "anthropic" ? "API" : "list")) continue;
    const one = readSessionUsage({
      company,
      step,
      // Written for a model that is not known.
      model: model === "unknown" ? null : model,
      effort,
      costUsd: cost === undefined ? null : Number(cost),
      tokens: { input: Number(input), output: Number(output), cacheRead: Number(cacheRead), cacheWrite: Number(cacheWrite) },
      turns: turns === "?" ? null : Number(turns),
      ms: Number(seconds) * 1_000,
    });
    if (one) sessions.push(one);
    if (sessions.length >= USAGE_MAX_SESSIONS) break;
  }
  return sessions;
}
