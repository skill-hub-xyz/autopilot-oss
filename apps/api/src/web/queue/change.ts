import { isRecord, type WaitChanged } from "@autopilot/core";
import type { BlockingIssue } from "@autopilot/connectors/linear";
import { safeReason } from "../../errors";
import { changeHeld, fateOfWaited, readHeld, removedWords, setAsideWords, writesOf, type HeldEntry, type HeldEntryBlocker } from "../../held";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { isTeamTicketKey } from "../../send";
import { moveStamp } from "../../stamp";
import { asBlocking, changeWaitsChecked, circleThrough, circleWords, entryIn, pruned, readWaitsRecord, type KeptWait, type TicketWaits } from "../../waits";
import { orderSettled } from "../../batch-record";

/**
 * POST /api/features/:key/waits: what a ticket that waits to start waits for, changed inside
 * Autopilot (waits.ts). One change a call: `add` or `remove` one of Autopilot's own waits,
 * `setAside` one of Linear's blocks ("Don't wait for it"), or `takeBack` a block set aside ("Wait
 * for it again"). Nothing is written to Linear.
 *
 * Only a ticket that is held: one that has started has nothing left to wait for. Refused, with
 * words, and nothing kept: a wait on itself; on a ticket Linear does not have, or not the team's;
 * one that would close a circle through Autopilot's waits, Linear's blocks or both (the circle is
 * named); a block Linear does not have.
 *
 * The waits' record is written first; then the held ticket's record, so the screens show the
 * change at once: a wait added that holds it is among what it waits for (a ticket waiting its turn
 * is held again), and one taken off holds no more. Its words wait in the record, and the next tick
 * lets the ticket go with them, by the one way held tickets are let go (letGoHeld), when nothing
 * else holds it. The answer says when that is so (`letGo`).
 */

type Change = { kind: "add" | "remove" | "setAside" | "takeBack"; on: string };

function changeIn(body: unknown, team: string): Change | null {
  if (!isRecord(body)) return null;
  const kinds = (["add", "remove", "setAside", "takeBack"] as const).filter((kind) => body[kind] !== undefined);
  if (kinds.length !== 1) return null;
  const kind = kinds[0]!;
  const on = body[kind];
  return isTeamTicketKey(on, team) ? { kind, on } : null;
}

/** Refusals, by word: the web app says each in its own words. */
const NOT_WAITING = "not waiting";
const BEING_ORDERED = "being ordered";

export async function changeTicketWaits(key: string, body: unknown, login: string, deps: Deps): Promise<HttpResponse> {
  const where = `POST /api/features/${key}/waits`;
  const change = changeIn(body, deps.env.teamKey);
  if (change === null) return json(400, { error: "say add, remove, setAside or takeBack, with one of the team's tickets" });
  const writes = writesOf(deps);
  if (!writes) return json(409, { error: "Autopilot keeps no waits without its bucket" });
  if (change.on === key) return json(400, { error: "itself" });

  // Only a ticket that waits to start: readHeld never fails, and a record it cannot read holds none.
  const heldNow = (await readHeld(deps)).filter((each) => each.released === undefined);
  const entry: HeldEntry | undefined = heldNow.find((each) => each.key === key);
  if (!entry) return json(409, { error: NOT_WAITING });
  const ticket = { id: entry.issueId, key: entry.key };

  // What Linear says of the ticket named, and what blocks this one there.
  let other: BlockingIssue | null;
  let blocks: BlockingIssue[];
  let kept: TicketWaits[];
  try {
    const linear = await deps.linear();
    const [issue, blocked, record] = await Promise.all([linear.getIssue(change.on), linear.blockedBy(ticket.id), readWaitsRecord(deps)]);
    other = issue && issue.identifier === change.on && issue.teamKey === deps.env.teamKey ? asBlocking(issue) : null;
    blocks = blocked;
    kept = record.tickets;
    // Held for its batch while Autopilot works out their order: its waits are Autopilot's to find first.
    if (entry.batch !== undefined && !orderSettled(record.batches.find((batch) => batch.id === entry.batch))) return json(409, { error: BEING_ORDERED });
  } catch (error) {
    deps.recent.note(where, `what ${key} waits for could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "Linear" });
  }
  if (other === null) return json(404, { error: "no such ticket" });
  const target = other;
  const mine = kept.find((each) => each.issueId === ticket.id);
  const inLinear = blocks.some((block) => block.id === target.id);
  const ownWait = mine?.waits.some((wait) => wait.id === target.id) === true;
  const asideNow = mine?.asides.some((wait) => wait.id === target.id) === true;
  const now = new Date(deps.now()).toISOString();
  const said: KeptWait = { id: target.id, key: target.identifier, title: target.title, url: target.url, by: login, at: now };
  // What Linear said of each ticket a look for a circle read: the look again at the write reads it here.
  const looked = new Map<string, BlockingIssue[]>();

  switch (change.kind) {
    case "add":
      if (ownWait) return json(200, { ok: true } satisfies WaitChanged);
      try {
        const circle = await circleThrough(deps, ticket, { id: target.id, key: target.identifier }, kept, looked);
        if (circle) return json(409, { error: `circle: ${circleWords(circle)}` });
      } catch (error) {
        deps.recent.note(where, `a circle could not be looked for: ${safeReason(error)}`);
        return json(502, { error: "upstream", connector: "Linear" });
      }
      break;
    case "remove":
      if (!ownWait) return json(409, { error: inLinear && !asideNow ? "linear" : "no such wait" });
      break;
    case "setAside":
      if (ownWait) return json(409, { error: "autopilot" });
      if (!inLinear) return json(409, { error: "not in linear" });
      if (asideNow) return json(200, { ok: true } satisfies WaitChanged);
      break;
    case "takeBack":
      if (!asideNow) return json(200, { ok: true } satisfies WaitChanged);
      break;
  }

  // The waits' record first: it is what holds the ticket from the next look on. Another ticket's
  // waits go by age only once it is no longer held: the held record was read above (it found this one).
  const heldIds = new Set([ticket.id, ...heldNow.map((each) => each.issueId)]);
  // A wait added is looked at again on the very record it is written to: one added meanwhile, by
  // another person or another copy of the function, may close a circle with it.
  const again = async (tickets: readonly TicketWaits[]): Promise<string[] | "unread" | null> => {
    if (change.kind !== "add") return null;
    return await circleThrough(deps, ticket, { id: target.id, key: target.identifier }, tickets, looked).catch((error: unknown) => {
      deps.recent.note(where, `a circle could not be looked for: ${safeReason(error)}`);
      return "unread" as const;
    });
  };
  try {
    const written = await changeWaitsChecked(writes, again, (list) => {
      const next = pruned(list, heldIds, deps.now());
      const own = entryIn(next, ticket);
      if (change.kind === "add") {
        own.waits = [...own.waits.filter((wait) => wait.id !== target.id), said];
        own.asides = own.asides.filter((wait) => wait.id !== target.id);
      } else if (change.kind === "remove") {
        own.waits = own.waits.filter((wait) => wait.id !== target.id);
      } else if (change.kind === "setAside") {
        own.asides = [...own.asides.filter((wait) => wait.id !== target.id), said];
      } else {
        own.asides = own.asides.filter((wait) => wait.id !== target.id);
      }
      return pruned(next, heldIds, deps.now());
    });
    if ("refused" in written) {
      return written.refused === "unread" ? json(502, { error: "upstream", connector: "Linear" }) : json(409, { error: `circle: ${circleWords(written.refused)}` });
    }
    if (written.written === null) return json(409, { error: "another change of the waits is under way" });
  } catch (error) {
    deps.recent.note(where, `the waits could not be kept: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }

  // Whether the ticket named holds this one now: a wait added, or a block taken back.
  const holds = change.kind === "add" || (change.kind === "takeBack" && inLinear);
  const fate = holds
    ? await fateOfWaited({ id: target.id, linear: target }, deps).catch((): { holds: true; waits: "merge" } => ({ holds: true, waits: "merge" }))
    : null;
  // Taken off: still held by Linear's block on the same ticket when that is not set aside.
  const stillLinear = change.kind === "remove" && inLinear && !asideNow;
  const off = change.kind === "remove" ? removedWords(login, target.identifier) : change.kind === "setAside" ? setAsideWords(login, target.identifier) : null;

  let letGo = false;
  try {
    await changeHeld(writes, (list) => {
      const there = list.tickets.find((each) => each.issueId === ticket.id && each.released === undefined);
      if (!there) return null;
      const at = there.blockers.findIndex((blocker) => blocker.id === target.id);
      if (fate?.holds) {
        const blocker: HeldEntryBlocker = {
          id: target.id,
          key: target.identifier,
          title: target.title,
          url: target.url,
          waits: fate.waits,
          from: change.kind === "add" ? { where: "autopilot", by: login, at: now } : { where: "linear" },
        };
        if (at === -1) there.blockers.push(blocker);
        else there.blockers[at] = blocker;
        // Waiting its turn: held again, by this wait.
        if (there.turn !== null) {
          there.turn = null;
          delete there.token;
          delete there.cleared;
          delete there.clearedBy;
        }
      } else if (off !== null && at !== -1) {
        const blocker = there.blockers[at]!;
        if (stillLinear) there.blockers[at] = { id: blocker.id, key: blocker.key, title: blocker.title, url: blocker.url, waits: blocker.waits, from: { where: "linear" } };
        else there.blockers[at] = { ...blocker, off };
      }
      // Looked at in the next tick: it confirms what holds it, or lets it go.
      there.due = true;
      letGo = there.turn === null && there.blockers.every((blocker) => blocker.off !== undefined);
      return list;
    });
  } catch (error) {
    // The waits are kept: the next look at the ticket, within five minutes, reads them.
    deps.recent.note(where, `the held ticket's record could not be changed: ${safeReason(error)}`);
  }
  await moveStamp(deps);
  deps.recent.note(where, `${login}: ${key} ${WORDS[change.kind]} ${change.on}`);
  return json(200, { ok: true, ...(letGo ? { letGo: true as const } : {}) } satisfies WaitChanged);
}

const WORDS: Record<Change["kind"], string> = {
  add: "starts after",
  remove: "no longer waits for",
  setAside: "does not wait for Linear's block by",
  takeBack: "waits again for Linear's block by",
};

