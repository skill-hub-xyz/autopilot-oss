import { repositories, TRIGGER_LABEL, bindingsRefusal, canStart, isRecord, judge, mapTitleToRepo, repoFullName, type ClaudeChoice, type Role } from "@autopilot/core";
import { isDefaultPick, keepsPicks, pickIn, pickSlot, type PickSlot } from "./claude-choice";
import { safeReason } from "./errors";
import { json, type HttpResponse } from "./http";
import type { Deps } from "./ports";
import { skillsFor } from "./skill-settings";
import { readPause } from "./store";
import { runLimit } from "./web/settings/runs-at-once";
import { UpstreamError } from "./home";
import { assigneeOfTicket, doorView, forgetSentPick, refuseFor, takeTicket } from "./web/team/mine";
import { afterIn, asBlocking, changeWaitsChecked, circleThrough, circleWords, entryIn, pruned, readWaits, waitsWrites, type KeptWait, type TicketWaits } from "./waits";
import type { BlockingIssue } from "@autopilot/connectors/linear";
import { BATCH_ID } from "@autopilot/core";
import { batchForSend, joinBatch, leaveBatch } from "./batches";
import type { Batch } from "./batch-record";
import { holdForBatch, readHeldOrThrow, unholdForBatch } from "./held";

/** Who sends a ticket: their account and their role. */
export type Taker = { id: number; login: string; role: Role };

/**
 * Home's Send button and the Send sheet: it puts the autopilot label on a ticket, as a person
 * would in Linear. Linear then tells the webhook, and the run starts as it always does. Nothing
 * else happens here, so a ticket sent from Home and one labelled in Linear take the same path.
 * It refuses a ticket a session cannot take, as Home's backlog judges it (see canStart): one a
 * person has in progress, one split into parts, infrastructure. A ticket that only lacks
 * details goes: Claude asks for them on the session page. And it refuses when the run could
 * not start now: while Autopilot is paused, or with every agent slot in use, when Settings
 * limits how many runs go at once.
 *
 * The send may pick the model and effort the ticket's runs use (`model`, `effort`), and one
 * of the repository's skills for them to load first (`skill`). They are kept before the label
 * goes on, so the run the label starts finds them. Left out, the default, and Claude decides
 * on a skill. A deployment without a bucket has nowhere to keep a pick: only the default is sent.
 * Two sends of one ticket at the same moment: one wins and keeps its pick (pickSlot), and the
 * other waits for it to end (SEND_WAIT_MS, at most SEND_WAITS times), then goes on as any send:
 * the ticket has the label (answered as sent already, now that it is), or it puts the label on
 * itself. A hold that outlasts the wait is refused, to be tried again in a moment: a send is
 * never answered "sent" on another's word, as the other may still fail.
 *
 * The send may name tickets it is to start after (`after`, Start after: waits.ts). They are kept
 * first, with who sent it and when, in place of any it had, and then the label goes on as for any
 * send: the start finds them, and holds the ticket until each has merged (held.ts), or starts it
 * at once when each has. Refused before anything is kept: a ticket of them that Linear does not
 * have or is not the team's, the ticket itself, and one that would close a circle. With waits, a
 * send is not refused for every agent slot being in use: the ticket waits in the Queue, and once
 * let go waits its turn as a held ticket does. A send without waits drops any it had kept from
 * before, so it starts now, as it says.
 *
 * The send may name a batch (`batch`): one of several tickets sent with "Let Autopilot decide"
 * (batches.ts), made by the same person for this ticket. It names nothing to start after. Its
 * ticket is held for the batch (held.ts), then put in it, and only then does the label go on: no
 * run of it starts until the batch's order is known. Not refused for every agent slot being in use.
 * A send whose batch cannot be read, or whose hold or place in it cannot be written, does not go
 * out: nothing is changed in Linear. A label call that fails is not taken for a no: see below.
 */

/** Why a pick is refused where there is nowhere to keep it: the Send sheet shows it as it is. */
export const NOWHERE_TO_KEEP =
  "This Autopilot has no bucket to keep a pick in, so a ticket can only be sent with the default model and effort.";

/** Every agent slot is in use: the answer names how many run, and the limit. */
export const BUSY = "busy";

/** A session cannot take the ticket: the answer gives the backlog's reason, such as "Infrastructure work". */
export const CANNOT_START = "the ticket cannot start";

/** How long a send waits before it looks again at another send's hold on the ticket. */
export const SEND_WAIT_MS = 500;
/** How many times it waits: a few seconds, well inside the function's minute. A send takes a second or two. */
export const SEND_WAITS = 10;

/** Another send of the ticket holds it, and did not end within the wait: try again in a moment. */
export const SENDING_ELSEWHERE = "another send of the ticket is under way";

/** The kinds of state a ticket is over in. Linear has a kind of its own for duplicates. */
export const CLOSED: readonly string[] = ["completed", "canceled", "duplicate"];

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a text is the key of one of the team's tickets, such as ENG-123. */
export function isTeamTicketKey(key: unknown, team: string): key is string {
  return typeof key === "string" && new RegExp(`^${escaped(team)}-[1-9]\\d{0,6}$`).test(key);
}

/** Whether a ticket carries the autopilot label: it is with Autopilot. */
export const hasTriggerLabel = (names: readonly string[]) =>
  names.some((name) => name.trim().toLowerCase() === TRIGGER_LABEL);

/**
 * Why a session cannot take the ticket as Linear has it now, or null when it can: the
 * backlog's rules, as Home and the Send sheet judge the ticket. Figma's state is left out, as
 * it only ever asks for input, and a ticket that needs input starts. Saving a draft judges a
 * ticket it made earlier by this too, so the two refuse the same tickets.
 */
export function whyNotStart(ticket: {
  title: string;
  description: string;
  stateType?: string;
  children?: number;
}): string | null {
  const judged = judge({
    title: ticket.title,
    description: ticket.description,
    stateType: ticket.stateType ?? "",
    children: ticket.children ?? 0,
  });
  return canStart(judged) ? null : judged.reason;
}

/**
 * `body` is the request's body, read as JSON. `who` pressed the button: a member may send only
 * their own ticket or one that is nobody's (web/team/mine.ts, refuseFor), and an unassigned one is
 * assigned to them in Linear before the label goes on (Team, step 2).
 */
export async function sendTicket(body: unknown, who: Taker, deps: Deps): Promise<HttpResponse> {
  const login = who.login;
  const team = deps.env.teamKey;
  const key = isRecord(body) ? body.ticket : undefined;
  if (!isTeamTicketKey(key, team)) {
    return json(400, { error: "name one of the team's tickets" });
  }
  const pick = pickIn(body);
  if (pick === null) return json(400, { error: "pick one of the models and effort levels" });
  const after = afterIn(body, (each): each is string => isTeamTicketKey(each, team));
  if (after === null) return json(400, { error: "name at most 20 of the team's tickets to start after" });
  if (after.includes(key)) return json(400, { error: "itself" });
  if (after.length > 0 && !waitsWrites(deps)) return json(400, { error: "Autopilot keeps no waits without its bucket" });
  const batch = isRecord(body) ? body.batch : undefined;
  if (batch !== undefined && (typeof batch !== "string" || !BATCH_ID.test(batch))) return json(400, { error: "name a batch by its id" });
  if (batch !== undefined && after.length > 0) return json(400, { error: "a ticket of a batch names nothing to start after" });
  if (batch !== undefined && !waitsWrites(deps)) return json(409, { error: "Autopilot keeps no batches without its bucket" });
  if (!keepsPicks(deps) && !isDefaultPick(pick)) return json(400, { error: NOWHERE_TO_KEEP });

  // While Autopilot is paused the label would start nothing, and the ticket would say so.
  // Better to say it here, before anything is changed in Linear.
  try {
    if ((await readPause(deps.ui.store)).paused) return json(409, { error: "Autopilot is paused" });
  } catch (error) {
    deps.recent.note("POST /api/send", `the pause switch could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }

  // Another send of the ticket that holds it, or kept its pick first, is waited on, and this
  // send goes on from what the ticket is then.
  for (let waits = 0; ; waits++) {
    const answer = await sendOnce(key, pick, after, who, deps, batch);
    if (answer !== HELD) return answer;
    if (waits >= SEND_WAITS) return json(409, { error: SENDING_ELSEWHERE });
    await deps.sleep(SEND_WAIT_MS);
  }
}

/** Another send of the ticket holds it now. */
const HELD = Symbol("held");

/** One go at the send, from the pick's read: HELD when another send of the ticket holds it. */
async function sendOnce(key: string, pick: ClaudeChoice, after: readonly string[], who: Taker, deps: Deps, batchId?: string): Promise<HttpResponse | typeof HELD> {
  const team = deps.env.teamKey;
  const login = who.login;
  // Read before the ticket is: see pickSlot.
  let slot: PickSlot;
  try {
    slot = await pickSlot(deps, key);
  } catch (error) {
    deps.recent.note("POST /api/send", `the model picked for ${key} could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (slot.held) return HELD;

  let linear: Awaited<ReturnType<Deps["linear"]>>;
  let issue: Awaited<ReturnType<typeof linear.getIssue>>;
  try {
    linear = await deps.linear();
    issue = await linear.getIssue(key);
  } catch (error) {
    deps.recent.note("POST /api/send", `Linear failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "Linear" });
  }
  if (!issue || issue.teamKey !== team) return json(404, { error: "no such ticket" });
  // Another person's ticket, by the one rule as the door and the lists read it (web/team/mine.ts):
  // a member is told whose it is, and nothing is changed. Asked when the read left it out.
  if (who.role !== "admin") {
    let refused: HttpResponse | null;
    try {
      const assignee = issue.assignee !== undefined ? issue.assignee : await assigneeOfTicket(deps, issue.identifier);
      refused = await refuseFor(deps, await doorView(deps, who), issue.identifier, assignee);
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      deps.recent.note("POST /api/send", `whose ${key} is could not be read: ${safeReason(error.cause)}`);
      return json(502, { error: "upstream", connector: error.connector });
    }
    if (refused) return refused;
  }
  if (CLOSED.includes(issue.stateType ?? "")) {
    return json(409, { error: "the ticket is closed" });
  }
  if (hasTriggerLabel(issue.labels.map((label) => label.name))) {
    return json(200, { ok: true, already: true });
  }
  const reason = whyNotStart(issue);
  if (reason !== null) return json(409, { error: CANNOT_START, reason });

  // The judge is never the author: the pick is the author, against each repository's reviewers
  // the ticket may go to (the one its title pins, or any of them). Refused with the rule's sentence.
  const pinned = mapTitleToRepo(issue.title);
  // An imported skill's name is the outside world's word: the note below says only that one was picked.
  let imported = false;
  for (const target of pinned ? [pinned.target] : repositories()) {
    const settings = await skillsFor(deps, repoFullName(target));
    if (pick.skill !== undefined && (settings.imported ?? []).includes(pick.skill)) imported = true;
    const refused = bindingsRefusal({ ...settings.bindings, author: { model: pick.model, effort: pick.effort } }, settings.sameKindAllowed);
    if (refused !== null) return json(400, { error: refused });
  }

  // What it starts after: each of the team's tickets, and none that waits for it already.
  const waits = await waitsFor(issue, after, login, deps);
  if ("refused" in waits) return waits.refused;

  // The batch it is sent into: there, still sending, the sender's own, and naming it.
  let batch: Batch | null = null;
  if (batchId !== undefined) {
    try {
      const found = await batchForSend(deps, batchId, issue.identifier, login);
      if ("error" in found) return json(found.status, { error: found.error });
      batch = found;
    } catch (error) {
      deps.recent.note("POST /api/send", `the batch ${key} is sent into could not be read: ${safeReason(error)}`);
      return json(502, { error: "upstream", connector: "AWS" });
    }
  }

  // With every agent slot in use the run would not start: it would only say so on the
  // ticket. Better to say it here, and leave the ticket as it is. One that waits in the Queue
  // (with waits, or in a batch) waits its turn there instead.
  if (after.length === 0 && batch === null) {
    let running: number;
    try {
      running = await deps.launcher.countRunning();
    } catch (error) {
      deps.recent.note("POST /api/send", `ECS did not count the runs: ${safeReason(error)}`);
      return json(502, { error: "upstream", connector: "AWS" });
    }
    const limit = await runLimit(deps, "POST /api/send");
    if (limit !== null && running >= limit) return json(409, { error: BUSY, running, limit });
  }

  let held: Awaited<ReturnType<PickSlot["keep"]>>;
  try {
    held = await slot.keep(pick, login);
  } catch (error) {
    deps.recent.note("POST /api/send", `the model picked for ${key} could not be kept: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  // Another send of the ticket kept its pick first: it holds the ticket now, and is waited on.
  if (held === null) return HELD;

  let labelled = false;
  let labelling = false;
  try {
    // An unassigned ticket is the sender's from now on: assigned to them first, so the run that
    // the label starts is theirs (web/team/mine.ts).
    await takeTicket(deps, who, issue);
    if (batch !== null) {
      // Held for the batch, then in it, before the label: the start the label makes finds the hold.
      const refused = await intoBatch(batch, issue, login, deps);
      if (refused !== null) return refused;
    } else {
      // The waits before the label: the start the label makes finds them.
      const refused = await keepWaits(issue, waits, deps);
      if (refused !== null) return refused;
    }
    labelling = true;
    if (!(await linear.addLabel(issue.id, team, TRIGGER_LABEL))) {
      deps.recent.note("POST /api/send", `refused ${key}: no ${TRIGGER_LABEL} label in ${team}`);
      if (batch !== null) await outOfBatch(batch.id, issue.id, deps);
      return json(409, { error: `the team has no ${TRIGGER_LABEL} label` });
    }
    labelled = true;
  } catch (error) {
    deps.recent.note("POST /api/send", `Linear failed: ${safeReason(error)}`);
    if (batch !== null) {
      // A label call that failed may have gone through all the same (its answer lost, a timeout):
      // Linear is asked. On, it is sent. Off, it is not: out of the batch, and not held for it. Not
      // known, its hold and its place stay, so a start the label makes waits for the order; once the
      // order is known, the tick's look at the ticket lets it go in its turn, or drops a hold with
      // no label (held.ts, letGoHeld).
      const on = labelling ? await labelOn(linear, issue.id) : false;
      if (on === true) labelled = true;
      else if (on === false) await outOfBatch(batch.id, issue.id, deps);
      else deps.recent.note("POST /api/send", `whether ${key} has the label is not known: it stays held for batch ${batch.id}`);
    }
    if (!labelled) return json(502, { error: "upstream", connector: "Linear" });
  } finally {
    // Marked as sent when the label went on: with nobody to assign it to (a person with no Linear
    // account linked), the ticket is its sender's from now on, before its first run starts.
    await held.letGo(labelled);
  }

  // The next look at Home shows the ticket with Autopilot, and the door reads who sent it again.
  deps.webMemory.home = undefined;
  forgetSentPick(deps, key);
  deps.recent.note(
    "POST /api/send",
    `${login} sent ${key}, on ${pick.model} at ${pick.effort} effort${pick.skill ? (imported ? ", with an imported skill" : `, with the skill ${pick.skill}`) : ""}${after.length > 0 ? `, to start after ${after.join(", ")}` : ""}${batch !== null ? `, into batch ${batch.id}` : ""}`,
  );
  return json(200, { ok: true, ...(after.length > 0 ? { waits: after } : {}), ...(batch !== null ? { batch: batch.id } : {}) });
}

/**
 * Holds a ticket for its batch, then puts it in the batch: null when both are written. Otherwise
 * the refusal, with neither left behind, and the Send does not go out.
 */
async function intoBatch(batch: Batch, issue: { id: string; identifier: string; title: string; url: string }, login: string, deps: Deps): Promise<HttpResponse | null> {
  if (!(await holdForBatch(deps, issue, { kind: "start", baseUrl: batch.baseUrl }, batch.id))) return json(502, { error: "upstream", connector: "AWS" });
  try {
    const refused = await joinBatch(deps, batch.id, { id: issue.id, key: issue.identifier, title: issue.title, url: issue.url }, login);
    if (refused === null) return null;
    await unholdForBatch(deps, issue.id, batch.id);
    return json(refused.status, { error: refused.error });
  } catch (error) {
    deps.recent.note("POST /api/send", `${issue.identifier} could not be put in batch ${batch.id}: ${safeReason(error)}`);
    await unholdForBatch(deps, issue.id, batch.id);
    return json(502, { error: "upstream", connector: "AWS" });
  }
}

/** Whether the ticket has the label, as Linear has it now. Null when Linear does not say. */
async function labelOn(linear: Awaited<ReturnType<Deps["linear"]>>, issueId: string): Promise<boolean | null> {
  try {
    const now = await linear.getIssue(issueId);
    return now !== null && hasTriggerLabel(now.labels.map((label) => label.name));
  } catch {
    return null;
  }
}

/** A ticket whose label did not go on after all: out of its batch, and no longer held for it. Never throws. */
async function outOfBatch(batchId: string, issueId: string, deps: Deps): Promise<void> {
  await unholdForBatch(deps, issueId, batchId);
  await leaveBatch(deps, batchId, issueId);
}

/** The waits a send keeps, and what Linear said of each ticket the look for a circle read. */
type SentWaits = { kept: KeptWait[]; looked: Map<string, BlockingIssue[]> };

/**
 * The waits a send keeps for its ticket, read and checked: each of the team's tickets, and none
 * that waits for this one already, through Autopilot's waits and Linear's blocks. Or the refusal.
 */
async function waitsFor(
  issue: { id: string; identifier: string },
  after: readonly string[],
  login: string,
  deps: Deps,
): Promise<SentWaits | { refused: HttpResponse }> {
  const looked = new Map<string, BlockingIssue[]>();
  if (after.length === 0) return { kept: [], looked };
  const at = new Date(deps.now()).toISOString();
  try {
    const linear = await deps.linear();
    const found = await Promise.all(after.map(async (key) => ({ key, issue: await linear.getIssue(key) })));
    const missing = found.find((one) => !one.issue || one.issue.identifier !== one.key || one.issue.teamKey !== deps.env.teamKey);
    if (missing) return { refused: json(404, { error: "no such ticket to start after", ticket: missing.key }) };
    const kept = await readWaits(deps);
    const waits = found.map(({ issue: other }) => {
      const blocking = asBlocking(other!);
      return { id: blocking.id, key: blocking.identifier, title: blocking.title, url: blocking.url, by: login, at };
    });
    for (const wait of waits) {
      const circle = await circleThrough(deps, { id: issue.id, key: issue.identifier }, wait, kept, looked);
      if (circle) return { refused: json(409, { error: `circle: ${circleWords(circle)}` }) };
    }
    return { kept: waits, looked };
  } catch (error) {
    deps.recent.note("POST /api/send", `what ${issue.identifier} is to start after could not be read: ${safeReason(error)}`);
    return { refused: json(502, { error: "upstream", connector: "Linear" }) };
  }
}

/**
 * Keeps what a sent ticket starts after, in place of any waits it had: none drops them. Null when
 * kept, or when there was nothing to keep or drop; the refusal otherwise. Without the bucket there
 * is nothing to drop. Each wait is looked at again on the very record it is written to: one kept
 * meanwhile, by another send or a person in the Queue, may close a circle with it.
 */
async function keepWaits(issue: { id: string; identifier: string }, sent: SentWaits, deps: Deps): Promise<HttpResponse | null> {
  const waits = sent.kept;
  // A send without waits goes as it always did: only one with waits needs them kept.
  const failed = waits.length === 0 ? null : json(502, { error: "upstream", connector: "AWS" });
  const writes = waitsWrites(deps);
  if (!writes) return failed;
  const again = async (tickets: readonly TicketWaits[]): Promise<string[] | "unread" | null> => {
    try {
      for (const wait of waits) {
        const circle = await circleThrough(deps, { id: issue.id, key: issue.identifier }, wait, tickets, sent.looked);
        if (circle) return circle;
      }
      return null;
    } catch (error) {
      deps.recent.note("POST /api/send", `what ${issue.identifier} is to start after could not be read: ${safeReason(error)}`);
      return "unread";
    }
  };
  try {
    if (waits.length === 0 && !(await readWaits(deps)).some((each) => each.issueId === issue.id && each.waits.length > 0)) return null;
    // Another ticket's waits go by age only once it is no longer held: unknown, none go.
    const held = await readHeldOrThrow(deps).then(
      (entries) => new Set([issue.id, ...entries.filter((entry) => entry.released === undefined).map((entry) => entry.issueId)]),
      () => null,
    );
    const written = await changeWaitsChecked(writes, again, (list) => {
      const own = entryIn(list, { id: issue.id, key: issue.identifier });
      own.waits = [...waits];
      return pruned(list, held, deps.now());
    });
    if ("refused" in written) {
      return written.refused === "unread" ? json(502, { error: "upstream", connector: "Linear" }) : json(409, { error: `circle: ${circleWords(written.refused)}` });
    }
    return written.written !== null ? null : failed;
  } catch (error) {
    deps.recent.note("POST /api/send", `what ${issue.identifier} starts after could not be kept: ${safeReason(error)}`);
    return failed;
  }
}
