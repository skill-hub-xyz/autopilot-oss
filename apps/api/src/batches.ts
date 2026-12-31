import { randomBytes } from "node:crypto";
import { BATCH_ID, CONFLICTS_CLAUDE, MAX_WAITS, ORDER_LIMITS, head, isRecord, redact, type BatchAct, type BatchActed, type BatchMade, type Role } from "@autopilot/core";
import type { BlockingIssue } from "@autopilot/connectors/linear";
import type { Batch, BatchCheck, BatchTicket } from "./batch-record";
import { safeReason } from "./errors";
import { readHeldOrThrow, settleBatchHolds, togetherWords, type HeldEntry } from "./held";
import { json, type HttpResponse } from "./http";
import { TASK_MINUTES, launchTask } from "./launch";
import type { Deps } from "./ports";
import { moveStamp } from "./stamp";
import { changeWaits, circleThrough, entryIn, readWaitsRecord, waitsWrites, type KeptWait, type TicketWaits } from "./waits";
import { chooseClaudeToken, tokenEnvironment } from "./web/team/claude-token";
import { refuseOthers } from "./web/team/mine";

/**
 * "Let Autopilot decide": several tickets sent together, whose order Autopilot works out by itself.
 *
 * The page makes a batch (who, when, which tickets it will send), then sends each ticket as the
 * single Send it is, naming the batch (send.ts): the same checks, and each is held (held.ts,
 * holdForBatch) before its label goes on, so no run of it starts until the order is known. A Send
 * whose hold or place in the batch cannot be written does not go out. It is not refused for every
 * agent slot being in use: it waits in the Queue, and takes its turn once let go.
 *
 * Once the page says every ticket it could send was sent, or, when it was closed half way, the
 * tick two minutes after the batch was made, the check starts with the tickets sent: one short task
 * of its own kind (queue-order), on the model and effort a fix of merge conflicts uses by default,
 * through the sender's own Claude sign-in as their runs use it. It reads the tickets, the tickets
 * in flight and the code, and answers which must start after which, each with why
 * (tasks/queue-order.ts). A batch of one ticket needs no check: it is let go.
 *
 * The answer is checked before any of it is used (applyOrder): only a wait of a ticket of the batch,
 * on a ticket of the batch or one in flight when the check was given its input; never on itself,
 * twice, on one Linear has as a block already, or one that closes a circle. Each wait kept is one
 * of Autopilot's waits (waits.ts), set by Autopilot, with why; in the same write the batch is
 * marked as ordered. Its tickets are looked at in the next tick: those nothing holds start, in their
 * turn, and the rest wait for the merge, by the holds that exist (letGoHeld).
 *
 * A check that fails (its task failed, stopped without a word, ran past its minutes, or answered
 * what cannot be read) starts nothing. The Queue says why, and offers Try again (a new check) and
 * Start them together: the batch's tickets leave it and are held only by what they wait for, as if
 * sent Together, and an answer that comes later is ignored. Whoever may start a ticket anyway may
 * do that for it. Start anyway on one ticket takes it out of the batch, as for any held ticket.
 *
 * The batches are kept in the waits' record (config/waits.json, batch-record.ts), changed only by
 * conditional writes. A batch over, with none of its tickets held for it, goes after a day.
 */

/** After this long, a batch whose page never said it was done has its order worked out with the tickets it has. */
export const CHECK_AFTER_MS = 2 * 60_000;
/** A check whose task has no id yet is looked for after this long. */
const LAUNCH_MS = 90_000;
/**
 * A check that has not reported by then never will: its task's minutes, and the margin a fix of
 * conflicts is given. Asked when needed: launch.ts and this file import each other.
 */
export const checkGiveUpMs = (): number => (TASK_MINUTES["queue-order"] + 5) * 60_000;
/** How long a batch is kept once over, and its line shown once its order is known. */
export const BATCH_KEPT_MS = 24 * 3_600_000;

const WHERE = "batches";

/** Why a check failed, as the Queue says it after "Autopilot could not work out the order of …:". */
export const CHECK_WORDS = {
  stopped: "the task that reads them stopped without reporting.",
  notStarted: "the task that reads them did not start.",
  noAws: "the task that reads them could not be started: AWS did not answer.",
  unread: "its answer could not be read.",
  failed: (said: string) => (said === "" ? "the task that reads them failed." : `the task that reads them failed: ${said}`),
  noToken: (login: string) => `${login} has no Claude token of their own yet, and their work runs on it (Settings, Your account).`,
  noRepos: (said: string) => `it could not read the repositories: ${said}.`,
} as const;

const keyPattern = (team: string) => new RegExp(`^${team.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[1-9]\\d{0,6}$`);

const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The batch's tickets held for it now: sent into it, and not started anyway or let go since. */
export function liveTickets(batch: Batch, entries: readonly HeldEntry[]): BatchTicket[] {
  return batch.tickets.filter((ticket) => entries.some((entry) => entry.issueId === ticket.id && entry.batch === batch.id && entry.released === undefined));
}

/** Every batch as the bucket has it. None without the bucket. Throws when it cannot be read. */
export async function readBatches(deps: Deps): Promise<Batch[]> {
  return (await readWaitsRecord(deps)).batches;
}

/** Changes one batch: `change` is given it as it is now, and answers whether it changed. Null when it is gone or left. Throws what the bucket throws. */
async function changeBatch(deps: Deps, id: string, change: (batch: Batch, list: { tickets: TicketWaits[]; batches: Batch[] }) => boolean): Promise<Batch | null> {
  const writes = waitsWrites(deps);
  if (!writes) return null;
  let after: Batch | null = null;
  const written = await changeWaits(writes, (list) => {
    after = null;
    const batch = list.batches.find((each) => each.id === id);
    if (!batch || !change(batch, list)) return null;
    after = batch;
    return list;
  });
  return written === null ? null : after;
}

// --- making a batch, and sending into it ---------------------------------------------------

/**
 * POST /api/queue/batches: a batch for the tickets the page is about to send, with "Let Autopilot
 * decide". `tickets`: two to twenty of the team's tickets, in the page's order.
 */
export async function makeBatch(body: unknown, who: { id: number; login: string }, baseUrl: string | null, deps: Deps): Promise<HttpResponse> {
  const writes = waitsWrites(deps);
  if (!writes) return json(409, { error: "Autopilot keeps no batches without its bucket" });
  const keys = isRecord(body) ? body.tickets : undefined;
  const isKey = (key: unknown): key is string => typeof key === "string" && keyPattern(deps.env.teamKey).test(key);
  if (!Array.isArray(keys) || keys.length < 2 || keys.length > MAX_WAITS || !keys.every(isKey) || new Set(keys).size !== keys.length) {
    return json(400, { error: `name 2 to ${MAX_WAITS} of the team's tickets, each once` });
  }
  const address = baseUrl ?? deps.publicBaseUrl ?? null;
  if (address === null) return json(409, { error: "Autopilot does not know its own address" });
  const batch: Batch = {
    id: randomBytes(6).toString("hex"),
    by: who.login,
    person: who.id > 0 ? who.id : null,
    at: new Date(deps.now()).toISOString(),
    baseUrl: address,
    asked: keys,
    tickets: [],
    state: "sending",
  };
  try {
    const written = await changeWaits(writes, (list) => ({ ...list, batches: [...list.batches, batch] }));
    if (written === null) return json(409, { error: "another change of the waits is under way" });
  } catch (error) {
    deps.recent.note(WHERE, `a batch could not be kept: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  deps.recent.note(WHERE, `${who.login} made batch ${batch.id} of ${keys.join(", ")}`);
  return json(200, { id: batch.id } satisfies BatchMade);
}

/** The words a Send into a batch is refused with, by why. */
export const SEND_REFUSED = {
  gone: "no such batch",
  notYours: "the batch is another person's",
  notAsked: "the ticket is not one of the batch's",
  over: "the batch's order is being worked out already",
} as const;

/**
 * The batch a Send names, read and checked for this ticket and person: there, still sending, theirs,
 * and naming the ticket. Its refusal otherwise. Throws when it cannot be read.
 */
export async function batchForSend(deps: Deps, id: string, key: string, login: string): Promise<Batch | { status: number; error: string }> {
  const batch = (await readBatches(deps)).find((each) => each.id === id);
  return refusalOf(batch, key, login) ?? batch!;
}

function refusalOf(batch: Batch | undefined, key: string, login: string): { status: number; error: string } | null {
  if (!batch) return { status: 404, error: SEND_REFUSED.gone };
  if (!sameLogin(batch.by, login)) return { status: 403, error: SEND_REFUSED.notYours };
  if (!batch.asked.includes(key)) return { status: 400, error: SEND_REFUSED.notAsked };
  if (batch.state !== "sending") return { status: 409, error: SEND_REFUSED.over };
  return null;
}

/**
 * Puts a sent ticket in its batch, and drops any waits it had kept from before, as a Send without
 * waits does: one write. Null when it is in; its refusal when the batch moved on meanwhile. Throws
 * what the bucket throws, and when another copy kept writing.
 */
export async function joinBatch(deps: Deps, id: string, issue: BatchTicket, login: string): Promise<{ status: number; error: string } | null> {
  const writes = waitsWrites(deps);
  if (!writes) throw new Error("no bucket");
  let refused = null as { status: number; error: string } | null;
  const written = await changeWaits(writes, (list) => {
    const batch = list.batches.find((each) => each.id === id);
    refused = refusalOf(batch, issue.key, login);
    if (refused) return null;
    if (!batch!.tickets.some((ticket) => ticket.id === issue.id)) batch!.tickets.push(issue);
    const own = list.tickets.find((ticket) => ticket.issueId === issue.id);
    if (own) own.waits = [];
    return { ...list, tickets: list.tickets.filter((ticket) => ticket.waits.length > 0 || ticket.asides.length > 0) };
  });
  if (refused) return refused;
  if (written === null) throw new Error("another change of the waits kept writing");
  return null;
}

/** Takes a ticket out of its batch again, when its Send did not go out after all. Never throws. */
export async function leaveBatch(deps: Deps, id: string, issueId: string): Promise<void> {
  await changeBatch(deps, id, (batch) => {
    const before = batch.tickets.length;
    batch.tickets = batch.tickets.filter((ticket) => ticket.id !== issueId);
    return batch.tickets.length !== before;
  }).catch((error: unknown) => deps.recent.note(WHERE, `a ticket could not be taken out of batch ${id}: ${safeReason(error)}`));
}

// --- the check ---------------------------------------------------------------------------

type CheckStart = "started" | "busy" | "one" | "none" | "failed" | "not now";

/**
 * Starts the check of a batch's order. `how`: "sent" (the page sent what it could) or "tick" (two
 * minutes on) start one that is sending; "again" one that failed; "retry" one that waited for an
 * agent slot. Only one copy of the function moves the batch on: the others find it moved. With one
 * ticket left, or none, there is nothing to work out: it is ordered as it is, and let go. Throws
 * when the records cannot be read.
 */
export async function startCheck(deps: Deps, id: string, how: "sent" | "tick" | "again" | "retry"): Promise<CheckStart> {
  const entries = await readHeldOrThrow(deps);
  const now = new Date(deps.now()).toISOString();
  const fresh = randomBytes(6).toString("hex");
  let outcome = "not now" as CheckStart;
  const batch = await changeBatch(deps, id, (batch) => {
    outcome = "not now";
    const may =
      how === "again" ? batch.state === "failed" : how === "retry" ? batch.state === "checking" && batch.check?.busy === true : batch.state === "sending";
    if (!may) return false;
    const live = liveTickets(batch, entries);
    delete batch.why;
    if (live.length <= 1) {
      batch.state = "ordered";
      batch.ordered = { at: now, keys: live.map((ticket) => ticket.key), kept: 0, left: 0 };
      outcome = live.length === 1 ? "one" : "none";
      return true;
    }
    batch.state = "checking";
    // A check that waited for a slot keeps its id: ECS starts one task for it however often it is asked.
    batch.check = how === "retry" && batch.check ? { runId: batch.check.runId, at: now } : { runId: fresh, at: now };
    outcome = "started";
    return true;
  });
  if (batch === null) return "not now";
  await moveStamp(deps);
  if (outcome === "one") {
    await settleBatchHolds(deps, id, null, null).catch((error: unknown) => deps.recent.note(WHERE, `batch ${id}'s one ticket was not marked to be looked at: ${safeReason(error)}`));
    deps.recent.note(WHERE, `batch ${id} has one ticket: nothing to order, it is let go`);
    return "one";
  }
  if (outcome === "none") return "none";
  return await launchCheck(deps, batch, batch.check!);
}

/** Asks for the check's task. Busy: it waits for a slot, and the tick asks again. Anything else that stops it fails the check. */
async function launchCheck(deps: Deps, batch: Batch, check: BatchCheck): Promise<CheckStart> {
  const mine = (now: Batch) => now.state === "checking" && now.check?.runId === check.runId;
  let started: Awaited<ReturnType<typeof launchTask>>;
  try {
    // The sender's own Claude sign-in, as their runs use it (web/team/claude-token.ts).
    const token = await chooseClaudeToken(deps, batch.person === null ? null : { linear: "", person: batch.person, login: batch.by });
    if (token.use === "none") {
      await failCheck(deps, batch.id, check.runId, CHECK_WORDS.noToken(token.login ?? batch.by));
      return "failed";
    }
    started = await launchTask({
      deps,
      claims: { v: 1, kind: "queue-order", runId: check.runId, batch: batch.id, ...(token.use === "own" ? { person: token.plan.person } : {}) },
      baseUrl: batch.baseUrl,
      claude: CONFLICTS_CLAUDE,
      environment: tokenEnvironment(token),
    });
  } catch (error) {
    deps.recent.note(WHERE, `the check of batch ${batch.id} could not be started: ${safeReason(error)}`);
    await failCheck(deps, batch.id, check.runId, CHECK_WORDS.noAws);
    return "failed";
  }
  const kept = await changeBatch(deps, batch.id, (now) => {
    if (!mine(now) || !now.check) return false;
    if (started.outcome === "busy") {
      if (now.check.busy) return false;
      now.check.busy = true;
      return true;
    }
    delete now.check.busy;
    now.check.taskArn = started.taskArn;
    return true;
  }).catch((error: unknown) => {
    deps.recent.note(WHERE, `what came of starting the check of batch ${batch.id} was not kept: ${safeReason(error)}`);
    return null;
  });
  if (started.outcome === "busy") {
    deps.recent.note(WHERE, `the check of batch ${batch.id} waits for an agent slot`);
    return kept === null && !check.busy ? "failed" : "busy";
  }
  deps.recent.note(WHERE, `started the check of batch ${batch.id} (${check.runId})`);
  return "started";
}

/** The check named fails, with why: nothing starts by itself. Never throws. */
export async function failCheck(deps: Deps, id: string, runId: string, why: string): Promise<boolean> {
  const failed = await changeBatch(deps, id, (batch) => {
    if (batch.state !== "checking" || batch.check?.runId !== runId) return false;
    batch.state = "failed";
    batch.why = why;
    return true;
  }).catch((error: unknown) => {
    deps.recent.note(WHERE, `the failed check of batch ${id} was not kept: ${safeReason(error)}`);
    return null;
  });
  if (failed === null) return false;
  deps.recent.note(WHERE, `the check of batch ${id} failed: ${why}`);
  await moveStamp(deps);
  return true;
}

/**
 * Why a check marked as running has stopped, or null while its task may still report: as a fix of
 * conflicts is looked at (conflict-fixes.ts, whyItStopped). ECS says its task stopped, or never
 * had it; or it is past its minutes. Null, to look again next minute, when ECS does not answer.
 */
async function whyCheckStopped(deps: Deps, check: BatchCheck): Promise<string | null> {
  if (check.busy) return null;
  const age = deps.now() - Date.parse(check.at);
  if (age > checkGiveUpMs()) return CHECK_WORDS.stopped;
  if (!check.taskArn) {
    if (age <= LAUNCH_MS) return null;
    const listed = await deps.launcher.recentTasks().then(
      (tasks) => tasks.find((task) => task.runId === check.runId) ?? "none",
      () => null,
    );
    if (listed === null) return null;
    if (listed === "none") return CHECK_WORDS.notStarted;
    return listed.lastStatus === "STOPPED" ? CHECK_WORDS.stopped : null;
  }
  const state = await deps.launcher.describe(check.taskArn).catch(() => null);
  return state?.lastStatus === "STOPPED" ? CHECK_WORDS.stopped : null;
}

// --- the answer --------------------------------------------------------------------------

/** One line of the agent's words: no control characters, credentials taken out, at most `max` characters. */
export function lineOf(text: string, max: number): string {
  return head(redact(text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()), max).trim();
}

/** What became of an answer: used, ignored (the batch moved on), or failed (it could not be read). */
export type Applied = { outcome: "ordered"; kept: number; left: string[] } | { outcome: "ignored" } | { outcome: "failed"; why: string };

/**
 * The check's report, as its task sends it: the waits it found, or its failure. Checked before any
 * of it is used (see the top of this file); what is left out is noted, each with why. The waits
 * kept and the batch marked as ordered are one write; then its tickets are marked to be looked at.
 * Throws when the records or Linear cannot be read: the task may report again.
 */
export async function applyOrder(deps: Deps, id: string, runId: string, body: unknown): Promise<Applied> {
  const record = await readWaitsRecord(deps);
  const batch = record.batches.find((each) => each.id === id);
  if (!batch || batch.state !== "checking" || batch.check?.runId !== runId) return { outcome: "ignored" };
  if (isRecord(body) && body.status === "failed") {
    const said = typeof body.summary === "string" ? lineOf(body.summary, 200) : "";
    return (await failCheck(deps, id, runId, CHECK_WORDS.failed(said))) ? { outcome: "failed", why: CHECK_WORDS.failed(said) } : { outcome: "ignored" };
  }
  if (!isRecord(body) || body.status !== "ordered" || !Array.isArray(body.waits)) {
    return (await failCheck(deps, id, runId, CHECK_WORDS.unread)) ? { outcome: "failed", why: CHECK_WORDS.unread } : { outcome: "ignored" };
  }

  const entries = await readHeldOrThrow(deps);
  const live = liveTickets(batch, entries);
  const given = batch.check.given;
  // What a wait may name: a ticket of the batch, or one in flight when the check was given its input.
  const targets = [...batch.tickets, ...(given?.inFlight ?? [])];
  const left: string[] = [];
  const kept: { waiter: BatchTicket; on: BatchTicket; why: string }[] = [];
  const blocks = new Map<string, BlockingIssue[]>();
  const linear = await deps.linear();
  // The waits as they would be with those kept so far: a circle is looked for through them too.
  const keptNow: TicketWaits[] = structuredClone(record.tickets);
  const at = new Date(deps.now()).toISOString();
  for (const [index, raw] of (body.waits as unknown[]).entries()) {
    if (index >= ORDER_LIMITS.waits) {
      left.push(`${(body.waits as unknown[]).length - ORDER_LIMITS.waits} more than ${ORDER_LIMITS.waits}`);
      break;
    }
    if (!isRecord(raw) || typeof raw.ticket !== "string" || typeof raw.after !== "string" || typeof raw.why !== "string") {
      left.push("one that is not a wait");
      continue;
    }
    const name = `${lineOf(raw.ticket, 20)} after ${lineOf(raw.after, 20)}`;
    const waiter = live.find((ticket) => ticket.key === raw.ticket);
    const on = targets.find((ticket) => ticket.key === raw.after);
    const why = lineOf(raw.why, ORDER_LIMITS.why);
    if (!waiter) left.push(`${name}: not a ticket of this batch`);
    else if (!on) left.push(`${name}: a ticket it was not given`);
    else if (on.id === waiter.id) left.push(`${name}: itself`);
    else if (why === "") left.push(`${name}: no reason`);
    else if (kept.some((one) => one.waiter.id === waiter.id && one.on.id === on.id) || keptNow.some((one) => one.issueId === waiter.id && one.waits.some((wait) => wait.id === on.id))) {
      left.push(`${name}: twice`);
    } else {
      if (!blocks.has(waiter.id)) blocks.set(waiter.id, await linear.blockedBy(waiter.id));
      if (blocks.get(waiter.id)!.some((block) => block.id === on.id)) {
        left.push(`${name}: Linear has it as a block already`);
        continue;
      }
      const circle = await circleThrough(deps, { id: waiter.id, key: waiter.key }, { id: on.id, key: on.key }, keptNow, blocks);
      if (circle) {
        left.push(`${name}: it would close a circle, ${circle.join(" → ")}`);
        continue;
      }
      kept.push({ waiter, on, why });
      const own = keptNow.find((one) => one.issueId === waiter.id) ?? (keptNow[keptNow.push({ issueId: waiter.id, key: waiter.key, waits: [], asides: [] }) - 1]!);
      own.waits.push({ id: on.id, key: on.key, title: on.title, url: on.url, by: batch.by, at, why, batch: id });
    }
  }

  // The waits kept and the batch marked as ordered: one write.
  let moved = false as boolean;
  let changed = false as boolean;
  const writes = waitsWrites(deps)!;
  const written = await changeWaits(writes, (list) => {
    moved = false;
    changed = false;
    const now = list.batches.find((each) => each.id === id);
    if (!now || now.state !== "checking" || now.check?.runId !== runId) {
      moved = true;
      return null;
    }
    // Only on the waits the answer was checked against: a wait kept since may close a circle with it.
    if (JSON.stringify(list.tickets) !== JSON.stringify(record.tickets)) {
      changed = true;
      return null;
    }
    for (const { waiter, on, why } of kept) {
      const own = entryIn(list, { id: waiter.id, key: waiter.key });
      if (own.waits.some((wait) => wait.id === on.id)) continue;
      const wait: KeptWait = { id: on.id, key: on.key, title: on.title, url: on.url, by: batch.by, at, why, batch: id };
      own.waits.push(wait);
      own.asides = own.asides.filter((aside) => aside.id !== on.id);
    }
    now.state = "ordered";
    now.ordered = { at, keys: live.map((ticket) => ticket.key), kept: kept.length, left: left.length };
    return list;
  });
  if (moved) return { outcome: "ignored" };
  // Thrown: the task reports again, and its answer is checked on the waits as they are then.
  if (changed) throw new Error("the waits changed while the answer was checked");
  if (written === null) throw new Error("another change of the waits kept writing");
  for (const why of left) deps.recent.note(WHERE, `batch ${id}: left out ${why}`);
  await settleBatchHolds(deps, id, null, null).catch((error: unknown) => deps.recent.note(WHERE, `batch ${id}'s tickets were not marked to be looked at: ${safeReason(error)}`));
  await moveStamp(deps);
  deps.recent.note(WHERE, `batch ${id} is ordered: ${kept.length} wait${kept.length === 1 ? "" : "s"} kept, ${left.length} left out`);
  return { outcome: "ordered", kept: kept.length, left };
}

// --- the tick ----------------------------------------------------------------------------

/**
 * The tick's part, once a minute: a batch whose page was closed half way has its order worked out
 * two minutes after it was made; a check that waited for an agent slot is asked for again; one whose
 * task stopped without a word, or ran past its minutes, fails; a batch over and done with goes after
 * a day. One read of the bucket when there are none. Never fails. Says what it did, or nothing.
 */
export async function orderTick(deps: Deps): Promise<string> {
  if (!waitsWrites(deps)) return "";
  try {
    const { batches } = await readWaitsRecord(deps);
    if (batches.length === 0) return "";
    const now = deps.now();
    const said: string[] = [];
    for (const batch of batches) {
      if (batch.state === "sending" && now - Date.parse(batch.at) >= CHECK_AFTER_MS) {
        said.push(`batch ${batch.id}: ${await startCheck(deps, batch.id, "tick")}`);
      } else if (batch.state === "checking" && batch.check?.busy) {
        const got = await startCheck(deps, batch.id, "retry");
        if (got !== "busy") said.push(`batch ${batch.id}: ${got}`);
      } else if (batch.state === "checking" && batch.check) {
        const why = await whyCheckStopped(deps, batch.check);
        if (why !== null && (await failCheck(deps, batch.id, batch.check.runId, why))) said.push(`batch ${batch.id}: failed`);
      }
    }
    const dropped = await dropOld(deps, batches);
    if (dropped > 0) said.push(`${dropped} old batch${dropped === 1 ? "" : "es"} dropped`);
    return said.length > 0 ? `batches: ${said.join("; ")}` : "";
  } catch (error) {
    deps.recent.note(WHERE, `the tick's part failed: ${safeReason(error)}`);
    return "";
  }
}

/** When a batch last moved: made, checked, ordered or given up. */
const lastMoved = (batch: Batch): number =>
  Math.max(...[batch.at, batch.check?.at, batch.ordered?.at, batch.ended?.at].map((at) => (at ? Date.parse(at) || 0 : 0)));

/** Batches over for a day, with none of their tickets held for them, are dropped. How many. */
async function dropOld(deps: Deps, batches: readonly Batch[]): Promise<number> {
  const now = deps.now();
  const old = (batch: Batch) => batch.state !== "sending" && batch.state !== "checking" && now - lastMoved(batch) >= BATCH_KEPT_MS;
  if (!batches.some(old)) return 0;
  const entries = await readHeldOrThrow(deps);
  const holding = new Set(entries.filter((entry) => entry.released === undefined && entry.batch !== undefined).map((entry) => entry.batch!));
  let dropped = 0;
  await changeWaits(waitsWrites(deps)!, (list) => {
    const before = list.batches.length;
    list.batches = list.batches.filter((batch) => !old(batch) || holding.has(batch.id));
    dropped = before - list.batches.length;
    return dropped > 0 ? list : null;
  });
  return dropped;
}

// --- what a person does ------------------------------------------------------------------

/** The refusals of an act, by word: the web app says each in its own words. */
export const ACT_REFUSED = {
  gone: "no such batch",
  notYours: "the batch is another person's",
  ordered: "ordered",
  notFailed: "not failed",
  none: "none of them is yours",
} as const;

/**
 * POST /api/queue/batches/:id, with `act`: "sent", "again" or "together" (BatchAct). The first two
 * are the sender's, or an admin's. Start them together is anyone's for the tickets they may start
 * anyway: the others stay as they are, and the answer names them.
 */
export async function actOnBatch(id: string, body: unknown, who: { id: number; login: string; role: Role }, deps: Deps): Promise<HttpResponse> {
  const where = `POST /api/queue/batches/${id}`;
  const act = isRecord(body) ? body.act : undefined;
  if (act !== "sent" && act !== "again" && act !== "together") return json(400, { error: "say sent, again or together" });
  if (!BATCH_ID.test(id)) return json(404, { error: ACT_REFUSED.gone });
  let batch: Batch | undefined;
  let entries: HeldEntry[];
  try {
    [batch, entries] = await Promise.all([readBatches(deps).then((all) => all.find((each) => each.id === id)), readHeldOrThrow(deps)]);
  } catch (error) {
    deps.recent.note(where, `the batch could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (!batch) return json(404, { error: ACT_REFUSED.gone });
  const theirs = who.role === "admin" || sameLogin(batch.by, who.login);
  try {
    if (act === "sent" || act === "again") {
      if (!theirs) return json(403, { error: ACT_REFUSED.notYours });
      if (act === "again" && batch.state !== "failed") return json(409, { error: ACT_REFUSED.notFailed });
      if (act === "sent" && batch.state !== "sending") return json(200, { ok: true } satisfies BatchActed);
      await startCheck(deps, id, act === "sent" ? "sent" : "again");
      deps.recent.note(where, `${who.login}: ${act === "sent" ? "every ticket it could send is sent" : "work the order out again"}`);
      return json(200, { ok: true } satisfies BatchActed);
    }
    return await together(id, batch, entries, who, deps, where);
  } catch (error) {
    deps.recent.note(where, `failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
}

/**
 * Start them together: the tickets this person may start anyway leave the batch, each held only by
 * what it waits for, as if sent Together; with none left in it, the batch is over, and an answer
 * that comes later is ignored. Held tickets first: a batch marked over whose tickets were still
 * held for it would hold them for nothing.
 */
async function together(id: string, batch: Batch, entries: readonly HeldEntry[], who: { id: number; login: string; role: Role }, deps: Deps, where: string): Promise<HttpResponse> {
  if (batch.state === "ordered" || batch.state === "together") return json(409, { error: ACT_REFUSED.ordered });
  const live = liveTickets(batch, entries);
  const mayStart: string[] = [];
  const left: string[] = [];
  for (const ticket of live) {
    const refused = await refuseOthers({ who, deps }, ticket.key);
    (refused === null ? mayStart : left).push(ticket.key);
  }
  if (mayStart.length === 0 && live.length > 0) return json(403, { error: ACT_REFUSED.none, left });
  await settleBatchHolds(deps, id, new Set(mayStart), togetherWords(who.login));
  const at = new Date(deps.now()).toISOString();
  await changeBatch(deps, id, (now) => {
    if (left.length > 0 || now.state === "ordered" || now.state === "together") return false;
    // A ticket sent into it since it was read was not judged here: the batch goes on, and that one
    // waits for its order as any of the batch's does (with no other left, it is let go).
    if (now.tickets.some((one) => !batch.tickets.some((was) => was.id === one.id))) return false;
    now.state = "together";
    now.ended = { at, by: who.login };
    return true;
  });
  await moveStamp(deps);
  deps.recent.note(where, `${who.login} started ${mayStart.join(", ") || "none"} together${left.length > 0 ? `; not theirs to start: ${left.join(", ")}` : ""}`);
  return json(200, { ok: true, ...(left.length > 0 ? { left } : {}) } satisfies BatchActed);
}
