import { isRecord, type RepoKey, type SourceState } from "@autopilot/core";
import type { Workflow, WorkflowJob, WorkflowRun } from "@autopilot/connectors/github-actions";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { keptRepoToken } from "../../repo-tokens";
import { slotOf } from "./memory";
import type { ActionsPort } from "./port";
import { DAY_MS, HOUR_MS, MINUTE_MS, targetOf } from "./words";

/**
 * GitHub Actions as Runners and Releases read it: each repository's runs of the last 30
 * days, the workflows, one workflow's newest runs, how long runs took, and the runs a person
 * marked as flaky. Every read keeps its last answer when GitHub does not answer.
 */

export const RUNS_DAYS = 30;
export const RUNS_TTL_MS = 20_000;
/** The whole 30 days are read again this often. In between, only the newest page. */
export const FULL_READ_MS = 10 * MINUTE_MS;
const WORKFLOWS_TTL_MS = 10 * MINUTE_MS;
const DELIVERIES_TTL_MS = 60_000;
/** A workflow's runs read for Releases and Environments: its newest, of any age. */
export const DELIVERIES_READ = 30;

/** At most this many calls to GitHub at once, for one screen's read. */
export const AT_ONCE = 4;

export interface RepoRuns {
  /** Newest first. */
  runs: WorkflowRun[];
  /** GitHub has more runs in the 30 days than were read. */
  more: boolean;
  /** When the whole 30 days were last read, in ms. */
  fullAt: number;
}

export const newestFirst = (a: { createdAt: string }, b: { createdAt: string }) =>
  Date.parse(b.createdAt) - Date.parse(a.createdAt);

/** Runs `work` on each item, at most `limit` at once, and gives the answers in order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const answers: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      answers[index] = await work(items[index]!);
    }
  });
  await Promise.all(workers);
  return answers;
}

/** One repository's Actions, read with a kept "actions" token. */
export async function actionsOf(deps: Deps, repo: RepoKey): Promise<ActionsPort> {
  const target = targetOf(repo);
  const token = await keptRepoToken(deps, target.owner, target.name, "actions");
  return deps.ui.ops.actions(token, target.owner, target.name);
}

/**
 * A repository's runs of the last 30 days. Every ten minutes all of them are read; in
 * between, the newest page is read and laid over what is kept, so a run that ends shows it.
 * When more runs began since than a page holds, the page does not reach what is kept, and
 * all are read again: laid over, it would leave a gap, and the counts would miss the runs in it.
 */
export async function readRuns(
  deps: Deps,
  repo: RepoKey,
  what: string,
): Promise<{ value: RepoRuns | null; state: SourceState }> {
  const slot = slotOf(deps.ui.ops.memory.runs, repo);
  const now = deps.now();
  await slot.read(
    now,
    RUNS_TTL_MS,
    async () => {
      const actions = await actionsOf(deps, repo);
      const since = now - RUNS_DAYS * DAY_MS;
      const kept = slot.value;
      if (!kept || now - kept.fullAt >= FULL_READ_MS) {
        const read = await actions.runs(since);
        return { runs: [...read.runs].sort(newestFirst), more: read.more, fullAt: now };
      }
      const newest = await actions.runs(since, 1);
      const byId = new Map(kept.runs.map((run) => [run.id, run]));
      if (newest.more && !newest.runs.some((run) => byId.has(run.id))) {
        const read = await actions.runs(since);
        return { runs: [...read.runs].sort(newestFirst), more: read.more, fullAt: now };
      }
      for (const run of newest.runs) byId.set(run.id, run);
      const runs = [...byId.values()].filter((run) => Date.parse(run.createdAt) >= since).sort(newestFirst);
      return { runs, more: kept.more, fullAt: kept.fullAt };
    },
    (error) => deps.recent.note(what, `${targetOf(repo).name}: Actions runs could not be read: ${safeReason(error)}`),
  );
  return { value: slot.value, state: slot.state() };
}

/** A repository's workflows, kept for ten minutes. */
export async function readWorkflows(
  deps: Deps,
  repo: RepoKey,
  what: string,
): Promise<{ value: Workflow[] | null; state: SourceState }> {
  const slot = slotOf(deps.ui.ops.memory.workflows, repo);
  await slot.read(
    deps.now(),
    WORKFLOWS_TTL_MS,
    async () => (await actionsOf(deps, repo)).workflows(),
    (error) => deps.recent.note(what, `${targetOf(repo).name}: workflows could not be read: ${safeReason(error)}`),
  );
  return { value: slot.value, state: slot.state() };
}

/** One workflow's newest runs, of any age, newest first. */
export async function readDeliveries(
  deps: Deps,
  repo: RepoKey,
  workflowId: number,
  what: string,
): Promise<{ value: WorkflowRun[] | null; state: SourceState }> {
  const slot = slotOf(deps.ui.ops.memory.deliveries, `${repo}/${workflowId}`);
  await slot.read(
    deps.now(),
    DELIVERIES_TTL_MS,
    async () => [...(await (await actionsOf(deps, repo)).workflowRuns(workflowId, DELIVERIES_READ))].sort(newestFirst),
    (error) => deps.recent.note(what, `${targetOf(repo).name}: workflow runs could not be read: ${safeReason(error)}`),
  );
  return { value: slot.value, state: slot.state() };
}

/**
 * The jobs of a run's latest attempt. A finished attempt's jobs never change, so they are
 * kept. Null when they could not be read.
 */
export async function jobsOf(deps: Deps, repo: RepoKey, run: WorkflowRun, what: string): Promise<WorkflowJob[] | null> {
  const key = `${repo}/${run.id}/${run.runAttempt}`;
  const memory = deps.ui.ops.memory.jobs;
  const kept = memory.get(key);
  if (kept) return kept;
  try {
    const { jobs } = await (await actionsOf(deps, repo)).jobs(run.id, run.runAttempt);
    if (run.status === "completed") memory.set(key, jobs);
    return jobs;
  } catch (error) {
    deps.recent.note(what, `${targetOf(repo).name}: the jobs of run ${run.id} could not be read: ${safeReason(error)}`);
    return null;
  }
}

/**
 * A finished run whose own times say it took longer than this was touched again by GitHub
 * later, as happens to old runs, so its times do not say how long it took.
 */
const LONGEST_BY_TIMES_MS = 6 * HOUR_MS;
/** How many runs at most are asked about for one screen's read; the rest wait for the next. */
const TIMINGS_PER_READ = 8;

/**
 * How long each run took, in seconds, by run id. A run that has not ended has none. A
 * finished run's own start and end usually say; when they cannot, GitHub's timing is asked,
 * a few runs at a time, and kept for good.
 */
export async function durationsOf(
  deps: Deps,
  repo: RepoKey,
  runs: readonly WorkflowRun[],
): Promise<Map<number, number | null>> {
  const memory = deps.ui.ops.memory.durations;
  const seconds = new Map<number, number | null>();
  const ask: WorkflowRun[] = [];
  for (const run of runs) {
    if (run.status !== "completed") {
      seconds.set(run.id, null);
      continue;
    }
    const key = `${repo}/${run.id}/${run.runAttempt}`;
    if (memory.has(key)) {
      seconds.set(run.id, memory.get(key) ?? null);
      continue;
    }
    const span = Date.parse(run.updatedAt) - Date.parse(run.startedAt);
    if (Number.isFinite(span) && span >= 0 && span <= LONGEST_BY_TIMES_MS) {
      seconds.set(run.id, Math.round(span / 1000));
      continue;
    }
    seconds.set(run.id, null);
    ask.push(run);
  }
  if (ask.length === 0) return seconds;
  let actions: ActionsPort;
  try {
    actions = await actionsOf(deps, repo);
  } catch {
    return seconds;
  }
  await mapLimit(ask.slice(0, TIMINGS_PER_READ), AT_ONCE, async (run) => {
    try {
      const took = await actions.durationSeconds(run.id);
      memory.set(`${repo}/${run.id}/${run.runAttempt}`, took);
      seconds.set(run.id, took);
    } catch {
      // Not known this time. It is asked again on the next read.
    }
  });
  return seconds;
}

// --- Flaky marks ----------------------------------------------------------------------

/** A run a person marked as flaky. */
export interface FlakyMark {
  /** The run's id on the screen, such as gh-web-123456789. */
  id: string;
  /** Who marked it, by GitHub login. */
  by: string;
  /** ISO 8601 */
  at: string;
}

/** The newest marks are kept, up to this many. */
export const FLAKY_KEPT = 500;
const FLAKY_TTL_MS = 30_000;

/** The marks in the saved setting. Anything in it that is not a mark is dropped. */
export function readFlakyMarks(value: unknown): FlakyMark[] {
  if (!isRecord(value) || !Array.isArray(value.runs)) return [];
  return value.runs.flatMap((mark: unknown) =>
    isRecord(mark) && typeof mark.id === "string" && typeof mark.by === "string" && typeof mark.at === "string"
      ? [{ id: mark.id, by: mark.by, at: mark.at }]
      : [],
  );
}

/**
 * The runs marked as flaky, kept for half a minute. Without a bucket there are none. When
 * the setting cannot be read, the last marks read stay.
 */
export async function flakyIds(deps: Deps, what: string): Promise<Set<string>> {
  const store = deps.ui.store;
  if (!store) return new Set();
  const slot = deps.ui.ops.memory.flaky;
  await slot.read(
    deps.now(),
    FLAKY_TTL_MS,
    async () => new Set(readFlakyMarks(await store.get("flaky")).map((mark) => mark.id)),
    (error) => deps.recent.note(what, `The flaky marks could not be read: ${safeReason(error)}`),
  );
  return slot.value ?? new Set();
}

/** The saved marks are there but not in the form Autopilot writes them in. They are left as they are. */
export class FlakyUnreadable extends Error {}

/** Others changed the marks every time this tried to write them. */
export class FlakyBusy extends Error {}

/** The setting the marks are kept in: the one `deps.ui.store` reads as "flaky". */
export const FLAKY_KEY = "config/flaky.json";
/** How often a mark is tried when other marks land in between. */
export const FLAKY_TRIES = 4;

/**
 * The marks of the saved setting, strictly: null when it is there and anything in it is not
 * as Autopilot writes it. Nothing is written over such a setting.
 */
export function savedFlakyMarks(value: unknown): FlakyMark[] | null {
  if (value === null) return [];
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.runs)) return null;
  const marks = readFlakyMarks(value);
  return marks.length === value.runs.length ? marks : null;
}

/**
 * Marks a run as flaky, or takes the mark off. The setting is written only over the version
 * read, so a mark made at the same moment is not lost: when another write lands first, the
 * marks are read again and this one is laid over them, a few times at most. Throws
 * FlakyUnreadable when the saved marks cannot be read, FlakyBusy when every try lost, and
 * anything else when the bucket cannot be read or written.
 */
export async function writeFlaky(deps: Deps, id: string, flaky: boolean, by: string): Promise<void> {
  const objects = deps.ui.ops.writes;
  if (!objects) throw new Error("no bucket");
  for (let tries = 0; tries < FLAKY_TRIES; tries++) {
    let read: { value: unknown; etag: string } | null;
    try {
      read = await objects.getJsonTagged(FLAKY_KEY);
    } catch (error) {
      if (error instanceof SyntaxError) throw new FlakyUnreadable(`${FLAKY_KEY} is not JSON`);
      throw error;
    }
    const saved = savedFlakyMarks(read?.value ?? null);
    if (saved === null) throw new FlakyUnreadable(`${FLAKY_KEY} is not in the form Autopilot writes`);
    const marks = saved.filter((mark) => mark.id !== id);
    if (flaky) marks.push({ id, by, at: new Date(deps.now()).toISOString() });
    const kept = marks.slice(-FLAKY_KEPT);
    const condition = read === null ? { ifNoneMatch: "*" as const } : { ifMatch: read.etag };
    if ((await objects.putJsonIf(FLAKY_KEY, { v: 1, runs: kept }, condition)) === null) continue;
    const slot = deps.ui.ops.memory.flaky;
    slot.value = new Set(kept.map((mark) => mark.id));
    slot.at = deps.now();
    slot.failedAt = null;
    return;
  }
  throw new FlakyBusy(`${FLAKY_KEY} changed under each of ${FLAKY_TRIES} tries`);
}
