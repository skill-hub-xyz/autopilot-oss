import {
  INSIGHTS_TICKETS_KEY,
  LEDGER_VERSION,
  rebuiltLedger,
  USAGE_ROLLUP_KEY,
  StreamUse,
  addToRollup,
  withRunRows,
  WEEKLY_NAME,
  readInsightsRows,
  readRunRecord,
  readUsageRollup,
  runRecordKey,
  sessionsUsed,
  withUnrecorded,
  type InsightsRows,
  type LimitReading,
  type SessionTotals,
  type SessionUsage,
  type StreamSession,
  type UsageRollup,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { FILL_BACKOFF_MS, FILL_MS, FILL_RESERVE_MS, FILL_TRIES, isLive } from "./insights-fill";
import { keepFilledReadings, readKeptLimit } from "./plan-limit";
import type { Deps } from "./ports";
import { moveStamp } from "./stamp";
import { changeRollup } from "./usage-rollup";
import { keepSeen } from "./usage-status";

/**
 * The Usage page's fill of the past (docs/how-it-works.md, "What runs used"): once, by the tick,
 * a few streams a minute, the runs Insights' rows name within the streams' 30 days are read from
 * their stream, `transcripts/<runId>.jsonl`, the newest first, so the newest reading and how Claude
 * signed in land in the first tick after the deploy, and the older days follow.
 *
 * From each stream: how Claude Code signed in (keepSeen, the newer report wins), its readings of
 * the plan (kept once, as the run's, `from` "fill"), and what it used, put on the day the run
 * ended (its record's end, else its stream's last `written_at`). A run the roll-up has already is
 * left as it is. A run whose record says what it used (`used`, kept since the worker handed it in)
 * is added from that at once. Any other run's share of a resumed session is its last totals less
 * those the same session had reached in the latest earlier run read, so such runs are added once
 * every stream has been read (the sessions' totals are kept in the fill's place meanwhile).
 *
 * Bounded as Insights' fill is: at most FILL_STREAMS streams and FILL_BYTES bytes a tick, nothing
 * started past FILL_MS of the tick or with under FILL_RESERVE_MS of the function's time left; a
 * stream is read line by line and never held, up to STREAM_MAX_BYTES (past that, what was read
 * counts, a session cut off counted by its messages' tokens). A refusal stops the fill for
 * FILL_BACKOFF_MS; a stream that fails FILL_TRIES times running is left out with a note.
 *
 * And, whenever the roll-up or the rows changed since it last looked: Codex's runs from before its
 * use was recorded, counted from the rows' reviews (`unrecorded`). Never fails the tick.
 */

export const USAGE_FILL_KEY = "config/usage/fill.json";
export const FILL_STREAMS = 3;
export const FILL_BYTES = 40_000_000;
export const STREAM_MAX_BYTES = 24_000_000;
/** The streams are kept 30 days (the bucket's rule): older runs have none. */
export const STREAM_DAYS = 30;
const DAY_MS = 86_400_000;
const LINE_MAX = 1_000_000;
const MAX_QUEUE = 2_000;

/** A run to read, as the rows have it. */
interface FillRun {
  runId: string;
  ticket: string | null;
  /** The ticket's title, as Insights' rows have it. */
  title?: string | null;
  repo: string | null;
  kind: "code" | "plan" | null;
  effort: string | null;
  /** When it ended, else started, as the rows have it: epoch ms. */
  at: number;
}

/** A run read: its sessions' totals for the runs after it, and whether its use is still to be added. */
interface ReadRun {
  runId: string;
  ticket: string | null;
  title?: string | null;
  repo: string | null;
  kind: "code" | "plan" | null;
  effort: string | null;
  at: number;
  sessions: Omit<StreamSession, "at">[];
  /** What its record says it used; null when it says nothing: its share is told at the settle. */
  used: SessionUsage[] | null;
  /** Its readings of the plan: the weekly window's ledger accounts them at the settle. */
  readings: LimitReading[];
}

export interface UsageFillState {
  v: 1;
  /** Newest first. Null: not built yet. */
  queue: FillRun[] | null;
  read: ReadRun[];
  fails: { id: string; n: number } | null;
  retryAt: number;
  doneAt: number | null;
  /** The versions Codex's count of runs before its use was recorded was made from. */
  tags: { rollup: string | null; rows: string | null };
}

const NEW_STATE = (): UsageFillState => ({ v: 1, queue: null, read: [], fails: null, retryAt: 0, doneAt: null, tags: { rollup: null, rows: null } });

/** The fill's place as kept; anything that does not read starts again (nothing it adds is added twice). */
export function readUsageFill(value: unknown): UsageFillState {
  if (typeof value !== "object" || value === null || (value as { v?: unknown }).v !== 1) return NEW_STATE();
  const kept = value as Partial<UsageFillState>;
  return {
    v: 1,
    queue: Array.isArray(kept.queue) ? kept.queue.slice(0, MAX_QUEUE) : null,
    read: Array.isArray(kept.read) ? kept.read.slice(-MAX_QUEUE) : [],
    fails: kept.fails && typeof kept.fails.id === "string" && typeof kept.fails.n === "number" ? kept.fails : null,
    retryAt: typeof kept.retryAt === "number" ? kept.retryAt : 0,
    doneAt: typeof kept.doneAt === "number" ? kept.doneAt : null,
    tags: { rollup: typeof kept.tags?.rollup === "string" ? kept.tags.rollup : null, rows: typeof kept.tags?.rows === "string" ? kept.tags.rows : null },
  };
}

/** The runs with a stream still kept, newest first: none the live path still has. */
export function fillQueue(rows: InsightsRows | null, nowMs: number): FillRun[] {
  const from = nowMs - STREAM_DAYS * DAY_MS;
  const runs: FillRun[] = [];
  for (const row of rows?.rows ?? []) {
    for (const run of row.runs) {
      const at = run.endedAt ?? run.startedAt;
      if (at === null || at < from || isLive(run, nowMs)) continue;
      runs.push({ runId: run.runId, ticket: row.key, title: row.title, repo: run.repo, kind: run.kind, effort: run.effort, at });
    }
  }
  return runs.sort((a, b) => b.at - a.at).slice(0, MAX_QUEUE);
}

/**
 * What each run read used, settled once every stream is read, the oldest first: its record's
 * use when it has one; else each session less what it had reached in the latest earlier run read.
 * A stream does not name its steps, so a session told from it has a step of its own (past_run).
 */
export function settleOwed(read: readonly ReadRun[]): { run: ReadRun; used: SessionUsage[] }[] {
  const byTime = [...read].sort((a, b) => a.at - b.at);
  const reached = new Map<string, SessionTotals>();
  const out: { run: ReadRun; used: SessionUsage[] }[] = [];
  for (const run of byTime) {
    const used = run.used ?? sessionsUsed({ sessions: run.sessions.map((one) => ({ ...one, at: null })) }, reached, { step: "past_run", effort: run.effort });
    out.push({ run, used });
    for (const one of run.sessions) if (one.totals !== null) reached.set(one.id, one.totals);
  }
  return out;
}

/**
 * Codex's runs from before its use was recorded: those the rows say had Codex review, which the
 * roll-up has no Codex use of, started before its first. Their calls are their reviews. Null: none.
 */
export function codexUnrecorded(rows: InsightsRows | null, rollup: UsageRollup | null, nowMs: number): { runs: number; calls: number; before: string } | null {
  const recorded = (rollup?.runUses ?? []).filter((one) => one.company === "openai");
  const ids = new Set(recorded.map((one) => one.runId));
  const firstDay = rollup?.days.find((day) => day.models.some((one) => one.company === "openai"))?.day ?? null;
  const firstAt = Math.min(...recorded.map((one) => one.at), firstDay === null ? Infinity : Date.parse(`${firstDay}T00:00:00Z`));
  let runs = 0;
  let calls = 0;
  for (const row of rows?.rows ?? []) {
    for (const run of row.runs) {
      if (run.reviews.length === 0 || ids.has(run.runId)) continue;
      // Still going: its reviews' use is handed in when it ends.
      if (run.endedAt === null && run.lostAt === null) continue;
      if ((run.startedAt ?? run.endedAt ?? 0) >= firstAt) continue;
      runs += 1;
      calls += run.reviews.length;
    }
  }
  if (runs === 0) return null;
  const before = Number.isFinite(firstAt) ? new Date(firstAt).toISOString().slice(0, 10) : new Date(nowMs).toISOString().slice(0, 10);
  return { runs, calls, before };
}

export async function usageFillTick(deps: Deps, options: { teamKnown?: boolean; timeLeft?: () => number } = {}): Promise<string> {
  if (options.teamKnown === false) return "";
  const objects = deps.ui.development.writes;
  const lines = deps.ui.development.lines;
  if (!objects || !lines) return "";
  const began = deps.now();
  const inTime = () => deps.now() - began < FILL_MS && (options.timeLeft === undefined || options.timeLeft() >= FILL_RESERVE_MS);
  if (!inTime()) return "";
  try {
    const there = await objects.getJsonTagged(USAGE_FILL_KEY);
    const state = readUsageFill(there?.value);
    const before = JSON.stringify(state);
    const said: string[] = [];
    let rowsThere: Awaited<ReturnType<typeof objects.getJsonTagged>> | undefined;
    const rows = async () => (rowsThere ??= await objects.getJsonTagged(INSIGHTS_TICKETS_KEY));

    if (state.doneAt === null && state.retryAt <= deps.now()) {
      const filled = await fillSlice(deps, state, rows, inTime).catch((error: unknown) => {
        const head = state.queue?.[0]?.runId ?? null;
        const n = head !== null && state.fails?.id === head ? state.fails.n + 1 : 1;
        if (head !== null && n >= FILL_TRIES) {
          state.queue!.shift();
          state.fails = null;
          deps.recent.note("usage fill", `left out run ${head} after ${FILL_TRIES} failures running: ${safeReason(error)}`);
        } else {
          state.fails = head === null ? null : { id: head, n };
          state.retryAt = deps.now() + FILL_BACKOFF_MS;
          deps.recent.note("usage fill", `refused or failed; tried again after ${FILL_BACKOFF_MS / 60_000} min: ${safeReason(error)}`);
        }
        return 0;
      });
      if (filled > 0) said.push(`${filled} stream${filled === 1 ? "" : "s"} read`);
    }
    // The weekly ledger, rebuilt once from the kept readings when it is of an older version.
    if (inTime()) {
      const rebuilt = await rebuildLedgerOnce(deps).catch((error: unknown) => {
        deps.recent.note("usage fill", `the weekly ledger was not rebuilt: ${safeReason(error)}`);
        return false;
      });
      if (rebuilt) said.push("weekly ledger rebuilt");
    }
    // Codex's runs from before its use was recorded, when what it is counted from changed.
    if (inTime()) {
      const counted = await countUnrecorded(deps, state, rows).catch((error: unknown) => {
        deps.recent.note("usage fill", `Codex's earlier runs were not counted: ${safeReason(error)}`);
        return false;
      });
      if (counted) said.push("Codex's earlier runs counted");
    }
    if (JSON.stringify(state) !== before) {
      const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
      // Another copy wrote its place meanwhile: what this one added is not added twice (the roll-up keeps its ids).
      await objects.putJsonIf(USAGE_FILL_KEY, state, condition);
    }
    return said.length > 0 ? `usage: ${said.join(", ")}` : "";
  } catch (error) {
    deps.recent.note("usage fill", `the fill did nothing this minute: ${safeReason(error)}`);
    return "";
  }
}

type TaggedRead = { value: unknown; etag: string } | null;

/** A few streams, the newest first; then, once all are read, the owed runs settled. The streams read. Throws on a refusal. */
async function fillSlice(deps: Deps, state: UsageFillState, rows: () => Promise<TaggedRead>, inTime: () => boolean): Promise<number> {
  const objects = deps.ui.development.writes!;
  if (state.queue === null) {
    const got = await rows();
    state.queue = fillQueue(got === null ? null : readInsightsRows(got.value), deps.now());
    deps.recent.note("usage fill", `${state.queue.length} runs to read, the newest first`);
  }
  let streams = 0;
  let bytes = 0;
  while (state.queue.length > 0 && streams < FILL_STREAMS && bytes < FILL_BYTES && inTime()) {
    const run = state.queue[0]!;
    const record = readRunRecord((await objects.getJsonTagged(runRecordKey(run.runId)))?.value, run.runId);
    // A run on a person's own Claude plan (Team, step 3) handed in to that plan's own sums, which
    // begin with it: it is no part of the past the shared plan fills, and is not added again.
    if (record?.plan?.whose === "person") {
      state.queue.shift();
      state.fails = null;
      continue;
    }
    const use = new StreamUse();
    const got = await deps.ui.development.lines!.readLines(`transcripts/${run.runId}.jsonl`, (line: string) => use.take(line), { maxBytes: STREAM_MAX_BYTES, lineMax: LINE_MAX });
    if (got?.cut) deps.recent.note("usage fill", `run ${run.runId}'s stream is over ${STREAM_MAX_BYTES / 1_000_000} MB: what was read counts`);
    const summary = use.summary();
    const at = record?.endedAt ?? summary.lastAt ?? run.at;
    if (summary.seen !== null) await keepSeen(deps, { anthropic: summary.seen });
    const used = record?.used ?? [];
    if (used.some((one) => one.company === "openai")) await keepSeen(deps, { openai: { kind: "api_key", at } });
    // At once, for the meters and the page: the newest reading lands in the first tick.
    if (summary.readings.length > 0) await keepFilledReadings(deps, run.runId, summary.readings, run.ticket);
    if (got !== null || used.length > 0) {
      state.read.push({
        runId: run.runId,
        ticket: run.ticket,
        title: run.title ?? null,
        repo: run.repo,
        kind: run.kind,
        effort: run.effort,
        at,
        sessions: summary.sessions.map(({ at: _at, ...one }) => one),
        used: used.length > 0 ? used : null,
        readings: weeklyOnly(summary.readings),
      });
    }
    state.queue.shift();
    state.fails = null;
    streams += 1;
    bytes += got?.bytes ?? 0;
  }
  if (state.queue.length > 0) return streams;
  // Every stream read: each run into the sums, the oldest first, so the weekly window's ledger
  // accounts their readings in the order they were taken, as the live path does.
  const settled = settleOwed(state.read);
  const notes: string[] = [];
  const changed = await changeRollup(deps, (doc) => {
    notes.length = 0;
    let next: UsageRollup | null = doc;
    let any = false;
    for (const { run, used } of settled) {
      const facts = { ticket: run.ticket, title: run.title ?? null, repo: run.repo, waits: [], readings: run.readings };
      // Counted before the sums kept runs by row: its rows and its readings, its use not again.
      const added =
        next !== null && next.ids.includes(run.runId)
          ? withRunRows(next, run.runId, run.at, used, facts, deps.now(), notes)
          : used.length > 0 || run.readings.length > 0
            ? addToRollup(next, run.runId, run.at, used, facts, notes, deps.now())
            : null;
      if (added !== null) [next, any] = [added, true];
    }
    return any ? next : null;
  });
  for (const line of notes) deps.recent.note("usage fill", line);
  if (changed) await moveStamp(deps).catch(() => undefined);
  state.doneAt = deps.now();
  state.read = [];
  deps.recent.note("usage fill", "the past is filled");
  return streams;
}

/** The readings the weekly window's ledger takes: those that say the weekly window. Kept small in the fill's place. */
function weeklyOnly(readings: readonly LimitReading[]): LimitReading[] {
  return readings
    .filter((one) => one.windows.some((w) => w.name === WEEKLY_NAME))
    .map((one) => ({ ...one, windows: one.windows.filter((w) => w.name === WEEKLY_NAME) }));
}

/**
 * The weekly ledger rebuilt once from the readings the plan-limit document keeps with their runs,
 * when the roll-up's ledger is of an older version (core's rebuiltLedger). True when rebuilt. A
 * roll-up of this version is only read. With no readings kept there is nothing to rebuild from:
 * the version is marked, and the ledger left as it is. Kept readings that do not read are not
 * none: it throws, and the rebuild waits.
 */
async function rebuildLedgerOnce(deps: Deps): Promise<boolean> {
  const objects = deps.ui.development.writes!;
  const there = await objects.getJsonTagged(USAGE_ROLLUP_KEY);
  const doc = there === null ? null : readUsageRollup(there.value);
  if (doc === null || (doc.ledgerVersion ?? 1) >= LEDGER_VERSION) return false;
  // Kept readings that do not read throw: the ledger is not marked rebuilt from none.
  const readings = (await readKeptLimit(objects, "shared"))?.readings ?? [];
  const notes: string[] = [];
  const changed = await changeRollup(deps, (now) => {
    notes.length = 0;
    if (now === null) return null;
    if (readings.length === 0) return (now.ledgerVersion ?? 1) >= LEDGER_VERSION ? null : { ...now, ledgerVersion: LEDGER_VERSION };
    return rebuiltLedger(now, readings, deps.now(), notes);
  });
  for (const line of notes) deps.recent.note("usage fill", line);
  if (changed) {
    deps.recent.note("usage fill", `the weekly ledger was rebuilt from ${readings.length} kept readings`);
    await moveStamp(deps).catch(() => undefined);
  }
  return changed;
}

/** Codex's runs from before its use was recorded, counted again when the roll-up or the rows changed. True when the count changed. */
async function countUnrecorded(deps: Deps, state: UsageFillState, rows: () => Promise<TaggedRead>): Promise<boolean> {
  const objects = deps.ui.development.writes!;
  const rollupThere = await objects.getJsonTagged(USAGE_ROLLUP_KEY);
  const rowsThere = await rows();
  const tags = { rollup: rollupThere?.etag ?? null, rows: rowsThere?.etag ?? null };
  if (tags.rollup === state.tags.rollup && tags.rows === state.tags.rows) return false;
  state.tags = tags;
  const doc = rollupThere === null ? null : readUsageRollup(rollupThere.value);
  if (doc === null) return false;
  const value = codexUnrecorded(rowsThere === null ? null : readInsightsRows(rowsThere.value), doc, deps.now());
  if (withUnrecorded(doc, "openai", value) === null) return false;
  const changed = await changeRollup(deps, (now) => (now === null ? null : withUnrecorded(now, "openai", value)));
  if (changed) await moveStamp(deps).catch(() => undefined);
  return changed;
}
