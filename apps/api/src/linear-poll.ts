import { createHash } from "node:crypto";
import { TRIGGER_LABEL, isRecord } from "@autopilot/core";
import { safeReason } from "./errors";
import { NOTE_MARKER } from "./messages";
import type { Deps } from "./ports";

/**
 * Linear without a public address: when no Linear webhook is set up (no signing secret saved), the
 * tick looks each minute at the team's tickets that carry the Autopilot label, and a ticket that
 * carries it now and did not the minute before is started, as the webhook's event of the label
 * being added starts it. When the webhook is set up, it brings every change and nothing is polled.
 *
 * What was seen is kept in the bucket (POLL_KEY), written with a conditional write before any job is
 * handed over: of two copies that look at the same moment, the one whose write is turned down leaves
 * the ticket to the other. A ticket's delivery id comes from its id and when it was first seen
 * labelled, so a job handed over twice (two copies that wrote the same record) is the same
 * delivery, and starts one run (start.ts).
 *
 * A ticket newly seen is written in the same write as waiting to be handed over (`handing`), and
 * taken off once its start job is: a look that stops in between (the API stopped, or the hand-over
 * failed) leaves it there, and the next look hands it over again, as the same delivery. So no
 * ticket is ever seen whose start was not handed over.
 *
 * The first look records what is labelled already, and starts nothing: a ticket labelled before
 * Autopilot could read Linear is not taken for one labelled just now. A ticket whose label is taken
 * off is forgotten, so putting it back starts it again, as with the webhook. The board lists the
 * newest POLL_TICKETS labelled tickets; while it is full, nothing is forgotten, since a ticket
 * missing from it may only be older.
 */

export const POLL_KEY = "config/linear-poll.json";
/** The labelled tickets looked at each minute, the most recently changed first. */
export const POLL_TICKETS = 50;
/** The most tickets the record keeps. */
const MAX_SEEN = 2_000;

/** A ticket seen newly labelled: Linear's id, its key, and when it was first seen labelled (ISO 8601). */
interface Fresh {
  id: string;
  key: string;
  since: string;
}

interface PollRecord {
  v: 1;
  /** The team the tickets are of: a record of another team is started again. */
  team: string;
  /** Each labelled ticket by Linear's id, with when it was first seen labelled (ISO 8601). */
  seen: Record<string, string>;
  /** The tickets seen newly labelled whose start job is not handed over yet. Left out when none, and by a record from before 2026-12-22. */
  handing?: Fresh[];
}

function readRecord(value: unknown, team: string): PollRecord | null {
  if (!isRecord(value) || value.v !== 1 || value.team !== team || !isRecord(value.seen)) return null;
  const seen: Record<string, string> = {};
  for (const [id, at] of Object.entries(value.seen)) if (typeof at === "string") seen[id] = at;
  const handing = (Array.isArray(value.handing) ? value.handing : []).filter(
    (one): one is Fresh => isRecord(one) && typeof one.id === "string" && typeof one.key === "string" && typeof one.since === "string" && !Number.isNaN(Date.parse(one.since)),
  );
  return { v: 1, team, seen, ...(handing.length > 0 ? { handing: handing.map(({ id, key, since }) => ({ id, key, since })) } : {}) };
}

const OVER = new Set(["completed", "canceled"]);

/** The tick's look at Linear. Never fails: what it did, for the tick's outcome, or "". */
export async function pollLinear(deps: Deps): Promise<string> {
  const team = deps.env.teamKey;
  const objects = deps.ui.ops.writes;
  if (!team || !objects) return "";
  let secrets;
  try {
    secrets = await deps.secrets();
  } catch {
    // The control secret is not complete yet: there is nothing to look with.
    return "";
  }
  if (secrets.linearWebhookSecret || !secrets.linearApiKey) return "";
  const baseUrl = deps.publicBaseUrl ?? deps.webMemory.callbackBase;
  if (!baseUrl) return "";
  try {
    const board = await (await deps.linear()).board({ teamKey: team, label: TRIGGER_LABEL, marker: NOTE_MARKER, tickets: POLL_TICKETS, notes: 0 });
    const read = await objects.getJsonTagged(POLL_KEY);
    const before = read === null ? null : readRecord(read.value, team);
    const now = deps.now();
    const at = new Date(now).toISOString();
    const seen: Record<string, string> = {};
    const fresh: Fresh[] = [];
    for (const issue of board) {
      const known = before?.seen[issue.id];
      seen[issue.id] = known ?? at;
      if (before !== null && known === undefined && !OVER.has(issue.stateType)) fresh.push({ id: issue.id, key: issue.identifier, since: at });
    }
    // A full board may leave out older labelled tickets: they are kept, not forgotten.
    if (before !== null && board.length >= POLL_TICKETS) {
      for (const [id, since] of Object.entries(before.seen)) seen[id] ??= since;
    }
    const kept = Object.entries(seen)
      .sort((a, b) => b[1].localeCompare(a[1]))
      .slice(0, MAX_SEEN);
    const seenNow = Object.fromEntries(kept);
    // What a look before this one did not hand over, while the ticket is still seen labelled since
    // the same moment; then what is new. Each is the same delivery however often it is handed over.
    const handing = [...(before?.handing ?? []).filter((ticket) => seenNow[ticket.id] === ticket.since), ...fresh];
    const record = (waiting: readonly Fresh[]): PollRecord => ({ v: 1, team, seen: seenNow, ...(waiting.length > 0 ? { handing: [...waiting] } : {}) });
    const unchanged = before !== null && JSON.stringify(before.seen) === JSON.stringify(seenNow) && handing.length === 0 && before.handing === undefined;
    if (unchanged) return "";
    const written = await objects.putJsonIf(POLL_KEY, record(handing), read === null ? { ifNoneMatch: "*" } : { ifMatch: read.etag });
    // Another copy looked at the same moment, and hands over what it found.
    if (written === null) return "";
    const handed: Fresh[] = [];
    for (const ticket of handing) {
      const deliveryId = createHash("sha256").update(`linear-poll\n${ticket.id}\n${ticket.since}`).digest("hex");
      try {
        // When it was first seen, as it was the first time: the same delivery asks for the very same run.
        await deps.enqueue({ kind: "start", candidate: { issueId: ticket.id, action: "update", previousLabelIds: [] }, deliveryId, baseUrl, receivedAt: Date.parse(ticket.since) });
      } catch (error) {
        deps.recent.note("Linear poll", `${ticket.key} could not be handed to the start job yet, handed over again in a minute: ${safeReason(error)}`);
        continue;
      }
      handed.push(ticket);
      deps.recent.note("Linear poll", `${ticket.key} carries the label now: handed to the start job`);
    }
    // Taken off once handed over. A copy that looked since holds them in its own write, and hands
    // them over again: the same deliveries, which start nothing more.
    if (handed.length > 0) {
      await objects.putJsonIf(POLL_KEY, record(handing.filter((ticket) => !handed.includes(ticket))), { ifMatch: written }).catch((error: unknown) => {
        deps.recent.note("Linear poll", `what was handed over could not be noted, handed over again in a minute: ${safeReason(error)}`);
      });
    }
    if (before === null) return `Linear looked at: ${board.length} labelled ticket(s) already there, none started`;
    return handed.length === 0 ? "" : `Linear looked at: ${handed.map((ticket) => ticket.key).join(", ")} handed to the start job`;
  } catch (error) {
    deps.recent.note("Linear poll", `failed: ${safeReason(error)}`);
    return "";
  }
}
