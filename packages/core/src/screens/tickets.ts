/**
 * New task and the Send sheet: a draft from plain words, then tickets in Linear.
 * Browser-safe: besides types it holds only the draft's limits and the rules that read a
 * draft, which the server and the web app must apply alike.
 */
import type { RepoSkill } from "../skills";
import type { RoleBinding } from "../skill-library";
import { judge, type Judgment } from "../readiness";
import type { Readiness, RepoKey } from "../web";

/** How much each part of a draft may hold, in characters, and how many items a list may have. */
export const DRAFT_LIMITS = {
  /** The person's own words. */
  text: 4_000,
  title: 120,
  description: 3_000,
  reason: 200,
  doneWhen: 8,
  item: 200,
  gaps: 3,
  gap: 240,
  figmaUrl: 500,
} as const;

/** Linear's Free plan holds this many tickets. Archived ones do not count. */
export const LINEAR_FREE_TICKETS = 250;

/** A Figma link: https, on figma.com, one line. */
export const FIGMA_URL = /^https:\/\/(?:www\.)?figma\.com\/\S{1,480}$/;

/** POST /api/drafts */
export interface DraftRequest {
  /**
   * 12 lowercase hex digits, made by the page for each draft it asks for. The same request sent
   * again names the same draft, so it never starts a second task.
   */
  draftId: string;
  /** What the person wants, in their words. May be empty when a ticket is named. */
  text: string;
  /** Start from this Linear ticket: saving then updates it. The Fix flow. */
  ticketKey?: string;
  /** Kept as text in the ticket. */
  figmaUrl?: string;
  /** The repositories the person picked. Empty: Autopilot picks. */
  repos: RepoKey[];
}

/**
 * What POST /api/drafts answers: the id it was sent. The id is also the id of the worker task
 * that drafts it, so the task's events are the run's events under that id.
 */
export interface DraftStarted {
  draftId: string;
}

export interface DraftRepo {
  repo: RepoKey;
  /** Why this repository: "the order handler returns the 500". */
  reason: string;
}

/** Something a coding run would need that the ticket does not say, and how to add it. */
export interface DraftGap {
  text: string;
  fix: string;
}

/** The parts of a draft a person may change before it goes to Linear. */
export interface DraftFields {
  title: string;
  /** What the ticket says, without the done-when list. */
  description: string;
  /** Empty: none was named, and a plan picks them once the ticket starts. */
  repos: DraftRepo[];
  doneWhen: string[];
  figmaUrl: string | null;
}

export interface TicketDraft extends DraftFields {
  /** By the backlog's rules, on what the ticket will say. */
  readiness: Readiness;
  /** Why, in a few words. */
  reason: string;
  gaps: DraftGap[];
}

/** GET /api/drafts/:id */
export interface DraftState {
  draftId: string;
  state: "drafting" | "ready" | "failed";
  /** Set once it is ready. */
  draft: TicketDraft | null;
  /** Why it failed, in words for the person. */
  error: string | null;
  /** What the person asked for, so a page opened again shows it. */
  asked: { text: string; figmaUrl: string | null; repos: RepoKey[]; picked: boolean };
  /**
   * The ticket it starts from: saving updates that ticket. Null for new tickets. Its state and
   * children count in its readiness, as they do on the backlog.
   */
  ticket: { key: string; title: string; url: string; stateType: string; children: number } | null;
  /** Set once tickets were made from it. */
  created: CreatedTickets | null;
  /**
   * What the tickets say, once saving has begun: the draft can no longer change, and the
   * save is finished with these. Null before the first save.
   */
  savedFields: DraftFields | null;
  /** ISO 8601 */
  startedAt: string;
  /** ISO 8601 */
  generatedAt: string;
}

/**
 * POST /api/tickets: Create and start (`start`), or Save to Linear only. POST /api/tickets/:key
 * takes the same, for the ticket the draft started from.
 */
export interface SaveDraftRequest {
  draftId: string;
  /**
   * The draft as the person left it. Left out to finish a save that has begun: its fields are
   * used. Once saving has begun, fields that differ from them are refused.
   */
  draft?: DraftFields;
  start: boolean;
}

export interface CreatedTicket {
  key: string;
  url: string;
  repo: RepoKey | null;
  /**
   * It carries the autopilot label: it was sent to Autopilot, as Send on Home does. Its run
   * starts when Autopilot takes it up, and not before. A feature's parent is never sent.
   */
  sent: boolean;
}

/**
 * What saving a draft made or changed in Linear. The tickets are made first, none of them
 * sent, and then each one is sent in turn, so a failure part way says which went and which
 * did not.
 */
export interface CreatedTickets {
  /** With two or more repositories: the feature the tickets belong to. It never runs itself. */
  parent: CreatedTicket | null;
  /** The tickets a run works on: one per repository, or the one ticket. */
  tickets: CreatedTicket[];
  /** Why a ticket that was to be sent was not, in words for the person. Null when none is. */
  notSent: string | null;
}

/** GET /api/tickets/:key: one ticket, as the Send sheet and the Fix flow show it. */
export interface TicketView {
  key: string;
  title: string;
  description: string;
  url: string;
  /** The repository its title names. Null: a plan picks them. */
  repo: RepoKey | null;
  readiness: Readiness;
  reason: string;
  /** Done, cancelled or a duplicate. */
  closed: boolean;
  /** It carries the autopilot label: it is with Autopilot already. */
  labelled: boolean;
  /** ISO 8601 */
  generatedAt: string;
  /**
   * Team, step 2: who it is assigned to in Linear, by the name Linear gives; null when nobody is.
   * Left out when not known.
   */
  assignee?: string | null;
  /** Sending it assigns it to the person in Linear: it is unassigned, and they have a Linear account linked. */
  assignsYou?: boolean;
}

/** A library skill on the Send sheet: its name, and one line on what it is for. */
export interface LibrarySkillOption {
  name: string;
  summary: string;
}

/** GET /api/repos/:repo/skills: a repository's skills, as its default branch has them. */
export interface RepoSkills {
  repo: RepoKey;
  /** The repository's own skills: the Send sheet's group "This repository". */
  skills: RepoSkill[];
  /**
   * Autopilot's library skills switched on for the repository: the group "Autopilot". Left out by
   * a control function from before skills were Autopilot's.
   */
  library?: LibrarySkillOption[];
  /**
   * The imported skills switched on for the repository and live in the library, by name: the
   * group "Imported". Left out when none, and by a control function from before.
   */
  imported?: ImportedSkillOption[];
  /** The library skill "Autopilot decides" falls to when the repository has no skill of its own. */
  defaultSkill?: string;
  /** The imported skill "Autopilot decides" falls to before `defaultSkill`: one of `imported`. Left out when none. */
  defaultImport?: string;
  /** The Send sheet's Model and Effort before a person picks: the repository's author binding. */
  author?: RoleBinding;
  /** ISO 8601 */
  generatedAt: string;
}

/**
 * An imported skill in the Send sheet's group "Imported". Its name and summary are the outside
 * world's words: shown as text only, bounded as the library bounds them.
 */
export interface ImportedSkillOption {
  name: string;
  /** The one line of what it is for, as the library's row shows it. */
  summary: string;
  /** Where it comes from, owner/name. */
  source: string;
  /** The commit it is pinned to, whole. */
  commit: string;
}

/** GET /api/linear/usage */
export interface LinearUsage {
  /** The workspace's tickets that count against the plan, counted now. */
  used: number;
  /** There are more than were counted: `used` is as many as were. */
  more: boolean;
  limit: number;
  /** Linear records this account as each ticket's creator: the API key's owner. Null: no name. */
  creator: string | null;
  /** ISO 8601 */
  generatedAt: string;
}

/**
 * What a draft task is given when it asks for its input. Between the control function and the
 * worker: the web app never sees it.
 */
export interface DraftInput {
  kind: "draft";
  draftId: string;
  text: string;
  figmaUrl: string | null;
  ticket: { key: string; title: string; description: string } | null;
  /** The person picked these. False: Autopilot picks among them. */
  picked: boolean;
  repos: {
    key: RepoKey;
    owner: string;
    name: string;
    what: string;
    cloneUrl: string;
    defaultBranch: string;
  }[];
  /** Reads those repositories and writes to none. */
  github: { token: string; expiresAt: string };
}

/** What a draft task reports when it ends. */
export type DraftOutcome =
  | {
      status: "ready";
      draft: Pick<DraftFields, "title" | "description" | "repos" | "doneWhen"> & { gaps: DraftGap[] };
    }
  | { status: "failed"; summary: string };

/** The done-when items as the ticket lists them: one line each, empties dropped. */
export function doneWhenItems(items: readonly string[]): string[] {
  return items.map((item) => item.replace(/\s+/g, " ").trim()).filter((item) => item !== "");
}

/**
 * What a ticket made from a draft says. `where` is the paragraph on the repositories, which
 * the server writes in; the readiness rules read the text without it, as the screen does.
 */
export function draftText(
  draft: Pick<DraftFields, "description" | "doneWhen" | "figmaUrl">,
  where?: string,
): string {
  const parts: string[] = [];
  const description = draft.description.trim();
  if (description !== "") parts.push(description);
  if (where) parts.push(where);
  if (draft.figmaUrl) parts.push(`Figma: ${draft.figmaUrl}`);
  const items = doneWhenItems(draft.doneWhen);
  if (items.length > 0) parts.push(["Done when:", ...items.map((item) => `- [ ] ${item}`)].join("\n"));
  return parts.join("\n\n");
}

/**
 * The backlog's rules, on a draft. A new ticket is judged as one not started and with no
 * children; a ticket the draft starts from brings its own.
 */
export function judgeDraft(
  draft: Pick<DraftFields, "title" | "description" | "doneWhen" | "figmaUrl">,
  from: { stateType: string; children: number } = { stateType: "unstarted", children: 0 },
): Judgment {
  return judge({ title: draft.title, description: draftText(draft), ...from });
}
