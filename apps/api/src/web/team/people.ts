import {
  EMAIL_HASH,
  isRecord,
  isSignInKind,
  type DroppedLink,
  type LinearChoices,
  type LinearLink,
  type LinearLinkHow,
  type LinearPerson,
  type MatchBasis,
  type MatchConfidence,
  type Role,
  type SignInKind,
  type TeamLink,
  type TeamPerson,
  type Unlinked,
} from "@autopilot/core";
import type { LinearTeamPerson } from "@autopilot/connectors/linear";
import type { WebConfig } from "../../config";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import type { EmailKind } from "./match";
import type { KeptMembers } from "./members";

/**
 * Each person Autopilot knows, by GitHub's number for their account (it stays when the account is
 * renamed): their name and picture as GitHub last gave them at sign-in, when they last signed in,
 * their Linear account, and what GitHub said of their emails, each as a keyed hash (never the
 * email), to match their Linear account by. Plain settings, no secret, in the bucket.
 *
 * A write reads the document, changes one person and writes it only if it is still the version
 * read, trying again otherwise, so two sign-ins at once do not lose each other.
 */

export const PEOPLE_KEY = "config/people.json";
/** The Linear team's people are read again after this long, per copy. */
export const LINEAR_PEOPLE_KEEP_MS = 5 * 60_000;
const WRITE_TRIES = 5;

/** A Linear link as kept: the account as Linear last gave it, and how the link came about. */
export interface KeptLink {
  account: LinearPerson;
  how: LinearLinkHow;
  by: string | null;
  at: string;
  confidence?: MatchConfidence;
  basis?: MatchBasis;
  confirmedPick?: string;
}

/** What GitHub said of a person's emails at their last sign-in: each as its keyed hash (core's emailHash). */
export interface KeptEmails {
  emails: { hash: string; kind: EmailKind }[];
  /** GitHub let Autopilot read their verified emails. */
  read: boolean;
  /** ISO 8601 */
  at: string;
}

export interface KeptPerson {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  linear: KeptLink | null;
  lastSignedInAt: string | null;
  /** Left out: they have not signed in since matching began. */
  github?: KeptEmails;
  /** An admin set them to Not linked: no match links them. */
  noLink?: { by: string; at: string } | null;
  /** The link Autopilot took off, while they have none. */
  dropped?: DroppedLink | null;
  /**
   * Their own Claude token (Team, step 3), as may be shown: never the value, which is kept only in
   * their secret (claude-token.ts). Left out, or null: none saved.
   */
  claude?: KeptClaudeToken | null;
  /** When they dismissed Home's welcome for their own Claude token (claude-token.ts). Left out: never. */
  tokenCard?: { dismissedAt: string };
  /**
   * Whether Autopilot acts as them on GitHub (github-token.ts), as may be shown: never the
   * permission itself, which is kept only in their own secret. Left out: none is kept.
   */
  actsAs?: KeptActsAs;
}

/** What is kept of a person's GitHub permission: what may be shown of it. */
export interface KeptActsAs {
  /** "connected": the pair is in their secret. "sign-in-again": GitHub stopped taking it, and it was dropped. */
  state: "connected" | "sign-in-again";
  /** The GitHub account it is of. */
  login: string;
  /** ISO 8601: connected since; or when GitHub stopped taking it. */
  since: string;
  /** The last "who am I" asked with it: when, and whether GitHub answered as them. */
  check: { at: string; ok: boolean } | null;
}

/** What is kept of a person's own Claude token: what may be shown, and its tests. */
export interface KeptClaudeToken {
  last4: string;
  /** The kind its shape said at the save. Null: neither shape. */
  kind: SignInKind | null;
  /** ISO 8601: when it was saved. */
  at: string;
  proof: "unproven" | "proven" | "failed";
  /** The last test in a worker: started, and what it said once it reported. */
  test: OwnTest | null;
  /** The kind a run of theirs saw in use, with when (epoch ms): newer than the save's. */
  seen?: { kind: SignInKind; at: number };
}

export interface OwnTest {
  runId: string;
  startedAt: string;
  last?: { runId: string; at: string; ok: boolean; detail: string };
}

export interface PeopleDoc {
  v: 1;
  people: Record<string, KeptPerson>;
}

const textOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";

const isLinearPerson = (value: unknown): value is LinearPerson =>
  isRecord(value) && typeof value.id === "string" && typeof value.name === "string" && textOrNull(value.email) && textOrNull(value.avatarUrl);

const HOWS: readonly LinearLinkHow[] = ["email", "name", "login", "admin", "self"];
const BASES: readonly MatchBasis[] = ["verified-email", "public-email", "commit-email", "name", "login"];

const isLink = (value: unknown): value is KeptLink =>
  isRecord(value) &&
  isLinearPerson(value.account) &&
  HOWS.includes(value.how as LinearLinkHow) &&
  textOrNull(value.by) &&
  typeof value.at === "string";

const isKeptPerson = (value: unknown): value is KeptPerson =>
  isRecord(value) &&
  typeof value.login === "string" &&
  textOrNull(value.name) &&
  textOrNull(value.avatarUrl) &&
  (value.linear === null || isLink(value.linear)) &&
  textOrNull(value.lastSignedInAt);

/** A link as kept, with only what it may hold. */
function linkOf(value: KeptLink): KeptLink {
  const { account, how, by, at, confidence, basis, confirmedPick } = value;
  return {
    account: asLinearPerson(account),
    how,
    by,
    at,
    ...(confidence === "sure" || confidence === "likely" ? { confidence } : {}),
    ...(BASES.includes(basis as MatchBasis) ? { basis } : {}),
    ...(typeof confirmedPick === "string" ? { confirmedPick } : {}),
  };
}

function emailsOf(value: unknown): KeptEmails | undefined {
  if (!isRecord(value) || typeof value.read !== "boolean" || typeof value.at !== "string" || !Array.isArray(value.emails)) return undefined;
  const emails = value.emails.flatMap((one) =>
    isRecord(one) && typeof one.hash === "string" && EMAIL_HASH.test(one.hash) && (one.kind === "verified" || one.kind === "public" || one.kind === "commit")
      ? [{ hash: one.hash, kind: one.kind as EmailKind }]
      : [],
  );
  return { emails, read: value.read, at: value.at };
}

const noLinkOf = (value: unknown): { by: string; at: string } | null =>
  isRecord(value) && typeof value.by === "string" && typeof value.at === "string" ? { by: value.by, at: value.at } : null;

const tokenCardOf = (value: unknown): { dismissedAt: string } | null =>
  isRecord(value) && typeof value.dismissedAt === "string" ? { dismissedAt: value.dismissedAt } : null;

/** What is kept of a person's GitHub permission, checked. Null when it is not that: then none is kept. */
export function actsAsOf(value: unknown): KeptActsAs | null {
  if (!isRecord(value) || (value.state !== "connected" && value.state !== "sign-in-again")) return null;
  if (typeof value.login !== "string" || typeof value.since !== "string") return null;
  const check = value.check;
  return {
    state: value.state,
    login: value.login,
    since: value.since,
    check: isRecord(check) && typeof check.at === "string" && typeof check.ok === "boolean" ? { at: check.at, ok: check.ok } : null,
  };
}

const droppedOf = (value: unknown): DroppedLink | null =>
  isRecord(value) && isLinearPerson(value.account) && (value.was === "pick" || value.was === "match") && typeof value.at === "string"
    ? { account: asLinearPerson(value.account), was: value.was, at: value.at }
    : null;

/** A Linear person with only what is shown of them. */
export const asLinearPerson = (one: LinearPerson): LinearPerson => ({ id: one.id, name: one.name, email: one.email, avatarUrl: one.avatarUrl });

function testOf(value: unknown): OwnTest | null {
  if (!isRecord(value) || typeof value.runId !== "string" || typeof value.startedAt !== "string") return null;
  const last = value.last;
  const kept =
    isRecord(last) && typeof last.runId === "string" && typeof last.at === "string" && typeof last.ok === "boolean" && typeof last.detail === "string"
      ? { runId: last.runId, at: last.at, ok: last.ok, detail: last.detail }
      : undefined;
  return { runId: value.runId, startedAt: value.startedAt, ...(kept ? { last: kept } : {}) };
}

/** A person's own token as kept, checked. Null when it is not one: then they have none. */
export function claudeOf(value: unknown): KeptClaudeToken | null {
  if (!isRecord(value) || typeof value.last4 !== "string" || typeof value.at !== "string") return null;
  const proof = value.proof === "proven" || value.proof === "failed" ? value.proof : "unproven";
  const seen = value.seen;
  return {
    last4: value.last4.slice(-4),
    kind: isSignInKind(value.kind) ? value.kind : null,
    at: value.at,
    proof,
    test: testOf(value.test),
    ...(isRecord(seen) && isSignInKind(seen.kind) && typeof seen.at === "number" && Number.isFinite(seen.at) ? { seen: { kind: seen.kind, at: seen.at } } : {}),
  };
}

/** The people as kept; a person whose entry is not one is left out. */
export function peopleOf(value: unknown): PeopleDoc {
  const people: Record<string, KeptPerson> = {};
  if (isRecord(value) && value.v === 1 && isRecord(value.people)) {
    for (const [id, person] of Object.entries(value.people)) {
      if (!/^\d{1,15}$/.test(id) || !isKeptPerson(person)) continue;
      // A Skip from before matching is let go: nobody picks their own account any more.
      const { claude, github, noLink, dropped, linear, tokenCard, actsAs, linearSkipped: _skipped, ...rest } = person as KeptPerson & { linearSkipped?: unknown };
      const token = claude === undefined ? null : claudeOf(claude);
      const card = tokenCardOf(tokenCard);
      const emails = emailsOf(github);
      const held = noLinkOf(noLink);
      const off = droppedOf(dropped);
      const acts = actsAs === undefined ? null : actsAsOf(actsAs);
      people[id] = {
        ...rest,
        linear: linear === null ? null : linkOf(linear),
        ...(emails ? { github: emails } : {}),
        ...(held ? { noLink: held } : {}),
        ...(off ? { dropped: off } : {}),
        ...(token === null ? {} : { claude: token }),
        ...(card === null ? {} : { tokenCard: card }),
        ...(acts === null ? {} : { actsAs: acts }),
      };
    }
  }
  return { v: 1, people };
}

/** The people as the bucket has them. Empty without a bucket. Throws when the bucket does not answer. */
export async function readPeople(deps: Deps): Promise<PeopleDoc> {
  const objects = deps.ui.team.objects;
  if (!objects) return { v: 1, people: {} };
  const read = await objects.getJsonTagged(PEOPLE_KEY);
  return peopleOf(read?.value ?? null);
}

/**
 * Changes the people document: `change` gets what is there now and gives the new one, or a
 * refusal in words (nothing is written), and is called again if another write came between.
 * Giving back the very document it got writes nothing. Null: there is no bucket to keep it in.
 */
export async function changePeople(
  deps: Deps,
  change: (doc: PeopleDoc) => PeopleDoc | { refused: string },
): Promise<PeopleDoc | { refused: string } | null> {
  const objects = deps.ui.team.objects;
  if (!objects) return null;
  for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
    const read = await objects.getJsonTagged(PEOPLE_KEY);
    const doc = peopleOf(read?.value ?? null);
    const next = change(doc);
    if ("refused" in next || next === doc) return next;
    const written = await objects.putJsonIf(PEOPLE_KEY, next, read === null ? { ifNoneMatch: "*" } : { ifMatch: read.etag });
    if (written !== null) return next;
  }
  throw new Error("the people kept in the bucket kept changing while they were written");
}

/** A person with nothing known of them yet but who they are. */
export const newPerson = (login: string): KeptPerson => ({
  login,
  name: null,
  avatarUrl: null,
  linear: null,
  lastSignedInAt: null,
});

/**
 * The Linear team's people, kept five minutes by this copy. Null when Linear cannot be read:
 * the screens say so, and nothing that needs them is saved.
 */
export async function linearPeople(deps: Deps): Promise<LinearTeamPerson[] | null> {
  const memory = deps.webMemory;
  const team = deps.env.teamKey;
  const held = memory.linearPeople;
  if (held && held.team === team && deps.now() - held.at < LINEAR_PEOPLE_KEEP_MS) return held.people;
  try {
    const people = await deps.ui.team.linearPeople(team);
    memory.linearPeople = { at: deps.now(), team, people };
    return people;
  } catch (error) {
    deps.recent.note("team", `Linear's people in ${team} could not be read: ${safeReason(error)}`);
    return null;
  }
}

/** Who links to which Linear account, by Linear's id: the GitHub id of each. */
export function linksOf(doc: PeopleDoc): Map<string, number> {
  const links = new Map<string, number>();
  for (const [id, person] of Object.entries(doc.people)) if (person.linear) links.set(person.linear.account.id, Number(id));
  return links;
}

/** The team as the one rule of whose a ticket is reads it (core's whose.ts): each person kept, with their Linear account. */
export function teamLinksOf(doc: PeopleDoc): TeamLink[] {
  return Object.entries(doc.people)
    .map(([id, person]) => ({ id: Number(id), login: person.login, name: person.name, linear: person.linear?.account.id ?? null }))
    .filter((one) => Number.isSafeInteger(one.id) && one.id > 0);
}

/** The link as the screens show it: the account as Linear gives it now, when it can. */
function linkShown(link: KeptLink | null, linear: LinearPerson[] | null): LinearLink | null {
  if (!link) return null;
  const now = linear?.find((one) => one.id === link.account.id);
  return { ...linkOf(link), account: asLinearPerson(now ?? link.account) };
}

/** Why each unlinked person has no link, by GitHub id, as the matching just said (link.ts). */
export type WhyUnlinked = (id: number, kept: KeptPerson | undefined) => Unlinked;

/** One person as the screens show them. */
export function personShown(input: {
  id: number;
  role: Role;
  setAtInstall: boolean;
  member: { login: string; avatarUrl: string | null } | undefined;
  kept: KeptPerson | undefined;
  linear: LinearPerson[] | null;
  /** Given: say why a person has no link (Settings, Team). */
  why?: WhyUnlinked;
}): TeamPerson {
  const { id, kept, member } = input;
  const link = linkShown(kept?.linear ?? null, input.linear);
  return {
    id,
    // GitHub's members list has the login as it is now; sign-in kept it as it was then.
    login: member?.login ?? kept?.login ?? `#${id}`,
    name: kept?.name ?? null,
    avatarUrl: member?.avatarUrl ?? kept?.avatarUrl ?? null,
    role: input.role,
    setAtInstall: input.setAtInstall,
    linear: link,
    ...(link === null && input.why ? { unlinked: input.why(id, kept) } : {}),
    lastSignedInAt: kept?.lastSignedInAt ?? null,
  };
}

/** Everyone who may come in, by GitHub id: the accounts set at install, and the organization's members when the list may be read. */
export function teamIds(web: WebConfig, kept: KeptMembers | null): number[] {
  const members = kept?.access.state === "granted" ? kept.members.map((one) => one.id) : [];
  return [...new Set([...web.adminIds, ...members])];
}

/**
 * Everyone who may come in: the accounts set at install, and the organization's members when
 * the list may be read. Admins first, then by name.
 */
export function teamOf(input: { web: WebConfig; kept: KeptMembers | null; people: PeopleDoc; linear: LinearPerson[] | null; why?: WhyUnlinked }): TeamPerson[] {
  const { web, kept, people, linear } = input;
  const members = new Map((kept?.access.state === "granted" ? kept.members : []).map((one) => [one.id, one]));
  const shown = teamIds(web, kept).map((id) => {
    const fixed = web.adminIds.includes(id);
    const role: Role = fixed || kept?.owners.includes(id) ? "admin" : "member";
    return personShown({ id, role, setAtInstall: fixed, member: members.get(id), kept: people.people[String(id)], linear, ...(input.why ? { why: input.why } : {}) });
  });
  return shown.sort((a, b) => (a.role === b.role ? a.login.localeCompare(b.login) : a.role === "admin" ? -1 : 1));
}

/** The Linear team's people for a picker. */
export const choicesOf = (deps: Deps, people: LinearPerson[] | null): LinearChoices => ({ team: deps.env.teamKey, people: people?.map(asLinearPerson) ?? null });
