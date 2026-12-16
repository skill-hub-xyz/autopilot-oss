import { USAGE_COMPANY_ORDER, type UsageCompany } from "./usage";
import { FRESH_READING_MS, readPlanLimitView, type PlanLimitView } from "./plan-limit";
import { readUsagePage, type UsagePage } from "./usage-page";
import { readCodexCharged, type CodexCharged } from "./openai-billing";
import { readUsageShown, type UsageShown } from "./usage-plans";
import { readUsagePeople, type UsagePeople } from "./usage-people";

/**
 * The Usage page's answer (GET /api/usage), as one contract: how each agent signs in, the plan's
 * status, and each agent's use by run, day and calendar month (docs/how-it-works.md, "What runs
 * used"). How an agent is paid is never read from a constant: it is the sign-in seen in use, or,
 * before any is seen, the one saved in Settings.
 *
 * Browser-safe: the page reads its shape and its checks from here.
 */

// How each agent signs in.

/** A Claude plan or a ChatGPT plan ("subscription"), or an API key paid by the token ("api_key"). */
export type SignInKind = "subscription" | "api_key";

/**
 * Where the kind was found: "seen" in use by a worker (Claude Code's init and its plan readings,
 * Codex's key in use, or the same in a past run's stream), or "saved" from the shape of the
 * credential when it was saved in Settings.
 */
export type SignInHow = "seen" | "saved";

export interface AgentSignIn {
  company: UsageCompany;
  /** Null when neither seen nor saved: nothing is said of how it is paid. */
  kind: SignInKind | null;
  /** Null with `kind`. */
  how: SignInHow | null;
  /** When it was seen or saved, epoch ms. Null with `kind`. */
  at: number | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isCompany = (value: unknown): value is UsageCompany => value === "anthropic" || value === "openai";
export const isSignInKind = (value: unknown): value is SignInKind => value === "subscription" || value === "api_key";

/** One agent's sign-in, checked. Null when it is not one. */
export function readAgentSignIn(value: unknown): AgentSignIn | null {
  if (!isRecord(value) || !isCompany(value.company)) return null;
  if (value.kind === null) return { company: value.company, kind: null, how: null, at: null };
  if (!isSignInKind(value.kind) || (value.how !== "seen" && value.how !== "saved") || !isNumber(value.at) || value.at <= 0) return null;
  return { company: value.company, kind: value.kind, how: value.how, at: Math.round(value.at) };
}

/** Each company's sign-in, Anthropic's first; one not given is not known. */
export function readSignIns(value: unknown): AgentSignIn[] {
  const given = Array.isArray(value) ? value.map(readAgentSignIn).filter((one): one is AgentSignIn => one !== null) : [];
  return USAGE_COMPANY_ORDER.map((company) => given.find((one) => one.company === company) ?? { company, kind: null, how: null, at: null });
}

/**
 * Whether the page, as it opens, asks for a fresh read (one POST to READ_PLAN_PATH, never on its
 * polls): Claude is not known to be on a key, no read is under way, none failed within
 * FRESH_READING_MS, and the newest reading is missing or older than FRESH_READING_MS. The control
 * function checks the same again.
 */
export function wantsFreshRead(view: UsageView, nowMs: number): boolean {
  // The team's totals read no one plan; a person with no plan has none to read.
  if (view.shown && (view.shown.plan === null || view.shown.plan.whose === "none")) return false;
  const claude = view.signIn.find((one) => one.company === "anthropic");
  if (claude?.kind === "api_key") return false;
  const fresh = view.limit.fresh;
  if (fresh.state === "reading") return false;
  if (fresh.state === "failed" && fresh.at !== null && nowMs - fresh.at < FRESH_READING_MS) return false;
  const reading = view.limit.reading;
  return reading === null || nowMs - reading.at >= FRESH_READING_MS;
}

/** POST: asks the control function to read the plan now. */
export const READ_PLAN_PATH = "/api/usage/read";

/**
 * The answer to READ_PLAN_PATH. `started`: a read-the-plan task was started. Otherwise why not:
 * a reading younger than FRESH_READING_MS exists ("fresh"), one is under way ("under_way"), Claude
 * signs in with a key ("api_key"), the person shown has no token of their own and the shared one
 * is not theirs ("no_token", Team, step 4: no plan of theirs to read), or it could not be started
 * ("failed", said on the card as the fresh read's failure).
 */
export interface ReadPlanAnswer {
  started: boolean;
  why: "started" | "fresh" | "under_way" | "api_key" | "no_token" | "failed";
}

export function readReadPlanAnswer(value: unknown): ReadPlanAnswer | null {
  if (!isRecord(value) || typeof value.started !== "boolean") return null;
  const why = value.why;
  if (why !== "started" && why !== "fresh" && why !== "under_way" && why !== "api_key" && why !== "no_token" && why !== "failed") return null;
  return { started: value.started, why };
}

// The whole answer.

/**
 * GET /api/usage?days=: the plan's status (`limit`, also GET /api/usage/limit for Runners and the
 * Send sheet), the period's page (`page`, null when the sums could not be read; its `agents` has
 * each agent's use), how each agent signs in (`signIn`, Anthropic's first), and what OpenAI
 * charged Autopilot's Codex key in the period, from OpenAI's billing (`charged`, openai-billing.ts;
 * null from a control function before it).
 */
export interface UsageView {
  limit: PlanLimitView;
  page: UsagePage | null;
  signIn: AgentSignIn[];
  charged: CodexCharged | null;
  /**
   * Whose the page shows (Team, step 4): the plan `limit` and Claude Code's part of `page` are; Codex
   * whole or the person's share; with Everyone, the team's totals and a row per plan. Left out by a
   * server from before: the one shared plan.
   */
  shown?: UsageShown;
  /**
   * Each person's use by the one rule of whose a run is (usage-people.ts): on Everyone a row per
   * person, on a person's page theirs alone. Left out by a server from before.
   */
  people?: UsagePeople;
}

/** The answer read back on the page, checked. Null when it is not one. */
export function readUsageView(value: unknown): UsageView | null {
  if (!isRecord(value)) return null;
  const limit = readPlanLimitView(value.limit);
  if (limit === null) return null;
  const page = value.page === null ? null : readUsagePage(value.page);
  if (value.page !== null && page === null) return null;
  const shown = readUsageShown(value.shown);
  const people = readUsagePeople(value.people);
  return { limit, page, signIn: readSignIns(value.signIn), charged: readCodexCharged(value.charged), ...(shown ? { shown } : {}), ...(people ? { people } : {}) };
}
