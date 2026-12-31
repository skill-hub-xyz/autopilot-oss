import {
  PHASES,
  mapTitleToRepo,
  type Gate,
  type HomeScreen,
  type QueueOrdering,
  type QueuePage,
  type QueueStands,
  type QueueTicket,
  type QueueWait,
  type RepoKey,
  type RunSummary,
  type TicketRow,
  type WaitCandidate,
  type WaitCandidates,
} from "@autopilot/core";
import { circlesOf, listed, readHeld, type HeldEntry } from "../../held";
import { loadHome } from "../../home";
import type { Deps } from "../../ports";
import { fromOfKept, readWaitsOrNone, readWaitsRecordOrUnknown, type TicketWaits } from "../../waits";
import { orderSettled, type Batch } from "../../batch-record";
import { BATCH_KEPT_MS, liveTickets } from "../../batches";
import { activeRuns } from "../runs/provide";

/**
 * The Queue (Development): the tickets in flight, drawn as GitHub draws a workflow run's jobs, and
 * the tickets a wait may name (the picker).
 *
 * It holds every ticket that waits to start (held.ts); every ticket one of them waits for,
 * whatever its state, so a finished one shows as done with its line; every ticket with a run going
 * or a person to answer; and every ticket whose pull requests wait to be merged. With them, what
 * a ticket shown started after, as Autopilot kept it (waits.ts): the line from a merged ticket to
 * the one that started after it. Not the whole history: a ticket that merged, and that nothing
 * shown waits for, is gone.
 *
 * Tickets sent together with "Let Autopilot decide" (batches.ts) are shown with their batch: while
 * their order is worked out, when it could not be (nothing starts them then), and for a day once
 * it is known, while any of them still waits.
 *
 * It reads nothing twice: Home's board as Home keeps it (loadHome, a few seconds old at most and
 * never from before a change), the held tickets' record, the waits' record, and the runs going
 * (the step each is in), as Home's own screen reads them. No sweep of Linear or GitHub of its own,
 * so it may be asked as often as Home is. Its columns are the web app's: it sends each ticket with
 * what it starts after.
 */

const STEP_WORDS: Readonly<Record<string, string>> = {
  Intake: "Reading the ticket",
  Clarify: "Asking questions",
  "Plan review": "Plan review",
  Implement: "Implementing",
  "CI checks": "CI checks",
  "Code review": "Code review",
  Merge: "Merging",
};

const repoOf = (title: string): RepoKey | null => mapTitleToRepo(title)?.target.key ?? null;

/** "site #48": a pull request, in a box's few words. */
const pullWords = (pull: { repo: string; number: number }) => `${pull.repo.split("/").pop() ?? pull.repo} #${pull.number}`;

function turnWords(turn: "paused" | "busy" | "token"): string {
  if (turn === "paused") return "Starts once Autopilot is resumed";
  if (turn === "token") return "Needs its person's Claude token";
  return "Starts when an agent slot is free";
}

/** Where a ticket that is on Home's board stands, and its few words. */
function standsOf(row: TicketRow, gates: readonly Gate[], live: readonly RunSummary[]): { stands: QueueStands; detail: string } {
  const gate = gates.find((each) => each.ticketKey === row.key);
  switch (row.status) {
    case "merged":
      return { stands: "merged", detail: row.pull ? pullWords(row.pull) : "Merged" };
    case "done":
      return { stands: "done", detail: "Done in Linear" };
    case "cancelled":
      return { stands: "done", detail: "Cancelled" };
    case "queued":
      return { stands: "working", detail: "Starting" };
    case "agent_working": {
      const run = live.find((each) => each.ticketKey === row.key);
      const phase = run && typeof run.phase === "number" ? PHASES[run.phase] : undefined;
      return { stands: "working", detail: phase ? (STEP_WORDS[phase] ?? phase) : "Working" };
    }
    case "needs_you":
      if (gate?.kind === "ready_to_merge" || (gate === undefined && row.pull?.state === "open")) {
        return { stands: "ready", detail: row.pull ? pullWords(row.pull) : (gate?.detail ?? "") };
      }
      return { stands: "needs_you", detail: gate?.detail || "Waits for you" };
    default:
      return { stands: "needs_you", detail: "Stopped: see why" };
  }
}

/** In flight: a run going, a person to answer, or a pull request to merge. */
const inFlight = (row: TicketRow) => row.status === "queued" || row.status === "agent_working" || row.status === "needs_you";

/** The Queue's tickets, from Home's board, the held tickets' record and the waits' record. */
export function queueTickets(
  home: HomeScreen,
  entries: readonly HeldEntry[],
  kept: readonly TicketWaits[],
  live: readonly RunSummary[],
  batches: readonly Batch[] | null = [],
): QueueTicket[] {
  const rows = new Map(home.tickets.map((row) => [row.key, row]));
  const backlog = new Map((home.backlog ?? []).map((row) => [row.key, row]));
  const held = new Map(entries.filter((entry) => entry.released === undefined).map((entry) => [entry.key, entry]));
  const keptBy = new Map(kept.map((entry) => [entry.key, entry]));
  const circles = circlesOf(entries);
  /** Held for a batch whose order is not settled: what of it, by key. */
  const batchById = new Map((batches ?? []).map((batch) => [batch.id, batch]));
  const forOrder = (entry: HeldEntry): Batch | "gone" | "unknown" | null => {
    if (entry.batch === undefined) return null;
    // The batches could not be read: it is said to be worked out, never failed on a guess.
    if (batches === null) return "unknown";
    const batch = batchById.get(entry.batch);
    if (!batch) return "gone";
    return orderSettled(batch) ? null : batch;
  };

  /** Every ticket's name, where any record has it. */
  const names = new Map<string, { title: string; url: string }>();
  for (const entry of kept) for (const wait of [...entry.waits, ...entry.asides]) names.set(wait.key, { title: wait.title, url: wait.url });
  for (const entry of held.values()) {
    for (const blocker of entry.blockers) names.set(blocker.key, { title: blocker.title, url: blocker.url });
    names.set(entry.key, { title: entry.title, url: entry.url });
  }
  for (const row of backlog.values()) names.set(row.key, { title: row.title, url: row.url });
  for (const row of rows.values()) names.set(row.key, { title: row.title, url: row.url });

  /** What a ticket starts after: what holds it, and what Autopilot kept, each once. */
  const afterOf = (key: string): QueueWait[] => {
    const waits: QueueWait[] = [];
    const add = (wait: QueueWait) => {
      if (wait.key !== key && !waits.some((each) => each.key === wait.key)) waits.push(wait);
    };
    for (const blocker of held.get(key)?.blockers ?? []) if (blocker.off === undefined) add({ key: blocker.key, from: blocker.from ?? { where: "linear" } });
    for (const wait of keptBy.get(key)?.waits ?? []) add({ key: wait.key, from: fromOfKept(wait) });
    return waits;
  };

  // In: the held tickets, the ones in flight; then what each of those starts after, one step.
  const order: string[] = [];
  const add = (key: string) => {
    if (!order.includes(key)) order.push(key);
  };
  for (const row of home.tickets) if (held.has(row.key) || inFlight(row)) add(row.key);
  for (const key of held.keys()) add(key);
  for (const key of [...order]) for (const wait of afterOf(key)) add(wait.key);

  /** Still held back by a held ticket: one that holds is not finished. */
  const holding = (key: string) => [...held.values()].some((entry) => entry.blockers.some((blocker) => blocker.key === key && blocker.off === undefined));

  return order.map((key): QueueTicket => {
    const entry = held.get(key);
    const row = rows.get(key);
    const name = names.get(key) ?? { title: key, url: "" };
    const after = afterOf(key);
    const setAside = (keptBy.get(key)?.asides ?? []).map(({ key: on, title, url, by, at }) => ({ key: on, title, url, by, at }));
    let state: { stands: QueueStands; detail: string };
    const ordering = entry ? forOrder(entry) : null;
    if (entry && ordering !== null) {
      // Its batch's order: being worked out, or it could not be, and nothing starts it by itself.
      state =
        ordering === "unknown" || (ordering !== "gone" && ordering.state !== "failed")
          ? { stands: "ordering", detail: "Being ordered" }
          : { stands: "held", detail: "Not started" };
    } else if (entry) {
      const open = entry.blockers.filter((blocker) => blocker.off === undefined).map((blocker) => blocker.key);
      state =
        entry.turn !== null
          ? { stands: "turn", detail: turnWords(entry.turn) }
          : { stands: "held", detail: open.length > 0 ? `Waits for ${listed(open)}` : "Starts within a minute" };
    } else if (row) {
      state = standsOf(row, home.gates, live);
    } else if (backlog.has(key)) {
      state = { stands: "not_sent", detail: "Not sent to Autopilot" };
    } else if (holding(key)) {
      state = { stands: "not_sent", detail: "Not done yet" };
    } else {
      state = { stands: "done", detail: "Finished" };
    }
    return {
      key,
      title: name.title,
      url: name.url,
      repo: row?.repo ?? backlog.get(key)?.repo ?? repoOf(name.title),
      ...state,
      after,
      setAside,
      // Held for its batch, its waits are Autopilot's to find: they may be changed once it has.
      canChange: entry !== undefined && ordering === null,
      circle: circles.has(key),
    };
  });
}

/**
 * The batches the Queue shows: one whose order is being worked out, one that could not be, and one
 * ordered within the day while any of its tickets is still held. `who` may act on theirs, or on any
 * when an admin. A failed read of the waits' record shows none, as the waits it holds.
 */
export function queueOrderings(batches: readonly Batch[], entries: readonly HeldEntry[], now: number, who: { login: string; admin: boolean } | null): QueueOrdering[] {
  const held = entries.filter((entry) => entry.released === undefined);
  const out: QueueOrdering[] = [];
  for (const batch of batches) {
    const live = liveTickets(batch, entries).map((ticket) => ticket.key);
    const canAct = who !== null && (who.admin || who.login.toLowerCase() === batch.by.toLowerCase());
    const base = { id: batch.id, by: batch.by, sentAt: batch.at, canAct };
    if (batch.state === "sending" || batch.state === "checking") {
      if (live.length > 0) out.push({ ...base, keys: live, state: "working" });
    } else if (batch.state === "failed") {
      if (live.length > 0) out.push({ ...base, keys: live, state: "failed", why: batch.why ?? "" });
    } else if (batch.state === "ordered" && batch.ordered && batch.ordered.keys.length > 1 && now - Date.parse(batch.ordered.at) < BATCH_KEPT_MS) {
      const keys = batch.ordered.keys;
      const waiting = keys.filter((key) => held.some((entry) => entry.key === key)).length;
      // It goes by itself once every one of them has started.
      if (waiting > 0) out.push({ ...base, keys, state: "ordered", started: keys.length - waiting, waiting });
    }
  }
  return out;
}

/** GET /api/queue. Throws as Home does when Linear cannot be read (UpstreamError). `who`: the person looking, for what they may do. */
export async function queuePage(deps: Deps, who: { login: string; admin: boolean } | null = null): Promise<QueuePage> {
  const [home, entries, record, live] = await Promise.all([
    loadHome(deps),
    readHeld(deps),
    readWaitsRecordOrUnknown(deps),
    activeRuns(deps).catch((): RunSummary[] => []),
  ]);
  const orderings = queueOrderings(record.batches ?? [], entries, deps.now(), who);
  return {
    tickets: queueTickets(home, entries, record.tickets, live, record.batches),
    ...(orderings.length > 0 ? { orderings } : {}),
    generatedAt: new Date(deps.now()).toISOString(),
  };
}

/** Where a ticket stands, in the picker's few words. */
function stateWords(row: TicketRow, held: boolean): string {
  if (held) return "Held";
  if (row.status === "agent_working") return "Agent working";
  if (row.status === "queued") return "Starting";
  if (row.status === "needs_you") return row.pull?.state === "open" ? "Ready to merge" : "Needs you";
  return "Stopped";
}

const STATE_ORDER: Readonly<Record<string, number>> = { "Agent working": 0, Starting: 1, Held: 2, "Ready to merge": 3, "Needs you": 4, Stopped: 5, "Not sent": 6 };

/**
 * The tickets a wait may name for `forKey` (or for a ticket being sent): the team's tickets
 * Autopilot lists that are not over, never the ticket itself. One that waits for `forKey` already,
 * as the records say, is listed greyed with why: the change itself looks further, in Linear too.
 */
export function waitCandidates(home: HomeScreen, entries: readonly HeldEntry[], kept: readonly TicketWaits[], forKey: string | null): WaitCandidate[] {
  const held = new Set(entries.filter((entry) => entry.released === undefined).map((entry) => entry.key));
  const over = new Set(["merged", "done", "cancelled"]);
  const listedRows: WaitCandidate[] = [
    ...home.tickets.filter((row) => !over.has(row.status)).map((row) => ({ key: row.key, title: row.title, repo: row.repo, state: stateWords(row, held.has(row.key)) })),
    ...(home.backlog ?? []).filter((row) => !home.tickets.some((one) => one.key === row.key)).map((row) => ({ key: row.key, title: row.title, repo: row.repo, state: "Not sent" })),
  ].filter((ticket) => ticket.key !== forKey);
  if (forKey === null) return listedRows.sort((a, b) => (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9));

  // What each ticket waits for, as the records have it: Autopilot's waits, and what holds a held one.
  const waitsOf = new Map<string, string[]>();
  for (const entry of kept) waitsOf.set(entry.key, entry.waits.map((wait) => wait.key));
  for (const entry of entries) {
    if (entry.released !== undefined) continue;
    const blockers = entry.blockers.filter((blocker) => blocker.off === undefined).map((blocker) => blocker.key);
    waitsOf.set(entry.key, [...new Set([...(waitsOf.get(entry.key) ?? []), ...blockers])]);
  }
  /** The path from `key` to `forKey` along what each waits for, or null. */
  const pathTo = (key: string): string[] | null => {
    const seen = new Set([key]);
    let row: string[][] = [[key]];
    while (row.length > 0) {
      const next: string[][] = [];
      for (const path of row) {
        for (const on of waitsOf.get(path[path.length - 1]!) ?? []) {
          if (on === forKey) return [...path, on];
          if (seen.has(on)) continue;
          seen.add(on);
          next.push([...path, on]);
        }
      }
      row = next;
    }
    return null;
  };
  return listedRows
    .map((ticket): WaitCandidate => {
      const loop = pathTo(ticket.key);
      if (loop === null) return ticket;
      const through = loop.slice(1, -1);
      return { ...ticket, refused: `It starts after ${forKey} already${through.length > 0 ? `, through ${listed(through)}` : ""}.` };
    })
    .sort((a, b) => (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9));
}

/** GET /api/queue/candidates?for=KEY */
export async function candidatesPage(deps: Deps, forKey: string | null): Promise<WaitCandidates> {
  const [home, entries, kept] = await Promise.all([loadHome(deps), readHeld(deps), readWaitsOrNone(deps)]);
  return { tickets: waitCandidates(home, entries, kept, forKey), generatedAt: new Date(deps.now()).toISOString() };
}
