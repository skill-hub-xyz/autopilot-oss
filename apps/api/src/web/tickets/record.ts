import {
  DRAFT_LIMITS,
  FIGMA_URL,
  repositories,
  RUN_ID,
  doneWhenItems,
  isRecord,
  redact,
  repoByKey,
  type CreatedTicket,
  type CreatedTickets,
  type DraftFields,
  type DraftRepo,
  type DraftState,
  type RepoKey,
  type TicketDraft,
} from "@autopilot/core";
import type { Deps } from "../../ports";
import { isTeamTicketKey } from "../../send";
import type { DraftObjects } from "./port";

/**
 * A ticket draft, as the bucket keeps it: one object, `drafts/<id>.json`, written when the
 * draft is asked for, when its task starts and reports, and as it is saved. S3 empties the
 * folder after 7 days.
 *
 * Two requests may write one draft at the same moment: two saves, or a task's report and the
 * request that started the task. Each write names what it found, so neither undoes the
 * other: a new draft is written only when there is none under its id (If-None-Match), and a
 * change only over the version it was made from (If-Match on its ETag). A change whose write
 * finds the draft changed meanwhile is made again on the draft as it is then, a few times
 * over, and is refused when the draft still keeps changing.
 */

export const NO_BUCKET = "Autopilot has no bucket to keep drafts in yet";

/** Every try found the draft changed meanwhile by something else. */
export const DRAFT_BUSY = "the draft is busy with another change";

/** The ticket a draft starts from, as it was when the draft was asked for. */
export interface DraftTicket {
  id: string;
  key: string;
  title: string;
  description: string;
  url: string;
  stateType: string;
  children: number;
}

/** A ticket a draft made or changed, as Linear has it. */
export interface SavedTicket extends CreatedTicket {
  /** Linear's id. A new ticket's is fixed by the draft's id before Linear makes it. */
  id: string;
}

/**
 * What saving a draft did in Linear, as far as it got. The first save keeps its fields here
 * before it asks Linear for anything that writes, and the tickets say those: a later save
 * finishes the job with them, and may not change them. Each ticket is kept here as soon as
 * Linear has it, and marked sent as soon as it carries the autopilot label.
 */
export interface SavedDraft {
  fields: DraftFields;
  /** A feature's parent, once made. */
  parent: SavedTicket | null;
  /** The tickets a run works on, as they were made. */
  tickets: SavedTicket[];
  /** Every ticket the draft makes is made, or the ticket it started from is changed. */
  complete: boolean;
  /** Why a ticket that was to be sent was not, the last time a save sent any. */
  notSent: string | null;
}

export interface DraftRecord {
  v: 1;
  id: string;
  state: "drafting" | "ready" | "failed";
  /** Who asked for it, by login. */
  by: string;
  /**
   * The id of their GitHub account, matched before the login (team/run-door.ts). Drafts asked
   * for before it was kept have none, and match by login.
   */
  byId?: number;
  /**
   * A random value, picked by this server when the draft is asked for. With the draft's id it
   * fixes the ids of the tickets saving makes, so that an id a browser picks again, after the
   * draft is gone, cannot name another draft's tickets. Drafts asked for before it existed
   * have none, and cannot be saved.
   */
  salt?: string;
  /** ms */
  startedAt: number;
  endedAt?: number;
  /**
   * No task was started for it: every agent slot was in use. Asked for again under its id, it
   * starts afresh.
   */
  unstarted?: true;
  /**
   * A request is asking ECS for its task: set when that request writes the draft, and taken
   * away when its ask ends, however it ends. Another request for the draft follows it
   * meanwhile rather than ask too, for only the first counts the agent slots.
   */
  launching?: true;
  request: {
    text: string;
    figmaUrl: string | null;
    /** The repositories the task reads, in the table's order. */
    repos: RepoKey[];
    /** The person picked them. False: Autopilot picks among all of them. */
    picked: boolean;
    ticket: DraftTicket | null;
  };
  /** The task that drafts it. */
  taskArn?: string;
  draft?: TicketDraft;
  error?: string;
  /** What saving it did in Linear. */
  saved?: SavedDraft;
}

export const draftKey = (id: string) => `drafts/${id}.json`;

/** A draft as it was read, and the version of it that a write must find unchanged. */
export interface TaggedDraft {
  record: DraftRecord;
  etag: string;
}

/** Null when there is no such draft. Throws when the bucket cannot be read. */
export async function readTaggedDraft(objects: DraftObjects, id: string): Promise<TaggedDraft | null> {
  if (!RUN_ID.test(id)) return null;
  const read = await objects.getJsonTagged(draftKey(id));
  if (read === null || read.value === null || read.value === undefined) return null;
  if (!isDraftRecord(read.value, id)) throw new Error(`the draft ${id} cannot be read`);
  return { record: read.value, etag: read.etag };
}

/** Null when there is no such draft. Throws when the bucket cannot be read. */
export async function readDraft(objects: DraftObjects, id: string): Promise<DraftRecord | null> {
  return (await readTaggedDraft(objects, id))?.record ?? null;
}

/** Keeps a new draft, only when there is none under its id. False when there is: nothing was written. */
export async function createDraft(objects: DraftObjects, record: DraftRecord): Promise<boolean> {
  return (await objects.putJsonIf(draftKey(record.id), record, { ifNoneMatch: "*" })) !== null;
}

/**
 * Writes `next` over the draft as it was read, only when it is still that version. False when
 * it has changed since, or is gone: nothing was written.
 */
export async function replaceDraft(objects: DraftObjects, read: TaggedDraft, next: DraftRecord): Promise<boolean> {
  return (await objects.putJsonIf(draftKey(read.record.id), next, { ifMatch: read.etag })) !== null;
}

/** A write of the draft found it changed meanwhile, every time it was tried. */
export class DraftBusy extends Error {
  constructor() {
    super(DRAFT_BUSY);
  }
}

/** What a try gives when its write found the draft changed: it is tried again. */
export const AGAIN: unique symbol = Symbol("try again");

/** How many times a write is tried, each time on the draft as it is then. */
const TRIES = 5;
/** How long to wait before trying again, times the tries so far: another write may still be landing. */
const WAIT_MS = 100;

/**
 * Runs `once` until it gives an answer. `once` reads the draft, decides and writes, and gives
 * AGAIN when its write found the draft changed meanwhile. Throws DraftBusy when every try did.
 */
export async function untilWritten<T>(
  deps: Pick<Deps, "sleep">,
  once: () => Promise<T | typeof AGAIN>,
): Promise<T> {
  for (let attempt = 0; attempt < TRIES; attempt++) {
    if (attempt > 0) await deps.sleep(WAIT_MS * attempt);
    const answer = await once();
    if (answer !== AGAIN) return answer;
  }
  throw new DraftBusy();
}

/** A change made to a draft: the record as it stands after, and whether this change wrote it. */
export interface ChangedDraft {
  record: DraftRecord;
  written: boolean;
}

/**
 * Changes a draft. `change` gets the draft as it is and gives the record to write over it, or
 * null to leave it as it is. When the write finds the draft changed meanwhile, the draft is read
 * again and `change` made on it again. Null when there is no such draft. Throws DraftBusy when
 * the draft kept changing, and whatever the bucket throws.
 */
export async function changeDraft(
  deps: Pick<Deps, "sleep">,
  objects: DraftObjects,
  id: string,
  change: (record: DraftRecord) => DraftRecord | null,
): Promise<ChangedDraft | null> {
  return await untilWritten(deps, async () => {
    const read = await readTaggedDraft(objects, id);
    if (read === null) return null;
    const next = change(read.record);
    if (next === null) return { record: read.record, written: false };
    return (await replaceDraft(objects, read, next)) ? { record: next, written: true } : AGAIN;
  });
}

function isDraftRecord(value: unknown, id: string): value is DraftRecord {
  return (
    isRecord(value) &&
    value.v === 1 &&
    value.id === id &&
    (value.state === "drafting" || value.state === "ready" || value.state === "failed") &&
    typeof value.startedAt === "number" &&
    isRecord(value.request) &&
    Array.isArray(value.request.repos)
  );
}

/** A draft as the screen sees it. `stopped` says why a draft still marked drafting is over. */
export function stateOf(record: DraftRecord, now: number, stopped?: string): DraftState {
  const ticket = record.request.ticket;
  const failed = stopped !== undefined || record.state === "failed";
  return {
    draftId: record.id,
    state: stopped === undefined ? record.state : "failed",
    draft: record.state === "ready" ? (record.draft ?? null) : null,
    error: failed ? (stopped ?? record.error ?? "The draft failed.") : null,
    asked: {
      text: record.request.text,
      figmaUrl: record.request.figmaUrl,
      repos: record.request.repos,
      picked: record.request.picked,
    },
    ticket: ticket
      ? {
          key: ticket.key,
          title: ticket.title,
          url: ticket.url,
          stateType: ticket.stateType,
          children: ticket.children,
        }
      : null,
    created: record.saved?.complete ? createdOf(record.saved) : null,
    savedFields: record.saved?.fields ?? null,
    startedAt: new Date(record.startedAt).toISOString(),
    generatedAt: new Date(now).toISOString(),
  };
}

const shown = ({ key, url, repo, sent }: SavedTicket): CreatedTicket => ({ key, url, repo, sent });

/** What saving did, as the screen sees it: Linear's ids stay here. */
export function createdOf(saved: SavedDraft): CreatedTickets {
  return {
    parent: saved.parent ? shown(saved.parent) : null,
    tickets: saved.tickets.map(shown),
    notSent: saved.notSent,
  };
}

// --- what a person sends ---------------------------------------------------------------
//
// A credential pasted into what a person sends goes no further: each text is masked as it is
// checked, before anything keeps it or hands it on, to the bucket, the task or Linear.

/** Text without control characters, but for line breaks and tabs. */
export const plainText = (text: string) =>
  text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");

/** One line: every run of spaces and control characters becomes one space. */
export const oneLine = (text: string) =>
  text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();

/** A value a person may leave out: null when left out or empty, undefined when it is not text. */
function optionalText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  return value.trim() === "" ? null : value.trim();
}

/** The link, masked, when it is a Figma link. Undefined when it is not one. */
export function readFigmaUrl(value: unknown): string | null | undefined {
  const text = optionalText(value);
  if (text === null || text === undefined) return text;
  return text.length <= DRAFT_LIMITS.figmaUrl && FIGMA_URL.test(text) ? redact(text) : undefined;
}

/** The repositories' keys, each once, in the table's order. Null when that is not what they are. */
function readRepoKeys(value: unknown): RepoKey[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((key) => repoByKey(key) !== undefined)) return null;
  if (new Set(value).size !== value.length) return null;
  return repositories().map((target) => target.key).filter((key) => value.includes(key));
}

export interface AskedDraft {
  draftId: string;
  text: string;
  ticketKey: string | null;
  figmaUrl: string | null;
  repos: RepoKey[];
}

/** POST /api/drafts's body, checked. A string says what is wrong with it. */
export function readDraftRequest(body: unknown, team: string): AskedDraft | string {
  if (!isRecord(body)) return "say what you want done";
  if (typeof body.draftId !== "string" || !RUN_ID.test(body.draftId)) {
    return "name the draft by 12 lowercase hex digits";
  }
  if (typeof body.text !== "string") return "say what you want done";
  const text = redact(plainText(body.text).trim());
  if (text.length > DRAFT_LIMITS.text) return `say it in at most ${DRAFT_LIMITS.text} characters`;
  const ticketKey = optionalText(body.ticketKey);
  if (ticketKey === undefined || (ticketKey !== null && !isTeamTicketKey(ticketKey, team))) {
    return "name one of the team's tickets";
  }
  if (text === "" && ticketKey === null) return "say what you want done";
  const figmaUrl = readFigmaUrl(body.figmaUrl);
  if (figmaUrl === undefined) return "a Figma link is an https address on figma.com";
  const repos = readRepoKeys(body.repos);
  if (repos === null) return "name each repository once, by its key";
  return { draftId: body.draftId, text, ticketKey, figmaUrl, repos };
}

/**
 * The draft as the person left it, checked and masked. It may name only repositories the draft
 * read. A string says what is wrong with it.
 */
export function readDraftFields(value: unknown, allowed: readonly RepoKey[]): DraftFields | string {
  if (!isRecord(value)) return "send the draft";
  const title = typeof value.title === "string" ? redact(oneLine(value.title)) : "";
  if (title === "") return "the ticket needs a title";
  if (title.length > DRAFT_LIMITS.title) return `a title has at most ${DRAFT_LIMITS.title} characters`;
  if (typeof value.description !== "string") return "send the description";
  const description = redact(plainText(value.description).trim());
  if (description.length > DRAFT_LIMITS.description) {
    return `a description has at most ${DRAFT_LIMITS.description} characters`;
  }

  if (!Array.isArray(value.repos)) return "name the repositories";
  const repos: DraftRepo[] = [];
  for (const entry of value.repos as unknown[]) {
    if (!isRecord(entry) || typeof entry.reason !== "string") return "name the repositories";
    const repo = allowed.find((key) => key === entry.repo);
    if (repo === undefined || repos.some((known) => known.repo === repo)) {
      return "name each repository the draft read, once";
    }
    const reason = redact(oneLine(entry.reason));
    if (reason.length > DRAFT_LIMITS.reason) return `a reason has at most ${DRAFT_LIMITS.reason} characters`;
    repos.push({ repo, reason });
  }

  if (!Array.isArray(value.doneWhen) || !value.doneWhen.every((item) => typeof item === "string")) {
    return "send the done-when list";
  }
  const doneWhen = doneWhenItems(value.doneWhen as string[]).map((item) => redact(item));
  if (doneWhen.length > DRAFT_LIMITS.doneWhen) return `list at most ${DRAFT_LIMITS.doneWhen} done-when items`;
  if (doneWhen.some((item) => item.length > DRAFT_LIMITS.item)) {
    return `a done-when item has at most ${DRAFT_LIMITS.item} characters`;
  }

  const figmaUrl = readFigmaUrl(value.figmaUrl);
  if (figmaUrl === undefined) return "a Figma link is an https address on figma.com";
  const order = repositories().map((target) => target.key);
  repos.sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
  return { title, description, repos, doneWhen, figmaUrl };
}
