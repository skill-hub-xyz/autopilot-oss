import { NOT_YOUR_DRAFT_WORDS, NOT_YOUR_RUN } from "@autopilot/core/screens";
import { ApiError, apiGet, apiPost } from "../../api/client";
import type {
  CreatedTickets,
  DraftRequest,
  DraftStarted,
  DraftState,
  LinearUsage,
  RunEventsPage,
  SaveDraftRequest,
} from "../../api/types";
import { ticketAddress } from "../send/ticket";

/**
 * New task's calls: a draft, the tickets made from it, and Linear's count. Only the outline of
 * each answer is checked: the screen copes with a readiness or a repository it does not know.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isText = (value: unknown): value is string => typeof value === "string";

function isCreatedTicket(value: unknown): boolean {
  return (
    isRecord(value) &&
    isText(value.key) &&
    isText(value.url) &&
    (value.repo === null || isText(value.repo)) &&
    typeof value.sent === "boolean"
  );
}

export function isCreated(body: unknown): body is CreatedTickets {
  return (
    isRecord(body) &&
    (body.parent === null || isCreatedTicket(body.parent)) &&
    Array.isArray(body.tickets) &&
    body.tickets.every(isCreatedTicket) &&
    (body.notSent === null || isText(body.notSent))
  );
}

function isTicketDraft(value: unknown): boolean {
  return (
    isRecord(value) &&
    isText(value.title) &&
    isText(value.description) &&
    Array.isArray(value.repos) &&
    value.repos.every((part) => isRecord(part) && isText(part.repo) && isText(part.reason)) &&
    Array.isArray(value.doneWhen) &&
    value.doneWhen.every(isText) &&
    (value.figmaUrl === null || isText(value.figmaUrl)) &&
    isText(value.readiness) &&
    isText(value.reason) &&
    Array.isArray(value.gaps) &&
    value.gaps.every((gap) => isRecord(gap) && isText(gap.text) && isText(gap.fix))
  );
}

export function isDraftState(body: unknown): body is DraftState {
  return (
    isRecord(body) &&
    isText(body.draftId) &&
    (body.state === "drafting" || body.state === "ready" || body.state === "failed") &&
    (body.draft === null || isTicketDraft(body.draft)) &&
    (body.error === null || isText(body.error)) &&
    isRecord(body.asked) &&
    isText(body.asked.text) &&
    Array.isArray(body.asked.repos) &&
    (body.ticket === null ||
      (isRecord(body.ticket) && isText(body.ticket.key) && isText(body.ticket.title) && isText(body.ticket.url))) &&
    (body.created === null || isCreated(body.created)) &&
    isText(body.startedAt) &&
    isText(body.generatedAt)
  );
}

export function isUsage(body: unknown): body is LinearUsage {
  return (
    isRecord(body) &&
    typeof body.used === "number" &&
    typeof body.more === "boolean" &&
    typeof body.limit === "number" &&
    (body.creator === null || isText(body.creator)) &&
    isText(body.generatedAt)
  );
}

/**
 * A page of the draft task's events. `missing` says why there are none: "starting" while its
 * task has printed nothing yet, "no_log" when no record of its steps was found.
 */
export type EventsPage = RunEventsPage & { missing?: string };

export function isEventsPage(body: unknown): body is EventsPage {
  return (
    isRecord(body) &&
    Array.isArray(body.events) &&
    body.events.every((event) => isRecord(event) && isText(event.title) && isText(event.doing)) &&
    (body.next === null || isText(body.next)) &&
    typeof body.done === "boolean" &&
    (body.missing === undefined || isText(body.missing))
  );
}

/** The server's word for a draft id that somebody else asked under. */
const TAKEN = "that draft is somebody else's";

/** What the server's refusals of a draft mean, in words for the person at the screen. */
const DRAFT_REFUSED: Readonly<Record<string, string>> = {
  "say what you want done": "Say what you want done.",
  "say it in at most 4000 characters": "Say it in at most 4,000 characters.",
  "name one of the team's tickets": "Name one of the team's tickets in Linear.",
  "a Figma link is an https address on figma.com": "A Figma link is an address on figma.com.",
  "name each repository once, by its key": "Pick the repositories again.",
  "no such ticket": "Linear has no such ticket in the team.",
  "the ticket is closed": "The ticket is closed in Linear.",
  "every agent slot is in use": "Every agent slot is in use. Draft the ticket when a run ends.",
  "Autopilot has no bucket to keep drafts in yet": "Autopilot cannot draft yet: it has nowhere to keep drafts.",
  [TAKEN]: "That draft could not be started. Draft the ticket again.",
  "the draft is busy with another change": "This draft was busy with another request. Try again.",
};

/**
 * The draft's id is somebody else's, so the next draft needs an id of its own. After any other
 * failure the same request goes again under the same id: a task that did start is followed,
 * not started twice, and a draft that waited for a slot starts then.
 */
export class DraftTaken extends ApiError {}

/** What the server's refusals of a save mean. */
const SAVE_REFUSED: Readonly<Record<string, string>> = {
  "the draft is not ready to start":
    "Autopilot does not start this ticket as it stands. Change the draft, or save it to Linear without starting.",
  "the ticket cannot start":
    "A ticket this draft saved cannot start as it stands in Linear: it is in progress, split into parts, or infrastructure.",
  "not enough agent slots":
    "Not enough agent slots are free to start every ticket. Save to Linear only, and send them later.",
  "the team has no autopilot label": "The team has no autopilot label in Linear.",
  "the ticket is with Autopilot already": "The ticket is with Autopilot already.",
  "the ticket is closed": "The ticket is closed in Linear.",
  "no such ticket": "Linear has no such ticket in the team.",
  "no such draft": "The draft is gone. Draft the ticket again.",
  "the draft was saved already, as it stands":
    "This draft was saved already, perhaps in another tab, so it can no longer change. It shows what was saved.",
  "the draft is busy with another change": "Another save of this draft was under way. Try again.",
  "a ticket the draft made is gone from Linear": "A ticket this draft made was deleted in Linear. Start a new draft.",
  "a ticket the draft made is closed in Linear": "A ticket this draft made is closed in Linear. Start a new draft.",
  "the draft is too old to save": "This draft is too old to save. Start a new draft.",
  "the draft is not ready": "The draft is not finished yet.",
  "the ticket needs a title": "The ticket needs a title.",
  "list at most 8 done-when items": "List at most 8 checks under Done when.",
  "a done-when item has at most 200 characters": "Each check under Done when has at most 200 characters.",
  "a title has at most 120 characters": "The title has at most 120 characters.",
  "a description has at most 3000 characters": "The description has at most 3,000 characters.",
  "a Figma link is an https address on figma.com": "A Figma link is an address on figma.com.",
  "name each repository the draft read, once": "Pick each repository once.",
  "Autopilot has no bucket to keep drafts in yet": "Autopilot cannot save drafts yet: it has nowhere to keep them.",
  [NOT_YOUR_RUN]: NOT_YOUR_DRAFT_WORDS,
};

export const draftAddress = (id: string) => `/api/drafts/${encodeURIComponent(id)}`;

export const USAGE_ADDRESS = "/api/linear/usage";

/**
 * A new draft's id: 12 lowercase hex digits, made here, one for each draft asked for. A request
 * sent again with it is the same draft, so it never starts a second task.
 */
export function newDraftId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Starts the draft task. It costs a Claude call, so it is asked for only on a click. */
export async function startDraft(request: DraftRequest): Promise<DraftStarted> {
  try {
    return await apiPost(
      "/api/drafts",
      request,
      (body): body is DraftStarted => isRecord(body) && isText(body.draftId),
      DRAFT_REFUSED,
    );
  } catch (cause) {
    if (cause instanceof ApiError && cause.message === DRAFT_REFUSED[TAKEN]) throw new DraftTaken(cause.message);
    throw cause;
  }
}

export function getDraft(id: string, signal?: AbortSignal): Promise<DraftState> {
  return apiGet(draftAddress(id), isDraftState, signal, {
    "no such draft": "The draft is gone. Draft the ticket again.",
    "Autopilot has no bucket to keep drafts in yet": "Autopilot cannot draft yet: it has nowhere to keep drafts.",
    [NOT_YOUR_RUN]: NOT_YOUR_DRAFT_WORDS,
  });
}

/** Makes the tickets, or changes the ticket the draft started from. */
export function saveDraft(request: SaveDraftRequest, ticketKey: string | null): Promise<CreatedTickets> {
  const path = ticketKey === null ? "/api/tickets" : ticketAddress(ticketKey);
  return apiPost(path, request, isCreated, SAVE_REFUSED);
}

export function getUsage(signal?: AbortSignal): Promise<LinearUsage> {
  return apiGet(USAGE_ADDRESS, isUsage, signal);
}

/** The draft task's events since `after`, as the live run screen reads a run's. */
export function getEvents(id: string, after: string | null, signal?: AbortSignal): Promise<EventsPage> {
  const query = after === null ? "" : `?after=${encodeURIComponent(after)}`;
  return apiGet(`/api/runs/${encodeURIComponent(id)}/events${query}`, isEventsPage, signal);
}
