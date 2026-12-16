import type { RepoKey, ShipsNext, SourceState } from "@autopilot/core";
import type { ShippedPull, Workflow, WorkflowJob, WorkflowRun } from "@autopilot/connectors/github-actions";
import type { RepoRuns } from "./actions";
import type { AgentLog } from "./agent-log";
import type { AgentScan, FixRead } from "./agents";
import type { FailureRead } from "./failed-run";
import type { StepLines } from "./log-lines";
import type { ProductionRead } from "./production";

/** After a read failed, its source is not asked again for this long. */
export const RETRY_MS = 30_000;

/** What each store of finished logs keeps at most, in bytes of their lines. */
export const LOGS_KEPT_BYTES = 12_000_000;

/**
 * One source's last answer. It is reused while it is fresh, asked again when it is not, and
 * kept when a new read fails: the screen then shows the last answer and says how old it is.
 */
export class Slot<T> {
  value: T | null = null;
  /** When `value` was read, in ms. Null: never. */
  at: number | null = null;
  /** When the last read failed, in ms. A read that works clears it. */
  failedAt: number | null = null;

  /** `since`: an answer read before that time, in ms, is not fresh, whatever its age (stamp.ts). */
  async read(
    now: number,
    ttlMs: number,
    load: () => Promise<T>,
    failed: (error: unknown) => void,
    retryMs = RETRY_MS,
    since = 0,
  ): Promise<T | null> {
    const fresh = this.at !== null && this.at >= since && now - this.at < ttlMs;
    const resting = this.failedAt !== null && now - this.failedAt < retryMs;
    if (fresh || resting) return this.value;
    try {
      this.value = await load();
      this.at = now;
      this.failedAt = null;
    } catch (error) {
      this.failedAt = now;
      failed(error);
    }
    return this.value;
  }

  /** Asks again next time, keeping what is there until then. */
  forget(): void {
    this.at = null;
    this.failedAt = null;
  }

  state(off = false): SourceState {
    return {
      at: this.at === null ? null : new Date(this.at).toISOString(),
      failed: this.failedAt !== null,
      off,
    };
  }
}

/** The slot for a key, made when it is first asked for. */
export function slotOf<K, T>(slots: Map<K, Slot<T>>, key: K): Slot<T> {
  let slot = slots.get(key);
  if (!slot) slots.set(key, (slot = new Slot<T>()));
  return slot;
}

/** Things that never change once read, kept up to a size. */
export class Forever<V> {
  private readonly kept = new Map<string, V>();
  constructor(private readonly max = 2_000) {}

  get(key: string): V | undefined {
    return this.kept.get(key);
  }

  has(key: string): boolean {
    return this.kept.has(key);
  }

  set(key: string, value: V): void {
    if (this.kept.size >= this.max) this.kept.clear();
    this.kept.set(key, value);
  }
}

/**
 * Things that never change once read, kept up to a total size: a finished job's log is large,
 * and Lambda's memory is not. The oldest go first.
 */
export class Sized<V> {
  private readonly kept = new Map<string, { value: V; size: number }>();
  private total = 0;
  constructor(private readonly maxSize: number) {}

  get(key: string): V | undefined {
    return this.kept.get(key)?.value;
  }

  /** `size` is what the value weighs, in the same unit as the store's limit. */
  set(key: string, value: V, size: number): void {
    const before = this.kept.get(key);
    if (before) {
      this.total -= before.size;
      this.kept.delete(key);
    }
    if (size > this.maxSize) return;
    for (const [oldest, entry] of this.kept) {
      if (this.total + size <= this.maxSize) break;
      this.kept.delete(oldest);
      this.total -= entry.size;
    }
    this.kept.set(key, { value, size });
    this.total += size;
  }
}

/** Several sources as one: the oldest answer, failed when any of them failed. */
export function together(states: readonly SourceState[]): SourceState {
  const read = states.filter((state) => state.at !== null && !state.off);
  const oldest = read.map((state) => state.at!).sort()[0] ?? null;
  return {
    at: oldest,
    failed: states.some((state) => state.failed || (state.at === null && !state.off)),
    off: states.length > 0 && states.every((state) => state.off),
  };
}

/**
 * What Runners, Releases and Environments keep between calls while Lambda keeps this copy
 * warm. It only saves calls to GitHub and AWS: nothing is wrong when it is empty.
 */
export interface OpsMemory {
  /** Each repository's Actions runs of the last 30 days. */
  runs: Map<RepoKey, Slot<RepoRuns>>;
  /** How long a finished run took, in seconds, by "<repo>/<run id>/<attempt>". */
  durations: Forever<number | null>;
  /** A finished attempt's jobs and the end of its failed job's log, by "<repo>/<run id>/<attempt>". */
  failures: Forever<FailureRead>;
  /** The jobs of a finished attempt, by "<repo>/<run id>/<attempt>". */
  jobs: Forever<WorkflowJob[]>;
  /** A finished job's steps with their lines, as a run's log gives them, by "<repo>/<job id>". */
  jobLogs: Sized<StepLines[]>;
  /** A finished agent worker's log, by its task id. */
  agentLogs: Sized<AgentLog>;
  /** What the fix loop did about a failure, by "<stream> <commit>". Short-lived: it may still go on. */
  fixes: Map<string, { at: number; value: FixRead }>;
  /** Autopilot's own runs, from the worker's log group. */
  agents: Slot<AgentScan>;
  /** The runs a person marked as flaky. */
  flaky: Slot<Set<string>>;
  /** The tickets Runners made for checks on pull requests, by repository. */
  checkTickets: Map<RepoKey, { key: string; url: string }>;
  production: Slot<ProductionRead>;
  workflows: Map<RepoKey, Slot<Workflow[]>>;
  /** One workflow's newest runs, by "<repo>/<workflow id>". */
  deliveries: Map<string, Slot<WorkflowRun[]>>;
  pulls: Map<RepoKey, Slot<{ pulls: ShippedPull[]; more: boolean }>>;
  /** Who merged a pull request, by "<repo>#<number>". That never changes. */
  mergedBy: Forever<string | null>;
  /** The newest commit of each repository's main branch. */
  heads: Map<RepoKey, Slot<string | null>>;
  /** The features ready to merge, from Home's gates. */
  next: Slot<ShipsNext[]>;
}

export function emptyOpsMemory(): OpsMemory {
  return {
    runs: new Map(),
    durations: new Forever(),
    failures: new Forever(200),
    jobs: new Forever(),
    jobLogs: new Sized(LOGS_KEPT_BYTES),
    agentLogs: new Sized(LOGS_KEPT_BYTES),
    fixes: new Map(),
    agents: new Slot(),
    flaky: new Slot(),
    checkTickets: new Map(),
    production: new Slot(),
    workflows: new Map(),
    deliveries: new Map(),
    pulls: new Map(),
    mergedBy: new Forever(),
    heads: new Map(),
    next: new Slot(),
  };
}
