import {
  LIMIT_READINGS_PER_SESSION,
  LIMIT_WAITS_PER_RUN,
  NO_TOKENS,
  USAGE_MAX_SESSIONS,
  USAGE_STEP_NAMES,
  addTokens,
  isClaudeEffort,
  isModelId,
  costMissingIn,
  isRecord,
  sessionsIn,
  type LimitReading,
  type LimitWait,
  type SessionUsage,
  type SignInKind,
  type SignInSeen,
  type UsageCompany,
  type UsageStep,
  type UsageTokens,
} from "@autopilot/core";
import { NO_EVENTS, type Events } from "./emit";

/**
 * What a run's Claude Code sessions used, as each ends (core's usage.ts has the record).
 *
 * What Claude Code reports, checked with 2.1.346 on 2026-12-11 (a session, then `--resume` of
 * it twice, once after another session in the same folder): a resumed session's result gives
 * `total_cost_usd` and `modelUsage` for the whole session so far, while `usage`, `num_turns` and
 * `duration_ms` are for the new part only. Claude Code keeps the session's running total in the
 * session's own file, as `cost-state` lines, and takes it back from there on a resume: so it is
 * the same in a later run that picks a kept session up, in another container.
 *
 * So the tally keeps, for each session id, what Claude Code reported last, and records only the
 * difference. A session picked up from an earlier run starts from the last `cost-state` in the
 * kept file (seed). A session without an id keeps no file, and starts from nothing each time.
 */

/** Claude Code's own running total for a session: the cost and the tokens by model. */
export interface Reported {
  costUsd: number | null;
  models: Record<string, ModelReport>;
}

export interface ModelReport extends UsageTokens {
  costUsd: number;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/** Claude Code's `modelUsage`, by model. Undefined when it is not there. */
export function readModelUsage(value: unknown): Record<string, ModelReport> | undefined {
  if (!isRecord(value)) return undefined;
  const models: Record<string, ModelReport> = {};
  for (const [model, used] of Object.entries(value)) {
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

/** An API message's `usage`, as the result's own and each assistant message give it. */
export function readTokens(value: unknown): UsageTokens | undefined {
  if (!isRecord(value)) return undefined;
  return {
    input: count(value.input_tokens),
    output: count(value.output_tokens),
    cacheRead: count(value.cache_read_input_tokens),
    cacheWrite: count(value.cache_creation_input_tokens),
  };
}

/**
 * The session's running total as its file last kept it: the last `cost-state` line. Null when the
 * file has none (a Claude Code that keeps none, or a session that never finished a turn).
 */
export function lastCostState(file: Buffer | string): Reported | null {
  const text = typeof file === "string" ? file : file.toString("utf8");
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"cost-state"')) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(value) || value.type !== "cost-state") continue;
    const models = readModelUsage(value.modelUsage) ?? {};
    return { costUsd: typeof value.totalCostUSD === "number" ? count(value.totalCostUSD) : null, models };
  }
  return null;
}

/**
 * The tokens of a session's streamed messages, for one that ends without a result (stopped, or
 * killed): each API message once, by its id, as its last line gives it.
 */
export class StreamTokens {
  private readonly byMessage = new Map<string, UsageTokens>();
  private loose: UsageTokens = { ...NO_TOKENS };

  take(message: unknown): void {
    if (!isRecord(message) || message.type !== "assistant" || !isRecord(message.message)) return;
    const tokens = readTokens(message.message.usage);
    if (!tokens) return;
    const id = message.message.id;
    if (typeof id === "string") this.byMessage.set(id, tokens);
    else this.loose = addTokens(this.loose, tokens);
  }

  total(): UsageTokens {
    return [...this.byMessage.values()].reduce(addTokens, this.loose);
  }
}

/** What runClaude hands the tally as a session ends. */
export interface SessionEnd {
  step: UsageStep;
  model: string | undefined;
  effort: string | undefined;
  /** The session's id when Claude Code keeps it (and may resume it). */
  sessionId?: string;
  /** What the result said. Undefined fields: the result did not say, or there was none. */
  costUsd?: number;
  models?: Record<string, ModelReport>;
  /** The result's own `usage`: the new part only. */
  tokens?: UsageTokens;
  /** Summed from the stream: for a session that gave no result. */
  streamed: UsageTokens;
  turns?: number;
  ms: number;
  /** The plan's limit as the session read it: its first reading and the latest (core's plan-limit.ts). */
  limits?: readonly LimitReading[];
}

const minus = (now: number, before: number) => Math.max(0, now - before);

/** Where a reading goes as it comes, with how the agents signed in so far: the control function (POST /runs/limit). */
export type LiveReadings = (reading: LimitReading, seen: SignInSeen) => void;

export class UsageTally {
  private readonly sessions: SessionUsage[] = [];
  private readonly last = new Map<string, Reported>();
  private readonly waited: LimitWait[] = [];
  private readonly seen: SignInSeen = {};
  private live: LiveReadings | undefined;

  constructor(private readonly events: Events = NO_EVENTS, live?: LiveReadings) {
    this.live = live;
  }

  /** Where readings go as they come. Set once the run knows (runner.ts); a task's tally sends none. */
  sendReadings(live: LiveReadings): void {
    this.live = live;
  }

  /**
   * What was seen of an agent's sign-in, now: Claude Code's init (`apiKeySource`) and its plan
   * readings, Codex's key in a call that ran. The latest is kept.
   */
  saw(company: UsageCompany, kind: SignInKind, at: number = Date.now()): void {
    this.seen[company] = { kind, at };
  }

  /** How each agent signed in, as seen: handed in with the result. */
  signIn(): SignInSeen {
    return structuredClone(this.seen);
  }

  /**
   * A reading of the plan as it comes (claude.ts): a plan reading comes only to a subscription, so
   * Claude is seen on one; and it goes to the control function at once, so the page has it while
   * the run works. Never throws, never waits.
   */
  reading(reading: LimitReading): void {
    try {
      this.saw("anthropic", "subscription", reading.at);
      this.live?.(reading, this.signIn());
    } catch {
      // The result hands it in all the same.
    }
  }

  /** A kept session put back from an earlier run: what its file says it had used. */
  seed(sessionId: string, file: Buffer | string): void {
    const state = lastCostState(file);
    if (state) this.last.set(sessionId, state);
  }

  /** Records a session's end, and says it on the run's events. Never throws. */
  add(end: SessionEnd): SessionUsage | null {
    try {
      const before = end.sessionId === undefined ? undefined : this.last.get(end.sessionId);
      let costUsd: number | null = null;
      let tokens: UsageTokens;
      if (end.models !== undefined && Object.keys(end.models).length > 0) {
        // The whole session so far, by model: less what it had before.
        tokens = { ...NO_TOKENS };
        for (const [model, now] of Object.entries(end.models)) {
          const was = before?.models[model];
          tokens = addTokens(tokens, {
            input: minus(now.input, was?.input ?? 0),
            output: minus(now.output, was?.output ?? 0),
            cacheRead: minus(now.cacheRead, was?.cacheRead ?? 0),
            cacheWrite: minus(now.cacheWrite, was?.cacheWrite ?? 0),
          });
        }
      } else tokens = end.tokens ?? end.streamed;
      if (end.costUsd !== undefined) costUsd = minus(end.costUsd, before?.costUsd ?? 0);
      if (end.sessionId !== undefined && end.costUsd !== undefined) {
        this.last.set(end.sessionId, { costUsd: end.costUsd, models: end.models ?? before?.models ?? {} });
      }
      const used: SessionUsage = {
        company: "anthropic",
        step: end.step,
        // Kept under its own id, one added in Settings, Models too.
        model: isModelId(end.model) ? end.model : null,
        effort: isClaudeEffort(end.effort) ? end.effort : null,
        costUsd,
        tokens,
        turns: end.turns ?? null,
        ms: Math.max(0, Math.round(end.ms)),
        ...(end.limits !== undefined && end.limits.length > 0 ? { limits: [...end.limits] } : {}),
      };
      this.keep(used);
      this.events.emit({ kind: "run", title: `Claude Code finished ${USAGE_STEP_NAMES[end.step]}`, used });
      return used;
    } catch {
      return null;
    }
  }

  /**
   * Records a Codex call's use (codex.ts), and says it on the run's events as a session's end is
   * said. Never throws.
   */
  addCall(used: SessionUsage): SessionUsage | null {
    try {
      this.keep(used);
      this.events.emit({ kind: "run", title: `Codex finished ${USAGE_STEP_NAMES[used.step]}`, used });
      return used;
    } catch {
      return null;
    }
  }

  /**
   * Keeps an entry. Within USAGE_MAX_SESSIONS it is added; past it, entries are joined (by
   * company, model, effort and step; then, if that is not enough, by company and model; then by
   * company), so nothing a run used is dropped: the list stays within the cap, the totals whole.
   */
  private keep(used: SessionUsage): void {
    const keys: ((one: SessionUsage) => string)[] = [
      (one) => `${one.company} ${one.model ?? ""} ${one.effort ?? ""} ${one.step}`,
      (one) => `${one.company} ${one.model ?? ""}`,
      (one) => one.company,
    ];
    if (this.sessions.length < USAGE_MAX_SESSIONS) {
      this.sessions.push(used);
      return;
    }
    for (const key of keys) {
      const joined: SessionUsage[] = [];
      for (const one of this.sessions) {
        const same = joined.findIndex((kept) => key(kept) === key(one));
        if (same >= 0) joined[same] = joinUsage(joined[same]!, one);
        else joined.push(one);
      }
      this.sessions.splice(0, this.sessions.length, ...joined);
      const same = this.sessions.findIndex((kept) => key(kept) === key(used));
      if (same >= 0) {
        this.sessions[same] = joinUsage(this.sessions[same]!, used);
        return;
      }
      if (this.sessions.length < USAGE_MAX_SESSIONS) {
        this.sessions.push(used);
        return;
      }
    }
    // Both companies cannot fill the cap once joined by company: not reached.
    this.sessions[this.sessions.length - 1] = joinUsage(this.sessions[this.sessions.length - 1]!, used);
  }

  /** Every session so far, in order. */
  all(): SessionUsage[] {
    return [...this.sessions];
  }

  /**
   * A wait on the plan's limit begins, for `step`, refused by `window` when the plan named it.
   * Gives what ends it: called again, or never, it changes nothing more. A run that ends while it
   * waits hands in the wait with no end. At most LIMIT_WAITS_PER_RUN are kept.
   */
  waitBegins(step: UsageStep, window: string | null, now: () => number = Date.now): () => void {
    if (this.waited.length >= LIMIT_WAITS_PER_RUN) return () => undefined;
    const wait: LimitWait = { step, from: now(), to: null, window };
    this.waited.push(wait);
    return () => {
      if (wait.to === null) wait.to = Math.max(wait.from, now());
    };
  }

  /** Every wait so far, in order. */
  waits(): LimitWait[] {
    return this.waited.map((one) => ({ ...one }));
  }
}

/**
 * A task's result with what its sessions used and their waits on the plan's limit, for the
 * control function to add up: each left out when there was none.
 */
export function withUsage<T extends object>(result: T, tally: UsageTally): T | (T & { usage?: SessionUsage[]; waits?: LimitWait[]; signIn?: SignInSeen }) {
  const used = tally.all();
  const waits = tally.waits();
  const signIn = tally.signIn();
  return {
    ...result,
    ...(used.length > 0 ? { usage: used } : {}),
    ...(waits.length > 0 ? { waits } : {}),
    ...(Object.keys(signIn).length > 0 ? { signIn } : {}),
  };
}

/**
 * Two entries as one: tokens, cost, turns and working time added up; the cost unknown only when
 * both are; the step and model of the first (they were joined by what they share), its effort
 * unless the two differ; the readings: the first one's first and the latest.
 */
export function joinUsage(a: SessionUsage, b: SessionUsage): SessionUsage {
  const readings = [...(a.limits ?? []), ...(b.limits ?? [])];
  const limits = readings.length <= LIMIT_READINGS_PER_SESSION ? readings : [readings[0]!, ...readings.slice(-(LIMIT_READINGS_PER_SESSION - 1))];
  return {
    company: a.company,
    step: a.step,
    model: a.model,
    effort: a.effort === b.effort ? a.effort : null,
    costUsd: a.costUsd === null && b.costUsd === null ? null : (a.costUsd ?? 0) + (b.costUsd ?? 0),
    tokens: addTokens(a.tokens, b.tokens),
    turns: a.turns === null && b.turns === null ? null : (a.turns ?? 0) + (b.turns ?? 0),
    ms: a.ms + b.ms,
    ...(limits.length > 0 ? { limits } : {}),
    // How many entries it stands for, and how many had no cost: the control function counts them.
    joined: sessionsIn(a) + sessionsIn(b),
    ...(costMissingIn(a) + costMissingIn(b) > 0 ? { joinedMissing: costMissingIn(a) + costMissingIn(b) } : {}),
  };
}
