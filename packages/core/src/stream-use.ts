import { isClaudeEffort } from "./claude";
import { limitReadingOf, type LimitReading } from "./plan-limit";
import { NO_TOKENS, addTokens, isClaudeModelId, type SessionUsage, type UsageStep, type UsageTokens } from "./usage";
import { apiKeySourceKind } from "./usage-status";
import type { SignInKind } from "./usage-view";

/**
 * What a run's stream says it used, read line by line (the fill of the past, apps/api's
 * usage-fill.ts): `transcripts/<runId>.jsonl` is Claude Code's whole stream-json output for a
 * coding or planning run. Only four kinds of line are read, and only what they carry:
 * - `system` `init`: `apiKeySource`, how Claude Code signed in (usage-status.ts);
 * - `rate_limit_event`: a reading of the plan (plan-limit.ts), at its `written_at`;
 * - `result`: a session's running totals, `total_cost_usd` and `modelUsage`, at its `written_at`;
 * - `assistant`: each API message's tokens, by its id, for a session that ends without a result.
 * `written_at` is on every result and rate_limit_event line (seen in production, 2026-12-14);
 * a line without it has no time.
 *
 * A result's totals are the whole session's so far, a resumed one's included: what a run used of
 * a session is its last totals less those the same session had reached in the latest earlier run
 * (sessionsUsed), as the worker's own tally does. Nothing here holds a whole stream: each line is
 * taken and dropped, and the summary is bounded.
 */

/** A session's running totals, as its last result gave them. */
export interface SessionTotals {
  costUsd: number | null;
  /** By model: tokens and cost. */
  models: Record<string, UsageTokens & { costUsd: number }>;
}

export interface StreamSession {
  id: string;
  /** The model its messages named last; null when none did. */
  model: string | null;
  /** Its last result's totals. Null: it gave no result (stopped, killed, or cut off). */
  totals: SessionTotals | null;
  /** Its messages' tokens, each message once: for a session with no result. */
  streamed: UsageTokens;
  /** The `written_at` of its last result, epoch ms. Null when none said one. */
  at: number | null;
}

export interface StreamSummary {
  /** How Claude Code signed in, and when that was last seen. Null: the stream did not say. */
  seen: { kind: SignInKind; at: number } | null;
  /** Its readings of the plan, in order, with their `written_at`. */
  readings: LimitReading[];
  sessions: StreamSession[];
  /** The latest `written_at` of any line, epoch ms. Null: none. */
  lastAt: number | null;
}

/** Sessions one stream keeps: a run runs a handful. */
const MAX_SESSIONS = 100;
/** Readings one stream keeps: the latest. */
const MAX_READINGS = 600;
/** Messages one session keeps tokens for. */
const MAX_MESSAGES = 20_000;
/** A line longer than this is only searched, never parsed: what is read is in short lines. */
const PARSE_MAX = 256 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
const timeOf = (value: unknown): number | null => {
  const at = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(at) && at > 0 ? at : null;
};

function parse(line: string): Record<string, unknown> | null {
  if (line.length > PARSE_MAX) return null;
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** One key's last number in a line: assistant lines are searched, not parsed. */
function lastNumber(line: string, key: string): number {
  const found = [...line.matchAll(new RegExp(`"${key}":(\\d{1,15})`, "g"))];
  return found.length === 0 ? 0 : Number(found[found.length - 1]![1]);
}

function readModels(value: unknown): SessionTotals["models"] {
  const models: SessionTotals["models"] = {};
  if (!isRecord(value)) return models;
  for (const [model, used] of Object.entries(value).slice(0, 20)) {
    if (!isRecord(used)) continue;
    models[model] = {
      input: count(used.inputTokens),
      output: count(used.outputTokens),
      cacheRead: count(used.cacheReadInputTokens),
      cacheWrite: count(used.cacheCreationInputTokens),
      costUsd: count(used.costUSD),
    };
  }
  return models;
}

export class StreamUse {
  private readonly sessions = new Map<string, StreamSession & { messages: Map<string, UsageTokens> }>();
  private readings: LimitReading[] = [];
  private seen: StreamSummary["seen"] = null;
  private keyKind: SignInKind | null = null;
  private lastAt: number | null = null;

  private session(id: string): (StreamSession & { messages: Map<string, UsageTokens> }) | null {
    let one = this.sessions.get(id);
    if (!one) {
      if (this.sessions.size >= MAX_SESSIONS) return null;
      one = { id, model: null, totals: null, streamed: { ...NO_TOKENS }, at: null, messages: new Map() };
      this.sessions.set(id, one);
    }
    return one;
  }

  private saw(kind: SignInKind, at: number | null): void {
    const when = at ?? this.lastAt;
    if (when === null) {
      this.keyKind = kind;
      return;
    }
    if (this.seen === null || this.seen.at <= when) this.seen = { kind, at: when };
  }

  /** One line of the stream. Never throws. */
  take(line: string): void {
    try {
      if (line.includes('"type":"assistant"')) return this.assistant(line);
      const isResult = line.includes('"type":"result"');
      const isLimit = line.includes('"type":"rate_limit_event"');
      const isInit = line.includes('"subtype":"init"');
      if (!isResult && !isLimit && !isInit) return;
      const message = parse(line);
      if (message === null) return;
      const at = timeOf(message.written_at);
      if (at !== null && (this.lastAt === null || at > this.lastAt)) this.lastAt = at;
      if (message.type === "system" && message.subtype === "init") {
        const kind = apiKeySourceKind(message.apiKeySource);
        if (kind !== null) this.saw(kind, at);
        return;
      }
      if (message.type === "rate_limit_event") {
        // A plan reading comes only to a subscription.
        const reading = at === null ? null : limitReadingOf(message, at);
        if (reading === null) return;
        this.readings.push(reading);
        if (this.readings.length > MAX_READINGS) this.readings.shift();
        this.saw("subscription", at);
        return;
      }
      if (message.type === "result" && typeof message.session_id === "string") {
        const one = this.session(message.session_id);
        if (one === null) return;
        one.totals = { costUsd: typeof message.total_cost_usd === "number" ? count(message.total_cost_usd) : null, models: readModels(message.modelUsage) };
        if (at !== null) one.at = at;
      }
    } catch {
      // A line that cannot be read says nothing.
    }
  }

  private assistant(line: string): void {
    const session = /"session_id":"([\w-]{1,80})"/.exec(line)?.[1];
    if (session === undefined) return;
    const one = this.session(session);
    if (one === null) return;
    const model = /"model":"([\w.:\[\]-]{1,80})"/.exec(line)?.[1];
    if (model !== undefined) one.model = model;
    const id = /"id":"(msg_[\w-]{1,80})"/.exec(line)?.[1];
    const tokens = {
      input: lastNumber(line, "input_tokens"),
      output: lastNumber(line, "output_tokens"),
      cacheRead: lastNumber(line, "cache_read_input_tokens"),
      cacheWrite: lastNumber(line, "cache_creation_input_tokens"),
    };
    if (id !== undefined) {
      if (one.messages.size < MAX_MESSAGES || one.messages.has(id)) one.messages.set(id, tokens);
    } else one.streamed = addTokens(one.streamed, tokens);
  }

  summary(): StreamSummary {
    const seen = this.seen ?? (this.keyKind !== null && this.lastAt !== null ? { kind: this.keyKind, at: this.lastAt } : null);
    return {
      seen,
      readings: [...this.readings],
      sessions: [...this.sessions.values()].map(({ messages, ...one }) => ({
        ...one,
        streamed: [...messages.values()].reduce(addTokens, one.streamed),
      })),
      lastAt: this.lastAt,
    };
  }
}

const minus = (now: number, before: number) => Math.max(0, now - before);
/** A model's name as Claude Code gives it, without the context's mark: "claude-opus-5-6[1m]". */
const plainModel = (model: string) => model.replace(/\[[^\]]*\]$/, "");

/**
 * What a run used of each of its stream's sessions: the session's last totals less `before`, what
 * the same session had reached in the latest earlier run (none: it began in this run). A session
 * with no result counts its messages' tokens, its cost not known ("at least"). `step` and
 * `effort` are the run's own (a stream does not name its steps); the model is the session's, or
 * the most used of its totals.
 */
export function sessionsUsed(
  summary: Pick<StreamSummary, "sessions">,
  before: ReadonlyMap<string, SessionTotals>,
  run: { step: UsageStep; effort: string | null },
): SessionUsage[] {
  const used: SessionUsage[] = [];
  for (const one of summary.sessions) {
    const base = before.get(one.id);
    let tokens: UsageTokens;
    let costUsd: number | null = null;
    let model = one.model;
    if (one.totals !== null && Object.keys(one.totals.models).length > 0) {
      tokens = { ...NO_TOKENS };
      let most = -1;
      for (const [name, now] of Object.entries(one.totals.models)) {
        const was = base?.models[name];
        tokens = addTokens(tokens, {
          input: minus(now.input, was?.input ?? 0),
          output: minus(now.output, was?.output ?? 0),
          cacheRead: minus(now.cacheRead, was?.cacheRead ?? 0),
          cacheWrite: minus(now.cacheWrite, was?.cacheWrite ?? 0),
        });
        const size = now.input + now.output + now.cacheRead + now.cacheWrite;
        if (model === null && size > most) [model, most] = [name, size];
      }
      if (one.totals.costUsd !== null) costUsd = minus(one.totals.costUsd, base?.costUsd ?? 0);
    } else if (one.totals !== null) {
      tokens = one.streamed;
      if (one.totals.costUsd !== null) costUsd = minus(one.totals.costUsd, base?.costUsd ?? 0);
    } else tokens = one.streamed;
    // A session that says nothing it used is no session.
    if (one.totals === null && tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite === 0) continue;
    const plain = model === null ? null : plainModel(model);
    used.push({
      company: "anthropic",
      step: run.step,
      // One an admin added in Settings, Models is kept under its own id too.
      model: isClaudeModelId(plain) ? plain : null,
      effort: isClaudeEffort(run.effort) ? run.effort : null,
      costUsd,
      tokens,
      turns: null,
      ms: 0,
    });
  }
  return used;
}
