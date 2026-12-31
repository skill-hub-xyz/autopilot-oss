import type { RepoKind } from "./repos";

/**
 * What a coding run may find out beyond its own repository before it asks the person
 * (docs/how-it-works.md, "What a run can look up and read"). Two tools of the session's own MCP
 * server, beside `ask` and `plan`:
 *
 * - `ticket`: what Autopilot holds on another ticket of the team, as text (its card): the ticket,
 *   where it stands, its pull requests with Autopilot's kept explanation, its approved plan, its
 *   questions and answers. The control function builds it from what the ticket's page reads.
 * - `repository`: a read-only copy of another repository in Settings, at its default branch or at
 *   the head of a pull request Autopilot holds for a ticket. The worker's runner makes it with a
 *   token that can only read that repository, which Claude Code never sees.
 *
 * The order the run is told: look the ticket up, then read the code, then ask. No server is
 * started or called, and the run still changes only its own repository.
 */
export const CONTEXT_LIMITS = {
  /** Lookups of tickets in one run. A key asked again is answered from the worker's memory, and not counted. */
  lookups: 30,
  /** Copies of other repositories in one run: one for each repository and ref. */
  copies: 6,
  /** Why Claude reads a repository, in characters: one line a person reads. */
  why: 200,
  /** One ticket's card, whole, in characters. */
  card: 24_000,
  /** The tickets linked to the run's own that its input lists. */
  linked: 12,
  /** The longest one copy's clone may take. */
  cloneMs: 5 * 60_000,
  /** The largest a copy may be on disk, in bytes: a larger one is refused. */
  copyBytes: 1_500_000_000,
} as const;

/** How a ticket is linked to the run's own: Linear's parent, blocks and related links, and Autopilot's own waits. */
export type LinkHow = "parent" | "blocked_by" | "related" | "started_after";
/** Where a linked ticket stands in Autopilot. */
export type LinkStands = "merged" | "pull_open" | "in_flight" | "not_worked";

export const LINK_HOWS: readonly LinkHow[] = ["parent", "blocked_by", "related", "started_after"];
export const LINK_STANDS: readonly LinkStands[] = ["merged", "pull_open", "in_flight", "not_worked"];

/** One ticket linked to the run's own (RunInput.linked): a line each, no card text. */
export interface LinkedTicket {
  key: string;
  title: string;
  how: LinkHow;
  stands: LinkStands;
}

/** How each link is said to Claude. */
export const LINK_WORDS: Record<LinkHow, string> = {
  parent: "this ticket is a part of it, in Linear",
  blocked_by: "blocks this ticket, in Linear",
  related: "related to this ticket, in Linear",
  started_after: "this ticket starts after it, in Autopilot",
};

/** Where each stands, in words. */
export const STANDS_WORDS: Record<LinkStands, string> = {
  merged: "merged",
  pull_open: "pull request open",
  in_flight: "in flight",
  not_worked: "not worked by Autopilot",
};

/** Another repository in Settings that a run may read (RunInput.others): its short name, its kind, and what it holds. */
export interface OtherRepository {
  /** The short name Settings gives it, such as "backend": what the repository tool takes. */
  name: string;
  kind: RepoKind;
  what: string;
}

/** What a kind of repository holds, in words. */
export const KIND_WORDS: Record<RepoKind, string> = {
  backend: "backend",
  mobile: "mobile app",
  web: "web app",
  other: "other",
};

/** A ticket's key, as the tools take it. */
export const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-[1-9]\d{0,6}$/;

/** POST /runs/ticket's answer: the card, or why there is none, in words Claude can act on. */
export type TicketLookup = { card: string } | { refused: string };

/** POST /runs/repository's body. */
export interface RepositoryAsk {
  name: string;
  why: string;
  pull?: number;
}

/** Which commit a copy is made at: the default branch's head, or a pull request's head. */
export type CopyRef = { branch: string } | { pull: number };

/**
 * POST /runs/repository's answer: where to clone from, at what, with a token that can only read
 * that one repository. Only the worker's runner holds it. Or why not, in words Claude can act on.
 */
export type RepositoryGrant =
  | {
      /** The short name Settings gives it. */
      name: string;
      owner: string;
      /** Its name on GitHub. */
      repo: string;
      cloneUrl: string;
      ref: CopyRef;
      token: string;
      expiresAt: string;
    }
  | { refused: string };

/** A read of another repository, as the run's record keeps it before the token is given. */
export interface RunRead {
  /** owner/name. */
  repo: string;
  /** The branch it was read at, or "pull/<n>". */
  ref: string;
  why: string;
  /** Epoch ms. */
  at: number;
}

/** The most reads one run's record keeps. */
export const RECORD_READS = 20;

/** A ref as the record and the steps say it. */
export const refWord = (ref: CopyRef): string => ("pull" in ref ? `pull/${ref.pull}` : ref.branch);

/** The reason for a read as kept and shown: one line, cut to CONTEXT_LIMITS.why. Null when it says nothing. */
export function whyOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (flat === "") return null;
  return flat.length > CONTEXT_LIMITS.why ? `${flat.slice(0, CONTEXT_LIMITS.why - 1).trimEnd()}…` : flat;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** RunInput.linked as handed, checked: what does not read is left out. Undefined when nothing does. */
export function readLinked(value: unknown): LinkedTicket[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const linked: LinkedTicket[] = [];
  for (const one of value.slice(0, 100)) {
    if (linked.length >= CONTEXT_LIMITS.linked) break;
    if (!isRecord(one) || typeof one.key !== "string" || !TICKET_KEY.test(one.key) || typeof one.title !== "string") continue;
    if (!(LINK_HOWS as readonly unknown[]).includes(one.how) || !(LINK_STANDS as readonly unknown[]).includes(one.stands)) continue;
    linked.push({ key: one.key, title: one.title.slice(0, 300), how: one.how as LinkHow, stands: one.stands as LinkStands });
  }
  return linked.length > 0 ? linked : undefined;
}

/** RunInput.others as handed, checked: what does not read is left out. Undefined when nothing does. */
export function readOthers(value: unknown): OtherRepository[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kinds: readonly unknown[] = ["backend", "mobile", "web", "other"];
  const others: OtherRepository[] = [];
  for (const one of value.slice(0, 20)) {
    if (!isRecord(one) || typeof one.name !== "string" || !REPO_NAME.test(one.name) || !kinds.includes(one.kind)) continue;
    others.push({ name: one.name, kind: one.kind as RepoKind, what: typeof one.what === "string" ? one.what.slice(0, 300) : "" });
  }
  return others.length > 0 ? others : undefined;
}

/** A read as kept, checked. Null when it is not one. */
export function readRunRead(value: unknown): RunRead | null {
  if (!isRecord(value)) return null;
  const { repo, ref, why, at } = value;
  if (typeof repo !== "string" || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo)) return null;
  if (typeof ref !== "string" || !/^[\w./-]{1,200}$/.test(ref)) return null;
  const said = whyOf(why);
  if (said === null || typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  return { repo, ref, why: said, at: Math.round(at) };
}
