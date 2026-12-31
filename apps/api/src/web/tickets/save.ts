import {
  RUN_ID,
  TRIGGER_LABEL,
  canStart,
  draftText,
  isRecord,
  judgeDraft,
  mapTitleToRepo,
  redact,
  repoByKey,
  type DraftFields,
  type DraftRepo,
  type RepoKey,
  titleFor,
} from "@autopilot/core";
import {
  createOnce,
  fixedTicketId,
  type LinearTicket,
  type MadeTicket,
  type NewTicket,
} from "@autopilot/connectors/linear-write";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { readPause } from "../../store";
import { CANNOT_START, CLOSED, hasTriggerLabel, isTeamTicketKey, whyNotStart } from "../../send";
import type { WebCall } from "../route";
import { runLimit } from "../settings/runs-at-once";
import type { DraftObjects, LinearTickets } from "./port";
import {
  DRAFT_BUSY,
  DraftBusy,
  NO_BUCKET,
  changeDraft,
  createdOf,
  readDraft,
  readDraftFields,
  type ChangedDraft,
  type DraftRecord,
  type SavedDraft,
  type SavedTicket,
} from "./record";
import { linkedLinear } from "../team/mine";
import { refuseDraft } from "../team/run-door";

/**
 * Saving a draft to Linear. New tickets: one for one repository, or a feature with one child
 * per repository. A draft that started from a ticket changes that ticket instead: the Fix flow.
 *
 * It goes in steps, and the draft's record keeps each as soon as it is done. First the fields
 * are kept, before Linear is asked to write anything: the tickets say those, and from then on
 * the draft cannot change. Then every ticket is made, or the ticket is changed, and none is
 * sent. Then, to start, each ticket that runs is sent in turn: the autopilot label goes on it,
 * as Send on Home puts it, and its run starts as a ticket labelled in Linear does, the title's
 * tag pinning its repository. A feature's parent is never sent, so no plan runs over it.
 *
 * A save may stop part way, and two may come at the same moment: nothing is made twice, and
 * neither undoes what the other kept. Each new ticket is made under an id that the draft
 * fixes; Linear refuses a second ticket under it, and the one Linear has is read instead.
 * Each write of the record names the version it read: a save that finds the record changed
 * reads it again and puts what it did together with what is there, and one that finds other
 * fields kept first stops before Linear writes anything. A step whose record cannot be kept
 * ends the save, and no answer says it went well before the last record is kept.
 */

/**
 * A session cannot take the draft's ticket (see canStart): its title names infrastructure, or
 * the ticket it changes is split into parts, or a person has it in progress. A draft that only
 * lacks details starts: Claude asks for them on the session page. The answer gives the reason.
 * Only a ticket still to be made, or changed, is judged by the draft's words. One that Linear
 * has as an earlier save left it runs as it is now, which a person may have changed: it is
 * judged as Send judges it, and refused with Send's answer (CANNOT_START). Among a feature's
 * tickets, the answer names the one refused.
 */
export const NOT_READY = "the draft is not ready to start";
export const NOT_ENOUGH_SLOTS = "not enough agent slots";
export const NO_LABEL = `the team has no ${TRIGGER_LABEL} label`;
/** Saving began with other fields, which stand: the draft can no longer change. */
export const SAVED_OTHERWISE = "the draft was saved already, as it stands";
/** A ticket the draft made was deleted in Linear, or is not the team's. */
export const TICKET_GONE = "a ticket the draft made is gone from Linear";
/** A ticket the draft made is closed or archived in Linear. */
export const TICKET_CLOSED = "a ticket the draft made is closed in Linear";
/** Asked for before drafts had a salt, so the ids of its tickets cannot be fixed. */
export const TOO_OLD = "the draft is too old to save";

/** Why the tickets left unsent were, when Linear failed while they were sent. */
export const LINEAR_DOWN = "Linear could not be reached.";

const CREATING = "POST /api/tickets";
const CHANGING = "POST /api/tickets/:key";

interface Saving {
  record: DraftRecord;
  /** Null when the save leaves them out: it finishes a save that has begun. */
  fields: DraftFields | null;
  start: boolean;
}

/** A ticket the draft makes. */
interface Planned {
  /** Fixed by the draft and the ticket's place in the feature. */
  id: string;
  title: string;
  description: string;
  repo: RepoKey | null;
  /** The feature's parent: made first, and never sent. */
  parent: boolean;
}

const upstream = (connector: "Linear" | "AWS") => json(502, { error: "upstream", connector });

const isAnswer = (value: object): value is HttpResponse => "statusCode" in value;

export async function createTickets({ body, who, deps }: WebCall): Promise<HttpResponse> {
  const objects = deps.ui.tickets.drafts;
  if (!objects) return json(409, { error: NO_BUCKET });
  const saving = await readSaving(body, objects, { who, deps }, CREATING);
  if (isAnswer(saving)) return saving;
  const { record, start } = saving;
  if (record.request.ticket) return json(409, { error: "the draft is for a ticket that exists" });
  const salt = record.salt;
  if (!salt) return json(409, { error: TOO_OLD });
  const fields = fieldsFor(record, saving.fields);
  if (isAnswer(fields)) return fields;

  const plan = planOf(record.id, salt, fields);
  let saved: SavedDraft = record.saved ?? { fields, parent: null, tickets: [], complete: false, notSent: null };
  const toMake = plan.filter((ticket) => !findIn(saved, ticket.id));
  // Made, and not known to be sent.
  const unsent = start ? saved.tickets.filter((ticket) => !ticket.sent && plan.some((one) => one.id === ticket.id)) : [];
  // The same click, arriving twice: nothing is left to do.
  if (toMake.length === 0 && unsent.length === 0) return json(200, createdOf(inPlanOrder(saved, plan)));

  const team = deps.env.teamKey;
  const keep = keeper(deps, objects, record.id, CREATING);
  let linear: LinearTickets;
  try {
    linear = await deps.ui.tickets.linear();
  } catch (error) {
    deps.recent.note(CREATING, `Linear failed: ${safeReason(error)}`);
    return upstream("Linear");
  }

  // 0. What an earlier save made is still the team's, in Linear. A label that went on while
  // its answer was lost is there: that ticket was sent, whatever became of it since (its run
  // may be over, and the ticket closed), and it needs no slot now. A ticket that is closed
  // without the label cannot be gone on with. One left to send runs as Linear has it now, not
  // as the draft made it: a person may have taken it since, split it, or retitled it. It is
  // judged as Send judges it, before anything is made or sent.
  const read = async (id: string): Promise<LinearTicket | null | HttpResponse> => {
    try {
      return await linear.ticket(id);
    } catch (error) {
      deps.recent.note(CREATING, `Linear failed: ${safeReason(error)}`);
      return upstream("Linear");
    }
  };
  /** How a ticket Linear has stands for starting, or the answer when it cannot be gone on with. */
  const startable = (found: LinearTicket | null, key: string): HttpResponse | "sent" | "open" => {
    const now = standing(found, team);
    if (found === null || now === "gone") return refusedFor("gone", key, deps, CREATING);
    if (hasTriggerLabel(found.labels)) return "sent";
    if (now === "closed") return refusedFor(now, key, deps, CREATING);
    const reason = whyNotStart(found);
    return reason === null ? "open" : cannotStartFor(key, reason, deps, CREATING);
  };
  const labelled: string[] = [];
  // The tickets judged as Linear has them. Only one Linear does not have yet is judged by the draft's words.
  const judgedLive = new Set<string>();
  for (const entry of unsent) {
    const found = await read(entry.id);
    if (found !== null && isAnswer(found)) return found;
    const how = startable(found, entry.key);
    if (typeof how !== "string") return how;
    if (how === "sent") labelled.push(entry.id);
    else judgedLive.add(entry.id);
  }
  // A ticket the record does not have may be in Linear all the same: a save made it, and its
  // record was not kept. Before anything is judged or counted, each is read under its fixed
  // id. One Linear has is judged as it is now, and one with the label on was sent (from Home,
  // say): it needs no slot. Only a ticket Linear does not have is new.
  const foundSent = new Set<string>();
  if (start && record.saved) {
    for (const ticket of toMake) {
      if (ticket.parent) continue;
      const found = await read(ticket.id);
      if (found !== null && isAnswer(found)) return found;
      if (found === null) continue;
      const how = startable(found, found.identifier);
      if (typeof how !== "string") return how;
      (how === "sent" ? foundSent : judgedLive).add(ticket.id);
    }
  }
  if (labelled.length > 0) {
    const kept = await keep(labelled.reduce(sentIn, saved));
    if (isAnswer(kept)) return kept;
    saved = kept;
  }
  // Nothing more is made or sent under a feature's parent that is gone or closed: not a part
  // left to make, and not one made and left to send. The parent is checked before this save
  // makes or sends anything under it: here, and again whenever what another save kept
  // brings in a parent this save has not checked.
  let checkedParent: string | null = null;
  const parentStands = async (): Promise<HttpResponse | null> => {
    const parent = saved.parent;
    if (!parent || parent.id === checkedParent) return null;
    const found = await read(parent.id);
    if (found !== null && isAnswer(found)) return found;
    const now = standing(found, team);
    if (now !== "open") return refusedFor(now, parent.key, deps, CREATING);
    checkedParent = parent.id;
    return null;
  };
  if (toMake.length > 0 || unsent.length > labelled.length) {
    const refused = await parentStands();
    if (refused) return refused;
  }

  const toSend = start
    ? plan.filter((ticket) => !ticket.parent && findIn(saved, ticket.id)?.sent !== true && !foundSent.has(ticket.id))
    : [];
  if (toSend.length > 0) {
    // A ticket Linear does not have yet says the draft's words when it is sent.
    if (toSend.some((ticket) => !judgedLive.has(ticket.id))) {
      const judged = judgeDraft(fields);
      if (!canStart(judged)) return json(409, { error: NOT_READY, reason: judged.reason });
    }
    const blocked = await startBlocked(deps, toSend.length, CREATING);
    if (blocked) return blocked;
  }

  let teamId = "";
  let labelId: string | null = null;
  // A ticket made here is whoever made it (Team, step 2): assigned to their Linear account, when one is linked.
  const maker = toMake.length > 0 ? await linkedLinear(deps, who.id) : null;
  try {
    if (toMake.length > 0) {
      const found = await linear.teamId(team);
      if (!found) return json(409, { error: `Linear has no team ${team}` });
      teamId = found;
    }
    if (toSend.length > 0) {
      labelId = await linear.labelId(team, TRIGGER_LABEL);
      if (!labelId) return json(409, { error: NO_LABEL });
    }
  } catch (error) {
    deps.recent.note(CREATING, `Linear failed: ${safeReason(error)}`);
    return upstream("Linear");
  }

  // 1. The fields kept, before Linear makes anything: from now on the tickets say these.
  // Another save that kept other fields at the same moment stops this one here.
  if (!record.saved) {
    const kept = await keep(saved);
    if (isAnswer(kept)) return kept;
    saved = kept;
  }

  // 2. Every ticket made, none of them sent.
  for (const ticket of toMake) {
    // Another save, at the same moment, may have kept it already.
    if (findIn(saved, ticket.id)) continue;
    // A part goes under the parent as kept now, which another save may have brought in.
    if (!ticket.parent) {
      const refused = await parentStands();
      if (refused) return refused;
    }
    const parentId = ticket.parent ? undefined : saved.parent?.id;
    let made: Made;
    try {
      made = await makeOnce(
        linear,
        {
          id: ticket.id,
          teamId,
          title: ticket.title,
          description: ticket.description,
          ...(parentId ? { parentId } : {}),
          ...(maker ? { assigneeId: maker } : {}),
        },
        team,
      );
    } catch (error) {
      deps.recent.note(CREATING, `Linear failed: ${safeReason(error)}`);
      return upstream("Linear");
    }
    // Linear had it, with the label on: it was sent, whatever became of it since (its run may
    // be over, and the ticket closed). It needs no label now.
    const sentAlready = !ticket.parent && made.found !== null && hasTriggerLabel(made.found.labels);
    if (made.standing === "gone" || (made.standing === "closed" && !sentAlready)) {
      return refusedFor(made.standing, made.ticket.identifier, deps, CREATING);
    }
    // Linear had it: an earlier save made it, and its record was not kept. It too runs as Linear
    // has it now, so it is judged as Send judges it, before anything is sent.
    if (labelId !== null && !ticket.parent && made.found && !sentAlready) {
      const reason = whyNotStart(made.found);
      if (reason !== null) return cannotStartFor(made.ticket.identifier, reason, deps, CREATING);
    }
    if (ticket.parent) checkedParent = made.ticket.id;
    const entry: SavedTicket = {
      id: made.ticket.id,
      key: made.ticket.identifier,
      url: made.ticket.url,
      repo: ticket.repo,
      sent: sentAlready,
    };
    const next = ticket.parent ? { ...saved, parent: entry } : { ...saved, tickets: [...saved.tickets, entry] };
    const kept = await keep({ ...next, complete: plan.every((one) => findIn(next, one.id)) });
    if (isAnswer(kept)) return kept;
    saved = kept;
  }

  // 3. Each ticket that runs sent in turn, and kept as sent at once.
  if (labelId !== null) {
    if (plan.some((ticket) => !ticket.parent && findIn(saved, ticket.id)?.sent === false)) {
      const refused = await parentStands();
      if (refused) return refused;
    }
    let notSent: string | null = null;
    for (const ticket of plan) {
      const entry = findIn(saved, ticket.id);
      if (ticket.parent || !entry || entry.sent) continue;
      try {
        await linear.addLabel(entry.id, labelId);
      } catch (error) {
        deps.recent.note(CREATING, `Linear failed while ${entry.key} was sent: ${safeReason(error)}`);
        notSent = LINEAR_DOWN;
        break;
      }
      const kept = await keep(sentIn(saved, entry.id));
      if (isAnswer(kept)) return kept;
      saved = kept;
    }
    if (saved.notSent !== notSent) {
      const kept = await keep({ ...saved, notSent });
      if (isAnswer(kept)) return kept;
      saved = kept;
    }
  } else if (start && saved.notSent !== null) {
    // Nothing was left to send: each ticket that was not sent last time has been since.
    const kept = await keep({ ...saved, notSent: null });
    if (isAnswer(kept)) return kept;
    saved = kept;
  }

  // The backlog on Home has changed.
  deps.webMemory.home = undefined;
  deps.recent.note(CREATING, `${who.login} saved draft ${record.id}: ${summary(saved)}`);
  return json(200, createdOf(inPlanOrder(saved, plan)));
}

export async function updateTicket({ params, body, who, deps }: WebCall): Promise<HttpResponse> {
  const team = deps.env.teamKey;
  const key = params.key ?? "";
  if (!isTeamTicketKey(key, team)) return json(404, { error: "no such ticket" });
  const objects = deps.ui.tickets.drafts;
  if (!objects) return json(409, { error: NO_BUCKET });
  const saving = await readSaving(body, objects, { who, deps }, CHANGING);
  if (isAnswer(saving)) return saving;
  const { record, start } = saving;
  if (record.request.ticket?.key !== key) return json(409, { error: "the draft is for another ticket" });
  const fields = fieldsFor(record, saving.fields);
  if (isAnswer(fields)) return fields;

  let saved: SavedDraft = record.saved ?? { fields, parent: null, tickets: [], complete: false, notSent: null };
  // The same click, arriving twice: nothing is left to do.
  if (saved.complete && (!start || saved.tickets.every((ticket) => ticket.sent))) {
    return json(200, createdOf(saved));
  }

  let linear: LinearTickets;
  let ticket: LinearTicket | null;
  try {
    linear = await deps.ui.tickets.linear();
    ticket = await linear.ticket(key);
  } catch (error) {
    deps.recent.note(CHANGING, `Linear failed: ${safeReason(error)}`);
    return upstream("Linear");
  }
  if (!ticket || ticket.trashed || ticket.teamKey !== team) return json(404, { error: "no such ticket" });
  // Labelled before this draft got as far as sending it: somebody else sent it. Labelled
  // after, by a save of this draft whose record or answer from Linear was lost: it is sent,
  // whatever became of it since (its run may be over, and the ticket closed).
  const labelled = hasTriggerLabel(ticket.labels);
  const sentAlready = saved.complete && labelled;
  if (!sentAlready && (ticket.archived || CLOSED.includes(ticket.stateType))) {
    return json(409, { error: "the ticket is closed" });
  }
  if (start && labelled && !saved.complete) return json(409, { error: "the ticket is with Autopilot already" });
  const toSend = start && !labelled;
  let labelId: string | null = null;
  if (toSend) {
    if (saved.complete) {
      // Changed by an earlier save and not sent: it runs as Linear has it now, which a person
      // may have changed since, so it is judged and refused as Send judges and refuses it.
      const reason = whyNotStart(ticket);
      if (reason !== null) return json(409, { error: CANNOT_START, reason });
    } else {
      // It is about to say the draft's words: those are judged, with its state and its parts.
      const judged = judgeDraft(fields, { stateType: ticket.stateType, children: ticket.children });
      if (!canStart(judged)) return json(409, { error: NOT_READY, reason: judged.reason });
    }
    const blocked = await startBlocked(deps, 1, CHANGING);
    if (blocked) return blocked;
    try {
      labelId = await linear.labelId(team, TRIGGER_LABEL);
    } catch (error) {
      deps.recent.note(CHANGING, `Linear failed: ${safeReason(error)}`);
      return upstream("Linear");
    }
    if (!labelId) return json(409, { error: NO_LABEL });
  }

  const keep = keeper(deps, objects, record.id, CHANGING);

  // 1. The fields kept, before the ticket changes: from now on it says these.
  if (!record.saved) {
    const kept = await keep(saved);
    if (isAnswer(kept)) return kept;
    saved = kept;
  }

  // 2. The ticket changed, and not yet sent. One repository pins it to that repository. With
  // more, the title names none, and the run that starts plans the parts first.
  if (!saved.complete) {
    const only = fields.repos.length === 1 ? fields.repos[0] : undefined;
    const target = only ? repoByKey(only.repo) : undefined;
    const title = target
      ? titleFor(target, bareTitle(fields.title))
      : fields.repos.length > 1
        ? bareTitle(fields.title)
        : fields.title;
    try {
      await linear.update(ticket.id, { title, description: written(fields, whereOne(fields.repos)) });
    } catch (error) {
      deps.recent.note(CHANGING, `Linear failed: ${safeReason(error)}`);
      return upstream("Linear");
    }
    const entry: SavedTicket = {
      id: ticket.id,
      key: ticket.identifier,
      url: ticket.url,
      repo: target?.key ?? null,
      sent: labelled,
    };
    const kept = await keep({ ...saved, tickets: [entry], complete: true });
    if (isAnswer(kept)) return kept;
    saved = kept;
  }

  // 3. Sent, when asked, and kept as sent at once.
  let sent = labelled;
  let notSent = labelled ? null : saved.notSent;
  if (labelId !== null) {
    try {
      await linear.addLabel(ticket.id, labelId);
      sent = true;
      notSent = null;
    } catch (error) {
      deps.recent.note(CHANGING, `Linear failed while ${key} was sent: ${safeReason(error)}`);
      notSent = LINEAR_DOWN;
    }
  }
  const after = { ...(sent ? sentIn(saved, ticket.id) : saved), notSent };
  if (JSON.stringify(after) !== JSON.stringify(saved)) {
    const kept = await keep(after);
    if (isAnswer(kept)) return kept;
    saved = kept;
  }

  deps.webMemory.home = undefined;
  deps.recent.note(CHANGING, `${who.login} saved draft ${record.id}: ${summary(saved)}`);
  return json(200, createdOf(saved));
}

/**
 * The request and the draft it names, or the answer when either will not do. Another person's
 * draft is refused as its run is, naming nobody: only its person and the admins save it (team/run-door.ts).
 */
async function readSaving(
  body: unknown,
  objects: DraftObjects,
  call: Pick<WebCall, "who" | "deps">,
  what: string,
): Promise<Saving | HttpResponse> {
  const { deps } = call;
  if (!isRecord(body) || typeof body.draftId !== "string" || !RUN_ID.test(body.draftId)) {
    return json(400, { error: "name the draft" });
  }
  if (typeof body.start !== "boolean") return json(400, { error: "say whether to start" });
  let record: DraftRecord | null;
  try {
    record = await readDraft(objects, body.draftId);
  } catch (error) {
    deps.recent.note(what, `the draft could not be read: ${safeReason(error)}`);
    return upstream("AWS");
  }
  if (!record) return json(404, { error: "no such draft" });
  const refused = await refuseDraft(call, record);
  if (refused) return refused;
  if (record.state !== "ready") return json(409, { error: "the draft is not ready" });
  if (body.draft === undefined) return { record, fields: null, start: body.start };
  const fields = readDraftFields(body.draft, record.request.repos);
  if (typeof fields === "string") return json(400, { error: fields });
  return { record, fields, start: body.start };
}

/**
 * The fields a save goes by. Once saving has begun, the kept ones: a save may leave them out,
 * and may not change them, so that nothing a person changed is dropped without a word. Before,
 * the ones it sends.
 */
function fieldsFor(record: DraftRecord, sent: DraftFields | null): DraftFields | HttpResponse {
  if (record.saved) {
    if (sent !== null && !sameFields(record.saved.fields, sent)) return json(409, { error: SAVED_OTHERWISE });
    return record.saved.fields;
  }
  return sent ?? json(400, { error: "send the draft" });
}

function sameFields(a: DraftFields, b: DraftFields): boolean {
  return (
    a.title === b.title &&
    a.description === b.description &&
    a.figmaUrl === b.figmaUrl &&
    a.doneWhen.length === b.doneWhen.length &&
    a.doneWhen.every((item, i) => item === b.doneWhen[i]) &&
    a.repos.length === b.repos.length &&
    a.repos.every((part, i) => part.repo === b.repos[i]?.repo && part.reason === b.repos[i]?.reason)
  );
}

/**
 * What stands in the way of starting `needed` runs now: a pause, or too few free agent slots
 * when Settings limits how many runs go at once. Checked before anything is made or sent, so
 * that a ticket is not sent to wait.
 */
async function startBlocked(deps: Deps, needed: number, what: string): Promise<HttpResponse | null> {
  try {
    if ((await readPause(deps.ui.store)).paused) return json(409, { error: "Autopilot is paused" });
  } catch (error) {
    deps.recent.note(what, `the pause switch could not be read: ${safeReason(error)}`);
    return upstream("AWS");
  }
  let running: number;
  try {
    running = await deps.launcher.countRunning();
  } catch (error) {
    deps.recent.note(what, `ECS did not count the runs: ${safeReason(error)}`);
    return upstream("AWS");
  }
  const limit = await runLimit(deps, what);
  if (limit !== null && running + needed > limit) {
    return json(409, { error: NOT_ENOUGH_SLOTS, running, limit, needed });
  }
  return null;
}

// --- what is kept ------------------------------------------------------------------------

const findIn = (saved: SavedDraft, id: string): SavedTicket | undefined =>
  saved.parent?.id === id ? saved.parent : saved.tickets.find((ticket) => ticket.id === id);

const sentIn = (saved: SavedDraft, id: string): SavedDraft => ({
  ...saved,
  tickets: saved.tickets.map((ticket) => (ticket.id === id ? { ...ticket, sent: true } : ticket)),
});

const inPlanOrder = (saved: SavedDraft, plan: readonly Planned[]): SavedDraft => {
  const place = (ticket: SavedTicket) => plan.findIndex((one) => one.id === ticket.id);
  return { ...saved, tickets: [...saved.tickets].sort((a, b) => place(a) - place(b)) };
};

const summary = (saved: SavedDraft) =>
  [saved.parent, ...saved.tickets]
    .flatMap((ticket) => (ticket ? [`${ticket.key}${ticket.sent ? " sent" : ""}`] : []))
    .join(", ");

/**
 * What another save at the same moment kept stays kept: a ticket either kept, and sent
 * by either. The first save's fields stay the draft's.
 */
function merged(kept: SavedDraft | undefined, ours: SavedDraft): SavedDraft {
  if (!kept) return ours;
  const tickets = new Map<string, SavedTicket>();
  for (const ticket of [...kept.tickets, ...ours.tickets]) {
    const known = tickets.get(ticket.id);
    tickets.set(ticket.id, known ? { ...known, sent: known.sent || ticket.sent } : ticket);
  }
  const all = [...tickets.values()];
  return {
    fields: kept.fields,
    parent: kept.parent ?? ours.parent,
    tickets: all,
    complete: kept.complete || ours.complete,
    // Every ticket sent, by one save or the other: none was left unsent, whatever this one met.
    notSent: all.length > 0 && all.every((ticket) => ticket.sent) ? null : ours.notSent,
  };
}

/**
 * Keeps what the save has done in the draft's record, together with what another save kept
 * meanwhile, and hands back the two together. The write names the version it read: when
 * another save wrote first, the record is read again and the two put together again. When
 * another save kept other fields first, nothing is written, and the save stops: those stand.
 * The answer to give instead when it could not be kept: the save then stops, and says so.
 */
function keeper(deps: Deps, objects: DraftObjects, id: string, what: string) {
  return async (saved: SavedDraft): Promise<SavedDraft | HttpResponse> => {
    let changed: ChangedDraft | null;
    try {
      changed = await changeDraft(deps, objects, id, (record) =>
        record.saved && !sameFields(record.saved.fields, saved.fields)
          ? null
          : { ...record, saved: merged(record.saved, saved) },
      );
    } catch (error) {
      deps.recent.note(what, `what the save did was not kept: ${safeReason(error)}`);
      return error instanceof DraftBusy ? json(409, { error: DRAFT_BUSY }) : upstream("AWS");
    }
    if (changed === null) {
      deps.recent.note(what, "what the save did was not kept: the draft is gone");
      return json(404, { error: "no such draft" });
    }
    const kept = changed.record.saved;
    if (!kept || !sameFields(kept.fields, saved.fields)) {
      deps.recent.note(what, `draft ${id} was saved at the same moment with other fields`);
      return json(409, { error: SAVED_OTHERWISE });
    }
    return kept;
  };
}

// --- what is made ------------------------------------------------------------------------

/**
 * A ticket's id, fixed by the draft and its place in the feature. The draft's id comes from
 * the browser; the salt is this server's, picked when the draft was asked for, so no other
 * draft makes the same ids.
 */
export function ticketId(draftId: string, salt: string, place: string): string {
  return fixedTicketId(`autopilot draft ticket\n${draftId}\n${salt}\n${place}`);
}

/** Whether a ticket the draft made can still be gone on with: the team's, and not closed. */
type Standing = "open" | "gone" | "closed";

function standing(found: LinearTicket | null, team: string): Standing {
  if (found === null || found.trashed || found.teamKey !== team) return "gone";
  if (found.archived || CLOSED.includes(found.stateType)) return "closed";
  return "open";
}

/** A ticket the draft made can no longer be gone on with: the person is told, plainly. */
function refusedFor(now: "gone" | "closed", key: string, deps: Deps, what: string): HttpResponse {
  deps.recent.note(what, `${key} is ${now === "gone" ? "gone from" : "closed in"} Linear`);
  return json(409, { error: now === "gone" ? TICKET_GONE : TICKET_CLOSED, ticket: key });
}

/** A ticket the draft made cannot start as Linear has it now: Send's answer, naming the ticket. */
function cannotStartFor(key: string, reason: string, deps: Deps, what: string): HttpResponse {
  deps.recent.note(what, `${key} cannot start as Linear has it now: ${reason}`);
  return json(409, { error: CANNOT_START, reason, ticket: key });
}

/** `found`: the ticket as Linear had it, when it was made before. Null when it was made now. */
type Made = { ticket: MadeTicket; standing: Standing; found: LinearTicket | null };

/**
 * Makes the ticket under its fixed id, or reads the one Linear has under it: an earlier save
 * that stopped, or another save at the same moment, made it already. A ticket found must
 * still be the team's, and open, to go on with.
 */
async function makeOnce(linear: LinearTickets, ticket: NewTicket & { id: string }, team: string): Promise<Made> {
  const result = await createOnce(linear, ticket);
  if (result.made) return { ticket: result.ticket, standing: "open", found: null };
  const found = result.ticket;
  return {
    ticket: { id: found.id, identifier: found.identifier, url: found.url },
    standing: standing(found, team),
    found,
  };
}

/** The tickets the draft makes, in the order they are made. */
function planOf(draftId: string, salt: string, fields: DraftFields): Planned[] {
  const repos = fields.repos;
  if (repos.length <= 1) {
    const only = repos[0];
    const target = only ? repoByKey(only.repo) : undefined;
    // Without a repository the title stays as it was written: a tag in it still pins it.
    const title = target ? titleFor(target, bareTitle(fields.title)) : fields.title;
    return [
      {
        id: ticketId(draftId, salt, "ticket"),
        title,
        description: written(fields, whereOne(repos)),
        repo: only?.repo ?? null,
        parent: false,
      },
    ];
  }
  const title = bareTitle(fields.title);
  const parts = repos.flatMap((part) => {
    const target = repoByKey(part.repo);
    if (!target) return [];
    return [
      {
        id: ticketId(draftId, salt, `part ${part.repo}`),
        title: titleFor(target, title),
        description: written(fields, whereChild(part, repos)),
        repo: part.repo,
        parent: false,
      },
    ];
  });
  return [
    { id: ticketId(draftId, salt, "feature"), title, description: written(fields, whereOne(repos)), repo: null, parent: true },
    ...parts,
  ];
}

/** The title without a repository's tag at its start: the tag is Autopilot's to give. */
const bareTitle = (title: string) => mapTitleToRepo(title)?.rest || title.trim();

const nameOf = (repo: DraftRepo["repo"]) => repoByKey(repo)?.name ?? repo;

/** What the ticket says, cleaned of anything shaped like a credential. */
const written = (fields: DraftFields, where: string | null) =>
  redact(draftText(fields, where ?? undefined));

/** The repositories' paragraph of a ticket that is the only one. */
function whereOne(repos: readonly DraftRepo[]): string | null {
  if (repos.length === 0) return null;
  if (repos.length === 1) return `In ${nameOf(repos[0]!.repo)}: ${repos[0]!.reason}`;
  return ["Repositories:", ...repos.map((part) => `- ${nameOf(part.repo)}: ${part.reason}`)].join("\n");
}

/** A child's paragraph: its own part, and the others for reference. */
function whereChild(part: DraftRepo, all: readonly DraftRepo[]): string {
  const others = all.filter((other) => other.repo !== part.repo);
  const lines = [`This ticket is the part in ${nameOf(part.repo)}: ${part.reason}`];
  if (others.length > 0) {
    const named = others.map((other) => `${nameOf(other.repo)} (${other.reason})`).join("; ");
    lines.push(`The feature's other parts, each in a ticket of its own: ${named}.`);
  }
  return lines.join("\n");
}
