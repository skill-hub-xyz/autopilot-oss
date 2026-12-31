import { randomBytes } from "node:crypto";
import {
  GITHUB_DISCONNECTED_SAID,
  GITHUB_DISCONNECT_PATH,
  isRecord,
  repositories,
  verifySession,
  type ActAsWhy,
  type GitHubDisconnected,
  type PersonGitHub,
} from "@autopilot/core";
import {
  GitHubUser,
  GitHubUserError,
  refreshUserGrant,
  type GitHubUserRepo,
  type UserGrant,
  type UserTokenSource,
} from "@autopilot/connectors/github-user";
import { safeReason } from "../../errors";
import { bearerToken, json, type HttpRequest, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { moveStamp } from "../../stamp";
import type { TaggedObjects } from "../ops/port";
import type { WebCall, WebRoute } from "../route";
import { mayKeep } from "./claude-token";
import { letIn } from "./members";
import { changePeople, newPerson, readPeople, type KeptActsAs, type PeopleDoc } from "./people";
import type { OwnTokenSecrets } from "./port";

/**
 * Autopilot acting as a person on GitHub (docs/how-it-works.md, "Acting as the person on GitHub").
 *
 * Sign-in asks GitHub for `offline_access`, so its answer is an access token that ends in eight
 * hours and a refresh token that ends in six months, whatever the App's own setting. For a person
 * the sign-in lets in, the pair is kept in their own secret, `<people's prefix>github/<GitHub id>`:
 * Secrets Manager on AWS, the encrypted secrets on the data volume on a self-host install. That
 * secret holds the pair, when each part ends, and which renewal it is; config/people.json keeps
 * only what may be shown (`actsAs`: the account, since when, the last check). Nothing else ever
 * holds it: not the hand-off between the sign-in's steps, the session, an address, a cookie, an
 * answer, a note, a record, an error or a worker. This file is the one reader of the secret, and
 * no caller is handed the token: `actAsPerson` gives a client that asks for it at each call.
 *
 * Renewal. A token within REFRESH_AHEAD_MS of its end, or answered 401, is renewed before use.
 * Copies of the control function may run at once, and only one may spend a refresh token (GitHub
 * takes each once, and the old access token stops with it). So a renewal holds a lease, one small
 * object per person in the bucket (config/github-grants/<GitHub id>.json), taken and let go only
 * with the bucket's conditional writes; it also says which renewal is the latest. Another copy
 * waits for the lease, then reads the secret until it holds that renewal (Secrets Manager's reads
 * may lag behind a write) and uses the new pair without renewing it again. A renewal GitHub
 * refuses drops the pair, and Settings says "Sign in again".
 *
 * Dropped when the person signs out, presses Disconnect, is no longer let in (left the
 * organization), GitHub refuses a renewal or answers 401 to a fresh token, or 30 days pass with no
 * sign-in (the tick tidies, at most every TIDY_EVERY_MS). The 12-hour session ending does not drop
 * it: Autopilot acts after a long run, with the person away. Keeping or dropping it never fails a
 * sign-in or a sign-out. A drop that meets a renewal at GitHub leaves no pair behind either
 * (dropGrant): the record is what says a pair may be kept, and each side looks at it.
 */

const NOTE = "GitHub as the person";

/** A token this close to its end is renewed before use. */
export const REFRESH_AHEAD_MS = 5 * 60_000;
/** Settings, Your account asks GitHub "who am I" with it when the last check is older than this. */
export const CHECK_EVERY_MS = 10 * 60_000;
/** Kept this long after the person's last sign-in, then dropped. */
export const IDLE_MS = 30 * 24 * 60 * 60_000;
/** How often a copy tidies (idle, left the organization). */
export const TIDY_EVERY_MS = 10 * 60_000;

/** How long a lease lasts, and how a copy waits for one: about 8 seconds in all. */
export const LEASE_MS = 30_000;
const LEASE_WAIT_MS = 250;
const LEASE_TRIES = 32;
/** A sign-in waits less: it is a page a person is looking at. */
const SIGN_IN_LEASE_TRIES = 8;
/** How often, and how far apart, the secret is read while it lags behind the latest renewal. */
const READ_TRIES = 8;
const READ_WAIT_MS = 250;
/** A secret dropped a moment ago may still be being deleted by AWS: a keep tries again a few times. */
const SAVE_TRIES = 3;
const SAVE_WAIT_MS = 1_000;

/** The person's secret, under the people's prefix (which ends with "/"). */
export const githubSecretName = (prefix: string, person: number): string => `${prefix}github/${person}`;
/**
 * The person's lease and latest renewal, in the bucket. The lease is the person's for any change
 * to their own secrets with its record: a save or a removal of their own Claude token takes it
 * too (withPersonLease).
 */
export const grantLockKey = (person: number): string => `config/github-grants/${person}.json`;

/** Where it is kept: the people's secrets, and the bucket for the lease and the record. Null: this install keeps none. */
interface Places {
  secrets: OwnTokenSecrets;
  objects: TaggedObjects;
}

function placesOf(deps: Deps): Places | null {
  const secrets = deps.ui.team.claudeTokens;
  const objects = deps.ui.team.objects;
  return secrets === null || objects === null ? null : { secrets, objects };
}

// ---------------------------------------------------------------------------------------------
// The secret.

/** The pair as kept: which renewal it is (`gen`, from 1), whose, and when it was written. */
interface KeptPair {
  gen: number;
  person: number;
  grant: UserGrant;
  at: number;
}

const pairText = (pair: KeptPair): string =>
  JSON.stringify({
    v: 1,
    gen: pair.gen,
    person: pair.person,
    accessToken: pair.grant.accessToken,
    accessExpiresAt: pair.grant.accessExpiresAt,
    refreshToken: pair.grant.refreshToken,
    refreshExpiresAt: pair.grant.refreshExpiresAt,
    at: pair.at,
  });

const timeOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** The pair a secret's text holds. Null when it holds none. */
function pairOf(text: string | null): KeptPair | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1 || typeof value.accessToken !== "string" || value.accessToken === "") return null;
  if (typeof value.gen !== "number" || !Number.isSafeInteger(value.gen) || typeof value.person !== "number") return null;
  return {
    gen: value.gen,
    person: value.person,
    grant: {
      accessToken: value.accessToken,
      accessExpiresAt: timeOrNull(value.accessExpiresAt),
      refreshToken: typeof value.refreshToken === "string" && value.refreshToken !== "" ? value.refreshToken : null,
      refreshExpiresAt: timeOrNull(value.refreshExpiresAt),
    },
    at: timeOrNull(value.at) ?? 0,
  };
}

const needsRenewal = (grant: UserGrant, now: number) => grant.accessExpiresAt !== null && grant.accessExpiresAt - now <= REFRESH_AHEAD_MS;

/** Whether AWS refused for want of permission. */
const notAllowed = (error: unknown) =>
  error instanceof Error && /AccessDenied|not authori[sz]ed|UnauthorizedOperation/i.test(`${error.name} ${error.message}`);

async function putPair(deps: Deps, places: Places, pair: KeptPair, tries: number): Promise<void> {
  const name = githubSecretName(places.secrets.prefix, pair.person);
  for (let attempt = 1; ; attempt++) {
    try {
      await places.secrets.put(name, pairText(pair), `Autopilot: the GitHub permission of GitHub account ${pair.person}`);
      return;
    } catch (error) {
      // A secret deleted a moment ago may still be being deleted; AWS may fail once. Never for want of permission.
      if (attempt >= tries || notAllowed(error)) throw error;
      await deps.sleep(SAVE_WAIT_MS);
    }
  }
}

/**
 * The pair, once the secret holds renewal `gen` or a later one: Secrets Manager's reads may lag a
 * moment behind a write. Null when there is none. Throws when it is still behind after the wait:
 * a renewal from an older pair would spend a refresh token GitHub no longer takes.
 */
async function readAtLeast(deps: Deps, places: Places, person: number, gen: number): Promise<KeptPair | null> {
  const name = githubSecretName(places.secrets.prefix, person);
  let last: KeptPair | null = null;
  for (let attempt = 0; attempt < READ_TRIES; attempt++) {
    if (attempt > 0) await deps.sleep(READ_WAIT_MS);
    last = pairOf(await places.secrets.read(name));
    if (last !== null && last.gen >= gen) return last;
    if (last === null && gen === 0) return null;
  }
  if (last === null) return null;
  throw new GitHubUserError(0, "the person's latest permission cannot be read yet");
}

// ---------------------------------------------------------------------------------------------
// The lease: one renewal, keep or drop of a person's pair at a time, across every copy.

interface Lease {
  owner: string;
  etag: string;
  until: number;
  /** The latest renewal written, as the lock says it, and as this holder moves it. */
  gen: number;
}

const lockOf = (owner: string | null, until: number | null, gen: number) => ({
  v: 1,
  owner,
  until: until === null ? null : new Date(until).toISOString(),
  gen,
});

const genOf = (value: unknown): number => (isRecord(value) && typeof value.gen === "number" && Number.isSafeInteger(value.gen) && value.gen > 0 ? value.gen : 0);

const free = (value: unknown, now: number): boolean => {
  if (!isRecord(value) || typeof value.owner !== "string" || typeof value.until !== "string") return true;
  const until = Date.parse(value.until);
  return Number.isNaN(until) || until <= now;
};

/** Takes the person's lease, waiting while another copy holds it. Null when it is still held after the wait. */
async function takeLease(deps: Deps, objects: TaggedObjects, person: number, tries = LEASE_TRIES): Promise<Lease | null> {
  const key = grantLockKey(person);
  const owner = randomBytes(8).toString("hex");
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt > 0) await deps.sleep(LEASE_WAIT_MS);
    const now = deps.now();
    const until = now + LEASE_MS;
    const current = await objects.getJsonTagged(key);
    if (current === null) {
      const made = await objects.putJsonIf(key, lockOf(owner, until, 0), { ifNoneMatch: "*" });
      if (made !== null) return { owner, etag: made, until, gen: 0 };
      continue;
    }
    if (!free(current.value, now)) continue;
    const gen = genOf(current.value);
    const taken = await objects.putJsonIf(key, lockOf(owner, until, gen), { ifMatch: current.etag });
    if (taken !== null) return { owner, etag: taken, until, gen };
  }
  return null;
}

/** Lets it go, saying the latest renewal. A lease that cannot be let go runs out by itself. */
async function letGo(deps: Deps, objects: TaggedObjects, person: number, lease: Lease): Promise<void> {
  await objects.putJsonIf(grantLockKey(person), lockOf(null, null, lease.gen), { ifMatch: lease.etag }).catch((error: unknown) => {
    deps.recent.note(NOTE, `a lease could not be let go, and runs out by itself: ${safeReason(error)}`);
    return null;
  });
}

/**
 * How much of the lease must be left for a holder of withPersonLease to write more under it: the
 * clocks of two copies may differ, and a write may take a while to land.
 */
export const LEASE_MARGIN_MS = 10_000;

/**
 * `work`, while this copy holds the person's lease (the one their GitHub permission's renewals
 * take): one change to their own secrets and its record at a time, across every copy, such as a
 * save or a removal of their own Claude token (claude-token.ts). `held` says, before a write that
 * must not land once another copy may hold the lease, whether it is still this copy's with the
 * margin left. Null when another change still holds it after a short wait. Throws when the
 * bucket cannot be asked.
 */
export async function withPersonLease<T>(deps: Deps, objects: TaggedObjects, person: number, work: (held: () => Promise<boolean>) => Promise<T>): Promise<{ done: T } | null> {
  const lease = await takeLease(deps, objects, person);
  if (lease === null) return null;
  const left = () => deps.now() < lease.until - LEASE_MARGIN_MS;
  const held = async () => left() && (await objects.getJsonTagged(grantLockKey(person)).catch(() => null))?.etag === lease.etag && left();
  try {
    return { done: await work(held) };
  } finally {
    await letGo(deps, objects, person, lease);
  }
}

// ---------------------------------------------------------------------------------------------
// Keeping it at sign-in, and dropping it.

/**
 * Keeps the pair GitHub gave at sign-in, for a person the sign-in lets in (the caller decides),
 * in their own secret, and what may be shown of it with them. True when it was kept. Never
 * throws: a sign-in never fails for it, and Settings then says it is not connected.
 */
export async function keepGrant(deps: Deps, who: { id: number; login: string }, grant: UserGrant): Promise<boolean> {
  const places = placesOf(deps);
  if (places === null) return false;
  const name = githubSecretName(places.secrets.prefix, who.id);
  let lease: Lease | null = null;
  try {
    lease = await takeLease(deps, places.objects, who.id, SIGN_IN_LEASE_TRIES);
    if (lease === null) {
      deps.recent.note(NOTE, `${who.login}'s GitHub permission was not kept: another change to it was under way`);
      return false;
    }
    const at = deps.now();
    const pair: KeptPair = { gen: lease.gen + 1, person: who.id, grant, at };
    await putPair(deps, places, pair, SAVE_TRIES);
    lease.gen = pair.gen;
    const now = new Date(at).toISOString();
    await changePeople(deps, (doc) => {
      const person = doc.people[String(who.id)] ?? newPerson(who.login);
      const before = person.actsAs;
      const actsAs: KeptActsAs = {
        state: "connected",
        login: who.login,
        since: before?.state === "connected" && before.login === who.login ? before.since : now,
        // GitHub has just answered "who is this" with it.
        check: { at: now, ok: true },
      };
      return { v: 1, people: { ...doc.people, [String(who.id)]: { ...person, actsAs } } };
    }).catch(async (error: unknown) => {
      // A secret without its record would be used by nothing: taken out again.
      await places.secrets.remove(name).catch(() => false);
      throw error;
    });
    deps.recent.note(NOTE, `kept ${who.login}'s GitHub permission`);
    return true;
  } catch (error) {
    if (notAllowed(error)) deps.webMemory.ownTokensAllowed = { at: deps.now(), allowed: false };
    deps.recent.note(NOTE, `${who.login}'s GitHub permission could not be kept: ${safeReason(error)}`);
    return false;
  } finally {
    if (lease !== null) await letGo(deps, places.objects, who.id, lease);
  }
}

/** Why a pair is dropped, for the notes. */
export type DropWhy =
  | "signed out"
  | "disconnected"
  | "not let in"
  | "left the organization"
  | "no sign-in for 30 days"
  | "GitHub refused it"
  | "another account's"
  | "its secret is missing";

/** What a drop came to: "dropped", nothing was kept ("none"), or AWS or the bucket failed (with why). */
export type Dropped = "dropped" | "none" | { failed: "not-allowed" | "upstream" };

/**
 * Drops a person's pair: their secret deleted, then the record, then the secret deleted once
 * more. `mark` "sign-in-again" leaves one line that GitHub stopped taking it; "gone" leaves
 * nothing. Never throws.
 *
 * It waits for the person's lease, so that a renewal under way usually ends first, but it does not
 * wait longer than a person at a page would: a renewal at GitHub may still be going after the
 * wait, or after its own lease ran out. Nothing is left behind all the same. Such a renewal reads
 * the record after it writes its pair, and takes the pair out again when the record no longer says
 * connected (renew); and one that read the record before it changed wrote its pair before that
 * too, so the second delete here takes it out.
 */
export async function dropGrant(deps: Deps, person: number, login: string, why: DropWhy, mark: "gone" | "sign-in-again" = "gone"): Promise<Dropped> {
  const places = placesOf(deps);
  if (places === null) return "none";
  const lease = await takeLease(deps, places.objects, person).catch(() => null);
  try {
    return await dropHeld(deps, places, person, login, why, mark);
  } finally {
    if (lease !== null) await letGo(deps, places.objects, person, lease);
  }
}

async function dropHeld(deps: Deps, places: Places, person: number, login: string, why: DropWhy, mark: "gone" | "sign-in-again"): Promise<Dropped> {
  const name = githubSecretName(places.secrets.prefix, person);
  let removed: boolean;
  try {
    removed = await places.secrets.remove(name);
  } catch (error) {
    deps.recent.note(NOTE, `${login}'s GitHub permission could not be dropped (${why}): ${safeReason(error)}`);
    return { failed: notAllowed(error) ? "not-allowed" : "upstream" };
  }
  let changed = false;
  try {
    const at = new Date(deps.now()).toISOString();
    await changePeople(deps, (doc) => {
      const one = doc.people[String(person)];
      if (one?.actsAs === undefined) return doc;
      const { actsAs, ...rest } = one;
      changed = true;
      const next = mark === "gone" ? rest : { ...rest, actsAs: { state: "sign-in-again" as const, login: actsAs.login, since: at, check: actsAs.check } };
      return { v: 1, people: { ...doc.people, [String(person)]: next } };
    });
  } catch (error) {
    deps.recent.note(NOTE, `${login}'s GitHub permission was dropped (${why}), but its record was not: ${safeReason(error)}`);
    return { failed: "upstream" };
  }
  if (changed) {
    // A pair a renewal wrote after the first delete, having read the record before it changed.
    try {
      removed = (await places.secrets.remove(name)) || removed;
    } catch (error) {
      deps.recent.note(NOTE, `${login}'s GitHub permission was dropped (${why}), but a renewal's may be left: ${safeReason(error)}`);
      return { failed: notAllowed(error) ? "not-allowed" : "upstream" };
    }
  }
  if (!removed && !changed) return "none";
  deps.recent.note(NOTE, `dropped ${login}'s GitHub permission: ${why}`);
  if (changed) await moveStamp(deps);
  return "dropped";
}

// ---------------------------------------------------------------------------------------------
// Renewing it, and the token a call uses.

/** The App's client id, read once and remembered (as signin.ts does). */
async function appClientId(deps: Deps): Promise<string> {
  const memory = deps.webMemory;
  if (!memory.clientId) memory.clientId = (await (await deps.githubApp()).describe()).clientId;
  return memory.clientId;
}

type Renewed = { token: string } | { why: "not_connected" | "sign_in_again" };

/**
 * A token to use now, renewed under the person's lease when it must be: `used` is one GitHub
 * answered 401 to (null: the kept one is close to its end). When another copy renewed it
 * meanwhile, that copy's new one, with no second renewal. Throws a GitHubUserError when it cannot
 * be said now (the lease stayed held, AWS or GitHub failed): the pair then stands.
 */
async function renew(deps: Deps, places: Places, person: number, login: string, used: string | null): Promise<Renewed> {
  const lease = await takeLease(deps, places.objects, person);
  if (lease === null) throw new GitHubUserError(0, "another renewal of the person's permission is under way");
  try {
    const pair = await readAtLeast(deps, places, person, lease.gen);
    if (pair === null) return { why: "not_connected" };
    const now = deps.now();
    if (used !== null ? pair.grant.accessToken !== used : !needsRenewal(pair.grant, now)) return { token: pair.grant.accessToken };
    const refresh = pair.grant.refreshToken;
    if (refresh === null || (pair.grant.refreshExpiresAt !== null && pair.grant.refreshExpiresAt <= now)) {
      // Nothing to renew it with: used as it is while it lasts and GitHub takes it, then dropped.
      if (used === null && (pair.grant.accessExpiresAt === null || pair.grant.accessExpiresAt > now)) return { token: pair.grant.accessToken };
      await dropHeld(deps, places, person, login, "GitHub refused it", "sign-in-again");
      return { why: "sign_in_again" };
    }
    const clientSecret = (await deps.secrets()).githubAppClientSecret;
    const clientId = await appClientId(deps);
    if (!clientSecret || !clientId) throw new GitHubUserError(0, "sign-in is not set up");
    const answer = await refreshUserGrant({ clientId, clientSecret, refreshToken: refresh }, now, deps.fetchGitHubAsPerson);
    if (answer === "refused") {
      // A newer pair a read lagged behind is not dropped for an older one's refusal.
      const again = pairOf(await places.secrets.read(githubSecretName(places.secrets.prefix, person)).catch(() => null));
      if (again !== null && again.gen > pair.gen) return { token: again.grant.accessToken };
      await dropHeld(deps, places, person, login, "GitHub refused it", "sign-in-again");
      return { why: "sign_in_again" };
    }
    const next: KeptPair = { gen: Math.max(lease.gen, pair.gen) + 1, person, grant: answer, at: deps.now() };
    try {
      await putPair(deps, places, next, SAVE_TRIES);
      lease.gen = next.gen;
      deps.recent.note(NOTE, `renewed ${login}'s GitHub permission`);
    } catch (error) {
      // The old pair no longer works: this call uses the new one, and the next renewal asks the person to sign in again.
      deps.recent.note(NOTE, `${login}'s renewed GitHub permission could not be kept: ${safeReason(error)}`);
    }
    const still = await stillConnected(deps, person);
    if (still !== "connected") {
      // Dropped while GitHub was asked (dropGrant): the new pair is taken out again, and not used.
      await places.secrets.remove(githubSecretName(places.secrets.prefix, person)).catch((error: unknown) => {
        deps.recent.note(NOTE, `${login}'s renewed GitHub permission could not be taken out again: ${safeReason(error)}`);
        return false;
      });
      deps.recent.note(NOTE, `${login}'s renewed GitHub permission was not kept: ${still === "unread" ? "their record could not be read" : "it was dropped meanwhile"}`);
      return { why: still === "sign-in-again" ? "sign_in_again" : "not_connected" };
    }
    return { token: answer.accessToken };
  } finally {
    await letGo(deps, places.objects, person, lease);
  }
}

/**
 * What the person's record says now, read after a renewal wrote its pair: a drop may have come
 * while GitHub was asked. "unread" when the bucket did not answer: then the pair is not kept
 * either, as nothing may be left that no record points at.
 */
async function stillConnected(deps: Deps, person: number): Promise<"connected" | "sign-in-again" | "gone" | "unread"> {
  try {
    return (await readPeople(deps)).people[String(person)]?.actsAs?.state ?? "gone";
  } catch {
    return "unread";
  }
}

/**
 * Where a client gets the person's token at each call: the kept one, renewed when close to its
 * end; after a 401, a renewed one; and when a token it renewed is refused too, nothing (dropped).
 */
function sourceFor(deps: Deps, places: Places, person: number, login: string): UserTokenSource {
  const renewedHere = new Set<string>();
  const signInAgain = () => new GitHubUserError(401, "it no longer takes this person's permission");
  return {
    async token() {
      let pair = pairOf(await places.secrets.read(githubSecretName(places.secrets.prefix, person)));
      if (pair === null) {
        // Kept a moment ago, the secret may not be readable yet: read again, up to the renewal the lease says.
        const gen = genOf((await places.objects.getJsonTagged(grantLockKey(person)))?.value ?? null);
        pair = gen === 0 ? null : await readAtLeast(deps, places, person, gen).catch(() => null);
      }
      if (pair === null) {
        await dropGrant(deps, person, login, "its secret is missing", "sign-in-again");
        throw signInAgain();
      }
      if (!needsRenewal(pair.grant, deps.now())) return pair.grant.accessToken;
      const renewed = await renew(deps, places, person, login, null);
      if ("why" in renewed) throw signInAgain();
      return renewed.token;
    },
    async refused(used) {
      if (renewedHere.has(used)) {
        await dropGrant(deps, person, login, "GitHub refused it", "sign-in-again");
        return null;
      }
      const renewed = await renew(deps, places, person, login, used);
      if ("why" in renewed) return null;
      renewedHere.add(renewed.token);
      return renewed.token;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The one way in for the rest of the code.

/** The person on one repository, or why Autopilot cannot act as them there. */
export type ActAs = { ok: true; github: GitHubUserRepo } | { ok: false; why: ActAsWhy };

/**
 * Act as this person on this repository: a client that does what they do there in their own
 * name (github-user.ts: open a pull request, review, ask for reviews, merge, update the branch,
 * read a pull request), or why not, the same for every caller (core's ACT_AS_WORDS):
 * "not_connected", "sign_in_again" or "no_access" (not let in now, or a repository Autopilot
 * does not work on). A person no longer in the organization has their pair dropped here too.
 *
 * The client never holds the token where a caller can read it, and nothing here hands one to a
 * worker. Its calls fail with a GitHubUserError: `whyNot` says what a screen says of one.
 * Throws when what it needs cannot be read (the bucket).
 */
export async function actAsPerson(deps: Deps, person: { id: number; login: string }, repo: { owner: string; name: string }): Promise<ActAs> {
  const places = placesOf(deps);
  if (places === null) return { ok: false, why: "not_connected" };
  if (deps.env.web.state !== "on") return { ok: false, why: "no_access" };
  const entry = await letIn(deps, deps.env.web.config, person.id);
  if ("refused" in entry) {
    if (entry.refused === "not-member") await dropGrant(deps, person.id, person.login, "left the organization");
    return { ok: false, why: "no_access" };
  }
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!repositories().some((one) => same(one.owner, repo.owner) && same(one.name, repo.name))) return { ok: false, why: "no_access" };
  const kept = (await readPeople(deps)).people[String(person.id)]?.actsAs;
  if (kept === undefined) return { ok: false, why: "not_connected" };
  if (kept.state === "sign-in-again") return { ok: false, why: "sign_in_again" };
  try {
    return { ok: true, github: new GitHubUser(sourceFor(deps, places, person.id, kept.login), deps.fetchGitHubAsPerson).on(repo) };
  } catch {
    return { ok: false, why: "no_access" };
  }
}

/** What a screen says of a failed call: "sign_in_again" for a 401, "no_access" for 403 and 404, null for anything else (try again). */
export function whyNot(error: unknown): ActAsWhy | null {
  if (!(error instanceof GitHubUserError)) return null;
  if (error.status === 401) return "sign_in_again";
  if (error.status === 403 || error.status === 404) return "no_access";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Settings, Your account.

/**
 * Asks GitHub "who am I" with the person's pair, renewing it when it must, and keeps the answer
 * with them. A pair of another account is dropped. GitHub not answering keeps the last check.
 */
async function checkGrant(deps: Deps, places: Places, who: { id: number; login: string }, kept: KeptActsAs): Promise<void> {
  let ok: boolean;
  try {
    const me = await new GitHubUser(sourceFor(deps, places, who.id, kept.login), deps.fetchGitHubAsPerson).whoAmI();
    ok = me.id === who.id;
    if (!ok) {
      await dropGrant(deps, who.id, who.login, "another account's", "sign-in-again");
      return;
    }
  } catch (error) {
    // A 401 dropped it already; anything else leaves it as it was, to be asked again.
    deps.recent.note(NOTE, `${who.login}'s GitHub permission could not be checked: ${safeReason(error)}`);
    return;
  }
  const at = new Date(deps.now()).toISOString();
  await changePeople(deps, (doc) => {
    const one = doc.people[String(who.id)];
    if (one?.actsAs?.state !== "connected") return doc;
    return { v: 1, people: { ...doc.people, [String(who.id)]: { ...one, actsAs: { ...one.actsAs, check: { at, ok } } } } };
  }).catch((error: unknown) => {
    deps.recent.note(NOTE, `${who.login}'s check of their GitHub permission was not kept: ${safeReason(error)}`);
  });
}

/**
 * The card, for the person themselves only: whether Autopilot acts as them on GitHub. When it
 * is connected and the last check is older than CHECK_EVERY_MS, GitHub is asked "who am I" with
 * it first, so the page shows that it really works. Never the token. `people` as read by the caller.
 */
export async function githubView(deps: Deps, who: { id: number; login: string }, people: PeopleDoc): Promise<PersonGitHub> {
  const places = placesOf(deps);
  const canKeep = await canKeepOf(deps, who.id);
  let kept = people.people[String(who.id)]?.actsAs;
  if (places !== null && kept?.state === "connected" && (kept.check === null || !(deps.now() - Date.parse(kept.check.at) < CHECK_EVERY_MS))) {
    await checkGrant(deps, places, who, kept);
    kept = (await readPeople(deps).catch(() => people)).people[String(who.id)]?.actsAs;
  }
  if (kept === undefined) return { state: "not-connected", login: null, since: null, check: null, canKeep };
  return { state: kept.state, login: kept.login, since: kept.since, check: kept.check, canKeep };
}

/**
 * Whether this install keeps people's GitHub permission at all, as the card says it: "yes";
 * "no-permission", its AWS role may not keep people's secrets yet; "no-place", it has nowhere to
 * keep them. Only an install that keeps none merges in the App's own name (as-person.ts).
 */
export async function canKeepOf(deps: Deps, person: number): Promise<PersonGitHub["canKeep"]> {
  const places = placesOf(deps);
  if (places === null) return "no-place";
  return (await mayKeep(deps, githubSecretName(places.secrets.prefix, person))) ? "yes" : "no-permission";
}

/** POST /api/settings/account/github/disconnect: the person's own, at once. Nobody drops another's. */
async function disconnect(call: WebCall): Promise<HttpResponse> {
  const { deps, who } = call;
  if (placesOf(deps) === null) return json(409, { error: "nowhere to keep it" });
  const dropped = await dropGrant(deps, who.id, who.login, "disconnected");
  if (typeof dropped === "object") {
    if (dropped.failed === "not-allowed") return json(409, { error: "the install cannot keep personal tokens yet" });
    return json(502, { error: "upstream", connector: "AWS" });
  }
  const answer: GitHubDisconnected = { said: GITHUB_DISCONNECTED_SAID };
  return json(200, answer);
}

export const GITHUB_TOKEN_ROUTES: readonly WebRoute[] = [{ method: "POST", path: GITHUB_DISCONNECT_PATH, handle: disconnect }];

// ---------------------------------------------------------------------------------------------
// Sign-out, and the tick.

/**
 * POST /auth/sign-out: the web app forgets its session, and tells the server, with it. A session
 * that is still good drops its person's pair. Never fails, and says nothing back.
 */
export async function signedOut(request: HttpRequest, deps: Deps): Promise<void> {
  try {
    const token = bearerToken(request);
    if (!token) return;
    const claims = verifySession(token, (await deps.secrets()).runTokenKey, Math.floor(deps.now() / 1000));
    if (claims === null) return;
    await dropGrant(deps, claims.id, claims.login, "signed out");
  } catch (error) {
    deps.recent.note(NOTE, `a sign-out could not drop its GitHub permission: ${safeReason(error)}`);
  }
}

/**
 * The tick's part, at most every TIDY_EVERY_MS by a copy: one read of the people, then the pair of
 * anyone not signed in for 30 days, or no longer in the organization, is dropped. Never fails.
 */
export async function tidyGrants(deps: Deps): Promise<string> {
  const memory = deps.webMemory;
  const now = deps.now();
  if (placesOf(deps) === null || (memory.githubTidyAt !== undefined && now - memory.githubTidyAt < TIDY_EVERY_MS)) return "";
  memory.githubTidyAt = now;
  try {
    const people = await readPeople(deps);
    let dropped = 0;
    for (const [id, one] of Object.entries(people.people)) {
      if (one.actsAs === undefined) continue;
      const person = Number(id);
      // Kept at sign-in's second step, before its third says they signed in: the later of the two counts.
      const last = Math.max(Date.parse(one.lastSignedInAt ?? "") || 0, Date.parse(one.actsAs.since) || 0);
      let why: DropWhy | null = !(now - last < IDLE_MS) ? "no sign-in for 30 days" : null;
      if (why === null && one.actsAs.state === "connected" && deps.env.web.state === "on") {
        const entry = await letIn(deps, deps.env.web.config, person);
        if ("refused" in entry && entry.refused === "not-member") why = "left the organization";
      }
      if (why !== null && (await dropGrant(deps, person, one.login, why)) === "dropped") dropped++;
    }
    return dropped === 0 ? "" : `github: ${dropped} permission${dropped === 1 ? "" : "s"} dropped`;
  } catch (error) {
    deps.recent.note(NOTE, `the people's GitHub permissions could not be tidied: ${safeReason(error)}`);
    return "";
  }
}
