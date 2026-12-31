import {
  ORDER_LIMITS,
  head,
  mapTitleToRepo,
  redact,
  repositories,
  type OrderInFlight,
  type OrderTicket,
  type QueueOrderClaims,
  type QueueOrderInput,
  type RepoKey,
  type TicketRow,
} from "@autopilot/core";
import type { LinearIssue } from "@autopilot/connectors/linear";
import type { Batch, BatchTicket } from "../batch-record";
import { CHECK_WORDS, applyOrder, failCheck, liveTickets } from "../batches";
import { safeReason } from "../errors";
import { readHeldOrThrow, type HeldEntry } from "../held";
import { loadHome } from "../home";
import { json, type HttpResponse } from "../http";
import type { Deps } from "../ports";
import { keepTaskUsage } from "../usage-rollup";
import { changeWaits, readWaitsRecord, waitsWrites } from "../waits";
import { readAccess } from "./draft";
import type { TaskCall } from "./index";

/**
 * The check of a batch's order ("Let Autopilot decide", batches.ts): the worker's calls to the
 * control function.
 *
 * Its input: the batch's tickets as they are in Linear (key, title, text), the tickets in flight
 * (key, title, text, where each stands), Linear's blocks among all of these, and a GitHub token
 * that only reads their repositories. What the input named is kept with the check: an answer may
 * name only those. Its result is checked before any of it is used (applyOrder). It pushes nothing
 * and keeps no transcript.
 */
export async function handleQueueOrderTask(call: TaskCall<QueueOrderClaims>): Promise<HttpResponse> {
  switch (call.route) {
    case "/runs/input":
      return await orderInput(call);
    case "/runs/result":
      return await orderResult(call);
    case "/runs/token":
      return json(403, { error: "a check of the order pushes nothing" });
    case "/runs/upload":
      return json(404, { error: "a check of the order keeps no transcript" });
  }
}

const INPUT = "order input";
const RESULT = "order result";

/** At most this many calls to Linear at once. */
const AT_ONCE = 6;

async function inTurns<T, R>(items: readonly T[], each: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let at = 0; at < items.length; at += AT_ONCE) out.push(...(await Promise.all(items.slice(at, at + AT_ONCE).map(each))));
  return out;
}

/** A ticket's text, as the task is given it: credentials taken out, cut to its limit. */
const textOf = (issue: Pick<LinearIssue, "description">) => head(redact(issue.description ?? ""), ORDER_LIMITS.text);

/** Where a ticket in flight stands, in plain words. */
function standsOf(row: TicketRow | undefined, entry: HeldEntry | undefined): string {
  if (entry) return entry.blockers.length > 0 ? "Waits to start, for tickets to merge" : "Waits to start";
  if (!row) return "In flight";
  if (row.status === "queued") return "Starting";
  if (row.status === "agent_working") return "A run is going";
  if (row.status === "needs_you") return row.pull?.state === "open" ? "Its pull request waits to be merged" : "Waits for a person";
  return "In flight";
}

const isCurrent = (batch: Batch | undefined, runId: string): batch is Batch & { check: NonNullable<Batch["check"]> } =>
  batch !== undefined && batch.state === "checking" && batch.check?.runId === runId;

async function orderInput({ claims, deps }: TaskCall<QueueOrderClaims>): Promise<HttpResponse> {
  let batch: Batch | undefined;
  let entries: HeldEntry[];
  try {
    [batch, entries] = await Promise.all([readWaitsRecord(deps).then((record) => record.batches.find((each) => each.id === claims.batch)), readHeldOrThrow(deps)]);
  } catch (error) {
    deps.recent.note(INPUT, `the batch could not be read: ${safeReason(error)}`);
    return json(502, { error: "the batch could not be read" });
  }
  if (!isCurrent(batch, claims.runId)) return json(409, { error: "the order is no longer being worked out by this check" });

  const live = liveTickets(batch, entries);
  let tickets: (OrderTicket & { id: string })[];
  let inFlight: (OrderInFlight & BatchTicket)[];
  let blocks: QueueOrderInput["blocks"];
  try {
    const linear = await deps.linear();
    const home = await loadHome(deps);
    const read = await inTurns(live, async (ticket) => ({ ticket, issue: await linear.getIssue(ticket.id) }));
    tickets = read.map(({ ticket, issue }) => ({ id: ticket.id, key: ticket.key, title: issue?.title ?? ticket.title, text: issue ? textOf(issue) : "" }));

    // In flight: held by something else, a run going, a person to answer, a pull request to merge. The newest first.
    const ours = new Set(live.map((ticket) => ticket.id));
    const held = new Map(entries.filter((entry) => entry.released === undefined && !ours.has(entry.issueId)).map((entry) => [entry.key, entry]));
    const rows = new Map(home.tickets.map((row) => [row.key, row]));
    const keys = [
      ...home.tickets
        .filter((row) => row.status === "queued" || row.status === "agent_working" || row.status === "needs_you")
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .map((row) => row.key),
      ...held.keys(),
    ].filter((key, at, all) => all.indexOf(key) === at && !live.some((ticket) => ticket.key === key));
    const others = await inTurns(keys.slice(0, ORDER_LIMITS.inFlight), async (key) => ({ key, issue: await linear.getIssue(held.get(key)?.issueId ?? key) }));
    inFlight = others.flatMap(({ key, issue }) =>
      issue ? [{ id: issue.id, key, title: issue.title, url: issue.url, text: textOf(issue), stands: standsOf(rows.get(key), held.get(key)) }] : [],
    );

    // Linear's blocks among all of these: they hold by themselves already.
    const named = new Set([...tickets, ...inFlight].map((ticket) => ticket.key));
    const blockers = await inTurns([...tickets, ...inFlight], async (ticket) => ({ ticket, by: await linear.blockedBy(ticket.id) }));
    blocks = blockers.flatMap(({ ticket, by }) => by.filter((block) => named.has(block.identifier)).map((block) => ({ ticket: ticket.key, by: block.identifier })));
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(INPUT, `Linear could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "Linear" });
  }

  // Their repositories, read only: those their titles name; every one when any names none.
  const pinned = [...tickets, ...inFlight].map((ticket) => mapTitleToRepo(ticket.title)?.target.key ?? null);
  const repoKeys: RepoKey[] = tickets.some((ticket) => mapTitleToRepo(ticket.title) === null)
    ? repositories().map((target) => target.key)
    : [...new Set(pinned.filter((key): key is RepoKey => key !== null))];
  let access: Awaited<ReturnType<typeof readAccess>>;
  try {
    access = await readAccess(repoKeys, deps);
  } catch (error) {
    deps.recent.note(INPUT, `the repositories could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "GitHub" });
  }
  if (typeof access === "string") {
    // The check cannot go on: the Queue says why at once, instead of when the task gives up.
    await failCheck(deps, claims.batch, claims.runId, CHECK_WORDS.noRepos(access));
    return json(409, { error: access });
  }

  // What the input named, kept with the check: an answer may name only these.
  const given = { tickets: tickets.map((ticket) => ticket.id), inFlight: inFlight.map(({ id, key, title, url }) => ({ id, key, title, url })) };
  try {
    const written = await changeWaits(waitsWrites(deps)!, (list) => {
      const now = list.batches.find((each) => each.id === claims.batch);
      if (!isCurrent(now, claims.runId)) return null;
      now.check.given = given;
      return list;
    });
    if (written === null) return json(409, { error: "the order is no longer being worked out by this check" });
  } catch (error) {
    deps.recent.note(INPUT, `what the check is given could not be kept: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }

  const input: QueueOrderInput = {
    kind: "queue-order",
    batch: claims.batch,
    tickets: tickets.map(({ key, title, text }) => ({ key, title, text })),
    inFlight: inFlight.map(({ key, title, text, stands }) => ({ key, title, text, stands })),
    blocks,
    repos: access.repos,
    github: access.github,
  };
  return json(200, input);
}

async function orderResult({ claims, body, deps }: TaskCall<QueueOrderClaims>): Promise<HttpResponse> {
  // What Claude Code used is added up once, whatever becomes of the answer.
  await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: null });
  try {
    const applied = await applyOrder(deps, claims.batch, claims.runId, body);
    if (applied.outcome === "ignored") return json(200, { ok: true, ignored: true });
    return json(200, { ok: true });
  } catch (error) {
    // A failure the worker may try again: nothing of the answer was kept.
    deps.recent.note(RESULT, `the answer could not be used: ${safeReason(error)}`);
    return json(502, { error: "the answer could not be used" });
  }
}
