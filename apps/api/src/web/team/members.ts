import { isRecord, repositories, type MembersAccess, type NoAccessWhy, type Role } from "@autopilot/core";
import type { WebConfig } from "../../config";
import { safeReason } from "../../errors";
import { setupApp } from "../../first-run";
import type { Deps } from "../../ports";
import { moveStamp, sinceChange } from "../../stamp";

/**
 * Who may come in: the accounts set at install (WEB_ADMIN_IDS, always admins) and the members of
 * the install's GitHub organization (teamOrg), read with the App's Members permission.
 * Owners of the organization are admins; everyone else in it is a member.
 *
 * The tick reads the organization's members once a minute and keeps them in the bucket, so each
 * call is checked against a list at most a minute or two old. Each copy keeps what it read of the
 * bucket for a minute, and reads it again when the change stamp moves. A list GitHub has not
 * renewed for over an hour is not trusted: then only the accounts set at install come in, until
 * GitHub answers again. Sign-in asks GitHub about the one account at once (signin.ts), so a person
 * added a minute ago comes in straight away.
 */

export const MEMBERS_KEY = "config/team-members.json";
/** The tick asks GitHub at most this often. */
export const MEMBERS_READ_MS = 60_000;
/** A copy keeps what it read of the bucket this long. */
export const MEMBERS_KEEP_MS = 60_000;
/** A list older than this is not trusted: only the accounts set at install come in. */
export const MEMBERS_TRUSTED_MS = 60 * 60_000;

/** One member as kept. `checkedAt`: sign-in asked GitHub about them after the whole list was read. */
export interface KeptMember {
  id: number;
  login: string;
  avatarUrl: string | null;
  checkedAt?: string;
}

/** The organization's members as the bucket keeps them. */
export interface KeptMembers {
  v: 1;
  org: string;
  /** When GitHub last gave the whole list, ISO. The epoch: never; only accounts checked at sign-in are in it. */
  readAt: string;
  access: MembersAccess;
  /** The owners, by GitHub id: admins. */
  owners: number[];
  /** Everyone in the organization, owners too. Empty without the Members permission. */
  members: KeptMember[];
  /**
   * Whether the App asks for the Email addresses permission, and its permissions page in GitHub.
   * Left out by a list from before, or when GitHub did not say (team/link.ts).
   */
  emails?: { asked: boolean; url: string };
}

/** May come in, as an admin or a member, or is refused, with why. */
export type Entry = { role: Role; fixed: boolean } | { refused: NoAccessWhy };

/**
 * The organization whose members come in: the account the install's GitHub App belongs to, when
 * setup made that App and it is still the one in use. Setup's App is private, so GitHub installs
 * it on its owner's account alone, and every repository it can work on is that account's; the
 * order of Settings, Repositories changes nothing. Its id unreadable for a moment, it is still
 * taken. Otherwise (an install set up without setup, as production is, or another App put in its
 * place in Settings) the owner of the first repository there, as before. None until one is
 * known: then only the accounts set at install come in.
 */
export async function teamOrg(deps: Deps): Promise<string> {
  const app = setupApp(deps);
  if (app) {
    const inUse = await deps.secrets().then(
      (secrets) => secrets.githubAppId,
      () => null,
    );
    if (inUse === null || inUse === String(app.id)) return app.owner;
  }
  return repositories()[0]?.owner ?? "";
}

const NEVER = new Date(0).toISOString();

const isMember = (value: unknown): value is KeptMember =>
  isRecord(value) &&
  typeof value.id === "number" &&
  typeof value.login === "string" &&
  (value.avatarUrl === null || typeof value.avatarUrl === "string") &&
  (value.checkedAt === undefined || typeof value.checkedAt === "string");

const isAccess = (value: unknown): value is MembersAccess =>
  isRecord(value) &&
  (value.state === "granted" || ((value.state === "not-asked" || value.state === "not-approved") && typeof value.url === "string"));

/** The kept list, or null when what is there is not one. */
export function membersOf(value: unknown): KeptMembers | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.org !== "string" || typeof value.readAt !== "string") return null;
  if (!isAccess(value.access) || !Array.isArray(value.owners) || !Array.isArray(value.members)) return null;
  if (!value.owners.every((id) => typeof id === "number") || !value.members.every(isMember)) return null;
  return value as unknown as KeptMembers;
}

/** The kept list as the bucket has it, with its tag. Throws when the bucket does not answer. */
async function readKept(deps: Deps): Promise<{ doc: KeptMembers | null; etag: string | null }> {
  const objects = deps.ui.team.objects;
  if (!objects) return { doc: null, etag: null };
  const read = await objects.getJsonTagged(MEMBERS_KEY);
  if (!read) return { doc: null, etag: null };
  const doc = membersOf(read.value);
  return { doc: doc && doc.org === (await teamOrg(deps)) ? doc : null, etag: read.etag };
}

/**
 * The kept list, as this copy knows it: read again after a minute, or once the change stamp
 * moved. When the bucket does not answer, what was read last is used: its age still counts.
 */
export async function keptMembers(deps: Deps): Promise<KeptMembers | null> {
  const memory = deps.webMemory;
  const held = memory.members;
  if (held && deps.now() - held.at < MEMBERS_KEEP_MS && sinceChange(deps, held.at)) return held.doc;
  try {
    const { doc } = await readKept(deps);
    memory.members = { at: deps.now(), doc };
    return doc;
  } catch (error) {
    deps.recent.note("team", `who is in ${await teamOrg(deps)} could not be read from the bucket: ${safeReason(error)}`);
    return held?.doc ?? null;
  }
}

const trusted = (at: string | undefined, now: number) => at !== undefined && now - Date.parse(at) <= MEMBERS_TRUSTED_MS;

/** Whether an account not set at install may come in, by the kept list. */
export function entryOf(kept: KeptMembers | null, id: number, now: number): Entry {
  if (kept === null) return { refused: "unread" };
  if (kept.access.state !== "granted") return { refused: "install-only" };
  const member = kept.members.find((one) => one.id === id);
  const listFresh = kept.readAt !== NEVER && trusted(kept.readAt, now);
  if (!member) return { refused: listFresh ? "not-member" : "unread" };
  if (!listFresh && !trusted(member.checkedAt, now)) return { refused: "unread" };
  return { role: kept.owners.includes(id) ? "admin" : "member", fixed: false };
}

/** Without a bucket no list can be kept: only the accounts set at install come in. */
export const NO_LIST: Entry = { refused: "install-only" };

/** Whether a signed-in account may come in now, and as what. The accounts set at install always do. */
export async function letIn(deps: Deps, web: WebConfig, id: number): Promise<Entry> {
  if (web.adminIds.includes(id)) return { role: "admin", fixed: true };
  if (!deps.ui.team.objects) return NO_LIST;
  return entryOf(await keptMembers(deps), id, deps.now());
}

/** The same people with the same roles, and the same access: what the screens show of the list. */
function sameTeam(a: KeptMembers | null, b: KeptMembers): boolean {
  if (a === null || a.access.state !== b.access.state || a.emails?.asked !== b.emails?.asked) return false;
  const shape = (doc: KeptMembers) =>
    JSON.stringify(
      doc.members
        .map((one) => [one.id, one.login, doc.owners.includes(one.id)] as const)
        .sort((x, y) => x[0] - y[0]),
    );
  return shape(a) === shape(b);
}

/** What the organization grants, as Settings, Team shows it. */
function accessOf(org: string, access: Awaited<ReturnType<Deps["ui"]["team"]["orgAccess"]>>): MembersAccess {
  if (access === null) return { state: "not-approved", url: `https://github.com/organizations/${encodeURIComponent(org)}/settings/installations` };
  if (access.members) return { state: "granted" };
  return access.asksMembers ? { state: "not-approved", url: access.installationUrl } : { state: "not-asked", url: access.permissionsUrl };
}

/**
 * Reads the organization's members from GitHub and keeps them, at most once a minute (by this
 * copy, and not when another copy did within the minute). Moves the change stamp when someone
 * joined, left or changed role. Never fails: what was kept stays, and ages. Gives a few words for
 * the tick when the team changed.
 */
export async function refreshMembers(deps: Deps): Promise<string> {
  if (deps.env.web.state !== "on") return "";
  const team = deps.ui.team;
  const objects = team.objects;
  if (!objects) return "";
  const memory = deps.webMemory;
  const now = deps.now();
  if (memory.membersReadAt !== undefined && now - memory.membersReadAt < MEMBERS_READ_MS) return "";
  memory.membersReadAt = now;
  const org = await teamOrg(deps);
  if (!org) return "";
  try {
    const before = await readKept(deps);
    if (before.doc && before.doc.readAt !== NEVER && now - Date.parse(before.doc.readAt) < MEMBERS_READ_MS) {
      memory.members = { at: now, doc: before.doc };
      return "";
    }
    const found = await team.orgAccess(org);
    const access = accessOf(org, found);
    const listed = found?.members ? await team.orgMembers(found.installationId, org) : [];
    const next: KeptMembers = {
      v: 1,
      org,
      readAt: new Date(now).toISOString(),
      access,
      owners: listed.filter((one) => one.owner).map((one) => one.id),
      members: listed.map(({ id, login, avatarUrl }) => ({ id, login, avatarUrl })),
      ...(typeof found?.asksEmails === "boolean" ? { emails: { asked: found.asksEmails, url: found.permissionsUrl } } : {}),
    };
    const written = await objects.putJsonIf(MEMBERS_KEY, next, before.etag === null ? { ifNoneMatch: "*" } : { ifMatch: before.etag });
    // Another copy wrote it meanwhile: theirs stands.
    if (written === null) return "";
    memory.members = { at: deps.now(), doc: next };
    if (sameTeam(before.doc, next)) return "";
    await moveStamp(deps);
    return access.state === "granted" ? `team: ${next.members.length} in ${org}` : `team: ${org}'s members cannot be read (${access.state})`;
  } catch (error) {
    deps.recent.note("team", `who is in ${org} could not be read: ${safeReason(error)}`);
    return "";
  }
}

/**
 * Puts an account GitHub just said is a member into the kept list, with its role, so that its
 * next call comes in without waiting for the tick. Tries a few times when another write comes
 * between. Never fails: the tick puts it there within a minute anyway.
 */
export async function keepMember(deps: Deps, member: { id: number; login: string; avatarUrl: string | null; owner: boolean }): Promise<void> {
  const objects = deps.ui.team.objects;
  if (!objects) return;
  const org = await teamOrg(deps);
  if (!org) return;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await readKept(deps);
      const base: KeptMembers =
        before.doc && before.doc.access.state === "granted"
          ? before.doc
          : { v: 1, org, readAt: NEVER, access: { state: "granted" }, owners: [], members: [] };
      const checkedAt = new Date(deps.now()).toISOString();
      const next: KeptMembers = {
        ...base,
        owners: member.owner ? [...new Set([...base.owners, member.id])] : base.owners.filter((id) => id !== member.id),
        members: [...base.members.filter((one) => one.id !== member.id), { id: member.id, login: member.login, avatarUrl: member.avatarUrl, checkedAt }],
      };
      const written = await objects.putJsonIf(MEMBERS_KEY, next, before.etag === null ? { ifNoneMatch: "*" } : { ifMatch: before.etag });
      if (written !== null) {
        deps.webMemory.members = { at: deps.now(), doc: next };
        return;
      }
    }
  } catch (error) {
    deps.recent.note("team", `${member.login} could not be added to the kept members: ${safeReason(error)}`);
  }
}
