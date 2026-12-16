import { USAGE_COMPANY_ORDER, type UsageCompany } from "./usage";
import { FRESH_READING_MS, NO_FRESH_READ, type FreshRead, type RunBilling } from "./plan-limit";
import { isSignInKind, type AgentSignIn, type SignInKind } from "./usage-view";

/**
 * How each agent signs in, as seen in use, and the read-the-plan task's state: one small document
 * in the bucket's config/ folder (USAGE_STATUS_KEY), changed by conditional writes
 * (docs/how-it-works.md, "What runs used").
 *
 * Seen: a worker reports what it saw with each live reading and each result (Claude Code's init
 * `apiKeySource`, whether a plan reading came, Codex's key in use), and the fill of the past the
 * same from the run streams. The newest wins, per agent. Saved: the kind of the credential kept in
 * Settings (apps/api's usage-status.ts). The page says the seen kind when there is one, else the
 * saved one: never a constant.
 */

export const USAGE_STATUS_KEY = "config/usage/status.json";

/** A read-the-plan task that has not handed in within this is taken as failed. */
export const READ_LOST_MS = 10 * 60_000;

/** What a worker saw of each agent's sign-in, with when. */
export type SignInSeen = Partial<Record<UsageCompany, { kind: SignInKind; at: number }>>;

/** The read-the-plan task as kept: started, ended, and why it brought no reading. */
export interface PlanReadState {
  runId: string;
  startedAt: number;
  /** Null while it goes. */
  endedAt: number | null;
  /** One plain line when it ended without a reading. Null otherwise. */
  failed: string | null;
}

export interface UsageStatusDoc {
  v: 1;
  seen: SignInSeen;
  read: PlanReadState | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const RUN_ID = /^[\w-]{1,64}$/;
const LINE_MAX = 300;

/**
 * Claude Code's init `apiKeySource` as a sign-in kind (code.claude.com, Agent SDK reference,
 * "ApiKeySource"): a key from the environment, a helper or a Console login is an API key; "none"
 * is a sign-in without a key, which in Autopilot's worker is the plan token. Null for anything else.
 */
export function apiKeySourceKind(source: unknown): SignInKind | null {
  if (source === "none") return "subscription";
  if (source === "ANTHROPIC_API_KEY" || source === "apiKeyHelper" || source === "/login managed key") return "api_key";
  return null;
}

/** What a worker says it saw, checked: each agent's kind with its time. Empty when nothing is. */
export function readSignInSeen(value: unknown): SignInSeen {
  const seen: SignInSeen = {};
  if (!isRecord(value)) return seen;
  for (const company of USAGE_COMPANY_ORDER) {
    const one = value[company];
    if (isRecord(one) && isSignInKind(one.kind) && isTime(one.at)) seen[company] = { kind: one.kind, at: Math.round(one.at) };
  }
  return seen;
}

function readRead(value: unknown): PlanReadState | null {
  if (!isRecord(value) || typeof value.runId !== "string" || !RUN_ID.test(value.runId) || !isTime(value.startedAt)) return null;
  const endedAt = isTime(value.endedAt) ? Math.round(value.endedAt) : null;
  const failed = endedAt !== null && typeof value.failed === "string" && value.failed.trim() !== "" ? value.failed.trim().slice(0, LINE_MAX) : null;
  return { runId: value.runId, startedAt: Math.round(value.startedAt), endedAt, failed };
}

/** The document as kept, checked. Null when it is not one: it is then started again. */
export function readUsageStatus(value: unknown): UsageStatusDoc | null {
  if (!isRecord(value) || value.v !== 1) return null;
  return { v: 1, seen: readSignInSeen(value.seen), read: value.read === null || value.read === undefined ? null : readRead(value.read) };
}

const EMPTY: UsageStatusDoc = { v: 1, seen: {}, read: null };

/** The document with what was seen: per agent, the newer wins. Null when nothing changes. */
export function withSeen(doc: UsageStatusDoc | null, seen: SignInSeen): UsageStatusDoc | null {
  const was = doc ?? EMPTY;
  const next: SignInSeen = { ...was.seen };
  let changed = false;
  for (const company of USAGE_COMPANY_ORDER) {
    const one = seen[company];
    const kept = next[company];
    if (one === undefined || (kept !== undefined && kept.at >= one.at)) continue;
    next[company] = { ...one };
    changed = true;
  }
  return changed ? { ...was, seen: next } : null;
}

/** Why a fresh read is not started now: null when it may be. */
export type NoRead = "fresh" | "under_way" | "api_key";

/** Whether a read is under way: started, not ended, and not yet lost. */
const underWay = (read: PlanReadState | null, nowMs: number): boolean =>
  read !== null && read.endedAt === null && nowMs - read.startedAt < READ_LOST_MS;

/**
 * Whether a fresh read may start: not when Claude signs in with a key, one is under way, the newest
 * reading is younger than FRESH_READING_MS, or the last read failed within it.
 */
export function whyNoRead(doc: UsageStatusDoc | null, claude: SignInKind | null, latestAt: number | null, nowMs: number): NoRead | null {
  if (claude === "api_key") return "api_key";
  const read = doc?.read ?? null;
  if (underWay(read, nowMs)) return "under_way";
  if (latestAt !== null && nowMs - latestAt < FRESH_READING_MS) return "fresh";
  const endedAt = read === null ? null : (read.endedAt ?? read.startedAt + READ_LOST_MS);
  if (read !== null && endedAt !== null && nowMs - endedAt < FRESH_READING_MS && (latestAt === null || latestAt < read.startedAt)) return "fresh";
  return null;
}

/** The document with a read started. Null when one may not start (whyNoRead). */
export function readStarted(doc: UsageStatusDoc | null, runId: string, nowMs: number, claude: SignInKind | null, latestAt: number | null): UsageStatusDoc | null {
  if (!RUN_ID.test(runId) || whyNoRead(doc, claude, latestAt, nowMs) !== null) return null;
  return { ...(doc ?? EMPTY), read: { runId, startedAt: nowMs, endedAt: null, failed: null } };
}

/** The document with the read `runId` ended: `failed` when it brought no reading. Null when it is not the read kept, or ended already. */
export function readEnded(doc: UsageStatusDoc | null, runId: string, nowMs: number, failed: string | null): UsageStatusDoc | null {
  const read = doc?.read ?? null;
  if (doc === null || read === null || read.runId !== runId || read.endedAt !== null) return null;
  const line = failed === null ? null : failed.trim().slice(0, LINE_MAX) || "The plan could not be read.";
  return { ...doc, read: { ...read, endedAt: Math.max(read.startedAt, nowMs), failed: line } };
}

/** Said when a read never handed in. */
export const READ_LOST_LINE = "The fresh read of the plan did not finish.";

/**
 * The read as the page shows it: under way; failed, when it ended (or was lost) after the newest
 * reading without one; else idle.
 */
export function freshReadOf(doc: UsageStatusDoc | null, latestAt: number | null, nowMs: number): FreshRead {
  const read = doc?.read ?? null;
  if (read === null) return { ...NO_FRESH_READ };
  if (underWay(read, nowMs)) return { state: "reading", at: read.startedAt, failed: null };
  const lost = read.endedAt === null;
  const endedAt = read.endedAt ?? read.startedAt + READ_LOST_MS;
  const failed = lost ? READ_LOST_LINE : read.failed;
  if (failed !== null && (latestAt === null || latestAt < read.startedAt)) return { state: "failed", at: endedAt, failed };
  return { ...NO_FRESH_READ };
}

/** A saved credential's kind, with when it was saved. */
export type SignInSaved = Partial<Record<UsageCompany, { kind: SignInKind; at: number }>>;

/** Each agent's sign-in for the page: the seen kind when there is one, else the saved one, else not known. */
export function signInsOf(seen: SignInSeen, saved: SignInSaved): AgentSignIn[] {
  return USAGE_COMPANY_ORDER.map((company) => {
    const one = seen[company];
    if (one) return { company, kind: one.kind, how: "seen" as const, at: one.at };
    const kept = saved[company];
    if (kept) return { company, kind: kept.kind, how: "saved" as const, at: kept.at };
    return { company, kind: null, how: null, at: null };
  });
}

/** A run record's billing from Claude's kind: a key is paid by the token; a plan, or not known, a subscription. */
export const billingOf = (kind: SignInKind | null): RunBilling => (kind === "api_key" ? "tokens" : "subscription");

/** Claude's kind from a credential's shape: a plan token (`sk-ant-oat…`) or an API key (`sk-ant-api…`). Null otherwise. */
export function claudeTokenKind(value: string): SignInKind | null {
  if (value.startsWith("sk-ant-oat")) return "subscription";
  if (value.startsWith("sk-ant-api")) return "api_key";
  return null;
}
