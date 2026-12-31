import { randomBytes } from "node:crypto";
import {
  CLAUDE_PLAN_ENV,
  OWN_TOKEN_BUSY,
  OWN_TOKEN_NOT_ALLOWED,
  OWN_TOKEN_UNREADABLE,
  PERSON_TOKEN_KEY,
  TOKEN_WELCOME_DISMISS_PATH,
  claudePlanSetting,
  claudeTokenKind,
  personSecretName,
  tokenInSecret,
  type TaskClaims,
  type ClaudePlan,
  type OwnClaudeToken,
  type OwnTokenSaid,
  type OwnTokenTest,
  type RunOwner,
  type SignInKind,
  type TokenWelcome,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, publicBaseUrl, type HttpResponse } from "../../http";
import { launchTask } from "../../launch";
import type { Deps } from "../../ports";
import { moveStamp } from "../../stamp";
import type { TaggedObjects } from "../ops/port";
import type { WebCall, WebRoute } from "../route";
import { TEST_LOST_MS, readDoc } from "../settings/connector-config";
import { readFieldValue } from "../settings/connector-fields";
import { withPersonLease } from "./github-token";
import { changePeople, newPerson, readPeople, type KeptClaudeToken, type PeopleDoc } from "./people";
import { readStatus } from "../../usage-status";
import { readWaitsRecord } from "../../waits";
import type { OwnTokenSecrets } from "./port";

/**
 * Team, step 3: each person's own Claude token, and which token a run uses
 * (docs/how-it-works.md, "Whose Claude token a run uses").
 *
 * A Claude plan is one person's, so each person's runs count against their own. A person saves
 * their token in Settings, Your account: it goes browser, function, their own secret in Secrets
 * Manager (one per person, under the people's prefix), and nowhere else. No answer to the page,
 * note, record, error or task setting carries it: people.json keeps only its last four, its kind,
 * when it was saved and its tests. A run of theirs has the person in its run token; its worker
 * asks for the token with it, once, at start (runOwnToken), and keeps it in memory. No worker
 * holds AWS credentials, so a run can reach no token but the one it is using anyway.
 *
 * Which token a run uses (chooseClaudeToken):
 *
 * - A run with no person (nobody is linked to its ticket's assignee, the ticket is unassigned, a
 *   run from before, work with no ticket): the shared token in Settings, Connectors, as always.
 * - A run whose person saved their own: theirs.
 * - A run whose person has none: the shared token, if it is theirs (they saved it in Settings,
 *   Connectors; or nobody did there, and they are one of the accounts set at install, who stored
 *   it then). Otherwise the run does not start: it waits as "Needs a Claude token" (held.ts), and
 *   starts by itself once they add one.
 *
 * So an install of one person behaves as before: their runs, and runs of nobody, use the shared token.
 */

const NOTE = "Settings, Your account";

export type TokenChoice =
  | { use: "own"; plan: Extract<ClaudePlan, { whose: "person" }>; kind: SignInKind | null }
  | { use: "shared"; plan: Extract<ClaudePlan, { whose: "shared" }> }
  | { use: "none"; person: number; login: string | null };

const SHARED: TokenChoice = { use: "shared", plan: { whose: "shared" } };

/** Who the shared token is: those it belongs to, by GitHub id, and by login when no id was kept. */
export interface SharedHolder {
  ids: readonly number[];
  logins: readonly string[];
}

/**
 * Whose the shared token in Settings, Connectors is: who saved it there last; or, when nobody
 * did, the accounts set at install, who stored the first values. Nobody when it was taken out.
 * Throws when the record cannot be read.
 */
export async function sharedHolder(deps: Deps): Promise<SharedHolder> {
  const atInstall = (): SharedHolder => ({ ids: deps.env.web.state === "on" ? deps.env.web.config.adminIds : [], logins: [] });
  const writes = deps.ui.connectors.writes;
  if (!writes) return atInstall();
  const kept = (await readDoc(writes)).doc.fields["claude-token"];
  if (!kept) return atInstall();
  if (!kept.set) return { ids: [], logins: [] };
  return kept.byId !== undefined ? { ids: [kept.byId], logins: [] } : { ids: [], logins: [kept.by.toLowerCase()] };
}

const holds = (holder: SharedHolder, person: number, login: string | null): boolean =>
  holder.ids.includes(person) || (login !== null && holder.logins.includes(login.toLowerCase()));

/** The token a person's runs use, from what is kept: theirs, the shared one, or none yet. */
export function tokenOf(input: {
  person: number;
  login: string | null;
  people: PeopleDoc;
  holder: SharedHolder | null;
  prefix: string | null;
}): TokenChoice {
  const { person, people, prefix } = input;
  const kept = people.people[String(person)];
  const login = kept?.login ?? input.login;
  const own = kept?.claude ?? null;
  if (own && prefix !== null) {
    return { use: "own", plan: { whose: "person", person, login }, kind: own.seen?.kind ?? own.kind };
  }
  if (input.holder !== null && holds(input.holder, person, login)) return SHARED;
  return { use: "none", person, login };
}

/**
 * Which Claude token a run of this owner uses (see the top of this file). Reads the people and,
 * only when it must, whose the shared token is. Throws when they cannot be read: a run must not
 * spend another person's plan on a guess.
 */
export async function chooseClaudeToken(deps: Deps, owner: RunOwner | null): Promise<TokenChoice> {
  if (owner === null || owner.person === null) return SHARED;
  const people = await readPeople(deps);
  const prefix = deps.ui.team.claudeTokens?.prefix ?? null;
  const first = tokenOf({ person: owner.person, login: owner.login, people, holder: null, prefix });
  if (first.use === "own") return first;
  const choice = tokenOf({ person: owner.person, login: owner.login, people, holder: await sharedHolder(deps), prefix });
  // An install that cannot keep personal tokens runs everyone's work on the shared one, as before:
  // nobody could add theirs, so nothing may wait for it.
  if (choice.use === "none" && !(await keepsPersonal(deps, owner.person))) return SHARED;
  return choice;
}

/**
 * Whether this install can keep a person's own token: a bucket for the record, a place for the
 * secrets, and the permission (one look, remembered a while). Without them the shared token runs
 * everyone's work, as before Team.
 */
async function keepsPersonal(deps: Deps, person: number): Promise<boolean> {
  const port = deps.ui.team.claudeTokens;
  if (deps.ui.team.objects === null || port === null) return false;
  return await mayKeep(deps, personSecretName(port.prefix, person));
}

/** What a task is told of its token: whose plan. Never a value, nor where one is kept. */
export function tokenEnvironment(choice: Exclude<TokenChoice, { use: "none" }>): Record<string, string> {
  return { [CLAUDE_PLAN_ENV]: claudePlanSetting(choice.plan) };
}

/**
 * Of these people, those whose runs can start now: they saved their own, or the shared one is
 * theirs. For the tick, which lets a ticket that waits for a token go once it is there. Throws
 * when the records cannot be read.
 */
export async function readyForToken(deps: Deps, persons: readonly number[]): Promise<Set<number>> {
  const ready = new Set<number>();
  if (persons.length === 0) return ready;
  const people = await readPeople(deps);
  const prefix = deps.ui.team.claudeTokens?.prefix ?? null;
  let holder: SharedHolder | null = null;
  for (const person of persons) {
    let choice = tokenOf({ person, login: null, people, holder: null, prefix });
    if (choice.use === "none") {
      holder ??= await sharedHolder(deps);
      choice = tokenOf({ person, login: null, people, holder, prefix });
    }
    if (choice.use !== "none" || !(await keepsPersonal(deps, person))) ready.add(person);
  }
  return ready;
}

/**
 * Whether AWS refused because the person's previous secret is still being deleted: a token removed
 * a moment ago leaves its name taken for a short while ("scheduled for deletion").
 */
const stillDeleting = (error: unknown) =>
  error instanceof Error && /scheduled for deletion|marked for deletion/i.test(`${error.name} ${error.message}`);

/** How many times a save is tried while AWS still deletes the previous token, and how long it waits between. */
export const SAVE_TRIES = 5;
export const SAVE_WAIT_MS = 2_000;

/** The answer when AWS was still deleting the previous token after every try. */
export const STILL_DELETING = "AWS is still deleting your previous token";

/** Whether AWS refused for want of permission. */
const notAllowed = (error: unknown) =>
  error instanceof Error && /AccessDenied|not authori[sz]ed|UnauthorizedOperation/i.test(`${error.name} ${error.message}`);

/** How long a copy remembers that the install may not keep personal tokens, before it asks AWS again. */
export const PERMISSION_KEEP_MS = 5 * 60_000;

/**
 * Whether the install's role may keep personal tokens: one look at the person's own secret
 * (DescribeSecret), which AWS refuses without the permission, kept a few minutes by this copy.
 * A save AWS refused counts too. True when AWS could not be asked: the save then says.
 */
export async function mayKeep(deps: Deps, name: string): Promise<boolean> {
  const memory = deps.webMemory;
  const held = memory.ownTokensAllowed;
  if (held && deps.now() - held.at < PERMISSION_KEEP_MS) return held.allowed;
  const port = deps.ui.team.claudeTokens!;
  try {
    await port.describe(name);
    memory.ownTokensAllowed = { at: deps.now(), allowed: true };
    return true;
  } catch (error) {
    if (!notAllowed(error)) return true;
    memory.ownTokensAllowed = { at: deps.now(), allowed: false };
    return false;
  }
}

/** The test as the page shows it. */
function testShown(kept: KeptClaudeToken["test"], now: number): OwnTokenTest | null {
  if (!kept) return null;
  if (kept.last && kept.last.runId === kept.runId) {
    return { state: kept.last.ok ? "passed" : "failed", at: kept.last.at, detail: kept.last.detail || null };
  }
  const lost = now - Date.parse(kept.startedAt) > TEST_LOST_MS;
  return { state: lost ? "lost" : "running", at: kept.startedAt, detail: null };
}

/**
 * A person's own token as Settings, Your account shows it. Never the value. `holder`: whose the
 * shared token is, when the caller read it already.
 */
export async function ownTokenView(
  deps: Deps,
  person: number,
  login: string,
  people: PeopleDoc,
  holder?: SharedHolder | null,
): Promise<OwnClaudeToken> {
  const kept = people.people[String(person)]?.claude ?? null;
  const port = deps.ui.team.claudeTokens;
  if (holder === undefined) holder = await sharedHolder(deps).catch(() => null);
  let canSave: OwnClaudeToken["canSave"] = "yes";
  if (deps.ui.team.objects === null) canSave = "no-bucket";
  else if (port === null || !(await mayKeep(deps, personSecretName(port.prefix, person)))) canSave = "no-permission";
  // Where no one can keep their own, everyone's runs use the shared token (chooseClaudeToken).
  const without = canSave !== "yes" || (holder !== null && holds(holder, person, login)) ? "shared" : "waits";
  return {
    state: kept ? "set" : "not-set",
    last4: kept?.last4 ?? null,
    changedAt: kept?.at ?? null,
    kind: kept ? (kept.seen?.kind ?? kept.kind) : null,
    proof: kept?.proof ?? null,
    test: kept ? testShown(kept.test, deps.now()) : null,
    without,
    canSave,
  };
}

const refuse = (error: string) => json(409, { error });
const said = (words: string): HttpResponse => json(200, { said: words } satisfies OwnTokenSaid);

/** How long after a save Home still says the token is set, at most: the page keeps it to the day it was saved. */
export const SAVED_LINE_MS = 24 * 60 * 60_000;

/**
 * Home's welcome for the signed-in person (TokenWelcome): while their runs wait for their own
 * token, the steps to add it, or one quiet line once they dismissed them; the day they saved it,
 * one line that it is set. The same rule as the runs' (chooseClaudeToken): nothing for a person
 * the shared token is theirs, nor where the install cannot keep personal tokens, since their runs
 * never wait. Null too when what it needs cannot be read: Home is never held up by it.
 */
export async function tokenWelcome(deps: Deps, who: { id: number; login: string }): Promise<TokenWelcome | null> {
  if (deps.ui.team.objects === null || deps.ui.team.claudeTokens === null) return null;
  try {
    const people = await readPeople(deps);
    const kept = people.people[String(who.id)];
    const dismissed = kept?.tokenCard !== undefined;
    const own = kept?.claude ?? null;
    // Saved more than a day ago, or dismissed with a token: nothing to say, and nothing more to read.
    if (own && (dismissed || !(deps.now() - Date.parse(own.at) < SAVED_LINE_MS))) return null;
    const token = await ownTokenView(deps, who.id, who.login, people, await sharedHolder(deps));
    if (token.canSave !== "yes" || token.without !== "waits") return null;
    if (token.state === "set") return { show: "saved", token };
    return { show: dismissed ? "line" : "card", token };
  } catch {
    return null;
  }
}

/**
 * POST /api/settings/account/claude-token/dismiss: the person dismisses Home's welcome for their
 * own token. Kept with them, once: the card, or the line that it is set, goes at once; while they
 * still have none, Home keeps one quiet line.
 */
async function dismissWelcome(call: WebCall): Promise<HttpResponse> {
  const { deps, who } = call;
  if (deps.ui.team.objects === null) return refuse("Autopilot has no bucket to keep the setting in yet");
  const at = new Date(deps.now()).toISOString();
  try {
    await changePeople(deps, (doc) => {
      const person = doc.people[String(who.id)] ?? newPerson(who.login);
      if (person.tokenCard !== undefined) return doc;
      return { v: 1, people: { ...doc.people, [String(who.id)]: { ...person, tokenCard: { dismissedAt: at } } } };
    });
  } catch (error) {
    deps.recent.note(NOTE, `${who.login}'s Dismiss of Home's welcome could not be kept: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  // A person's action that was taken moves the change stamp (web.ts): Home reads again.
  return json(200, { ok: true });
}

/** The person's own row in people.json changed with `change`. Null: no bucket. */
async function changeOwn(call: WebCall, change: (kept: KeptClaudeToken | null) => KeptClaudeToken | null | { refused: string }) {
  const { who } = call;
  return await changePeople(call.deps, (doc) => {
    const person = { ...(doc.people[String(who.id)] ?? newPerson(who.login)) };
    const next = change(person.claude ?? null);
    if (next !== null && "refused" in next) return next;
    if (next === null) delete person.claude;
    else person.claude = next;
    return { v: 1, people: { ...doc.people, [String(who.id)]: person } };
  });
}

/**
 * A save or a removal of the person's own token: two writes, their secret and then their record
 * in people.json, made while this copy holds the person's lease (withPersonLease), so that two at
 * once (two tabs, a second press, on two copies) go one after the other, and the record and the
 * secret agree once both have ended. One that does not have its turn within a short wait is
 * refused, to be tried again; one whose bucket cannot be asked is answered that AWS could not be.
 */
async function ownTurn(call: WebCall, objects: TaggedObjects, what: string, work: (held: () => Promise<boolean>) => Promise<HttpResponse>): Promise<HttpResponse> {
  const { deps, who } = call;
  let turn: { done: HttpResponse } | null;
  try {
    turn = await withPersonLease(deps, objects, who.id, work);
  } catch (error) {
    deps.recent.note(NOTE, `${who.login}'s Claude token could not be ${what}: the lease could not be taken: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (turn !== null) return turn.done;
  deps.recent.note(NOTE, `${who.login}'s Claude token was not ${what}: another change to it was under way`);
  return refuse(OWN_TOKEN_BUSY);
}

/**
 * POST /api/settings/account/claude-token: the person's own token, `{ value }`. Checked for its
 * shape, kept in their own secret (made the first time), then what may be shown of it is kept
 * with them, under the person's lease (ownTurn). Each person sets only their own. While the
 * install's role may not keep personal tokens, AWS refuses, and the answer says so plainly:
 * nothing else changes.
 */
async function saveOwn(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const read = readFieldValue("claude-token", call.body);
  if (read === null) return json(400, { error: "not the right shape" });
  const port = deps.ui.team.claudeTokens;
  const objects = deps.ui.team.objects;
  if (objects === null) return refuse("Autopilot has no bucket to keep the setting in yet");
  if (port === null) return refuse(OWN_TOKEN_NOT_ALLOWED);
  return await ownTurn(call, objects, "kept", (held) => saveHeld(call, port, read, held));
}

async function saveHeld(
  call: WebCall,
  port: OwnTokenSecrets,
  read: NonNullable<ReturnType<typeof readFieldValue>>,
  held: () => Promise<boolean>,
): Promise<HttpResponse> {
  const { deps, who } = call;
  const value = read.values[PERSON_TOKEN_KEY]!;
  const name = personSecretName(port.prefix, who.id);
  try {
    // A token removed a moment ago is still being deleted by AWS for a short while, and its name
    // cannot be used again until it is gone: tried again a few times, with short waits.
    for (let attempt = 1; ; attempt++) {
      try {
        await port.put(name, JSON.stringify({ [PERSON_TOKEN_KEY]: value }), `Autopilot: the Claude token of GitHub account ${who.id}`);
        break;
      } catch (error) {
        if (!stillDeleting(error) || attempt >= SAVE_TRIES) throw error;
        await deps.sleep(SAVE_WAIT_MS);
      }
    }
  } catch (error) {
    if (stillDeleting(error)) {
      deps.recent.note(NOTE, `${who.login}'s Claude token: AWS was still deleting the previous one after ${SAVE_TRIES} tries`);
      return refuse(STILL_DELETING);
    }
    if (notAllowed(error)) {
      deps.webMemory.ownTokensAllowed = { at: deps.now(), allowed: false };
      deps.recent.note(NOTE, `${who.login}'s Claude token: AWS did not allow it to be kept: ${safeReason(error)}`);
      return refuse(OWN_TOKEN_NOT_ALLOWED);
    }
    deps.recent.note(NOTE, `${who.login}'s Claude token could not be kept: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  deps.webMemory.ownTokensAllowed = { at: deps.now(), allowed: true };
  const at = new Date(deps.now()).toISOString();
  const kind = claudeTokenKind(value);
  // The record says a token is kept only while no other change can have come since: a save that
  // ran past its lease leaves it, and the secret it wrote is used by nothing until the next save.
  if (!(await held())) {
    deps.recent.note(NOTE, `${who.login}'s Claude token was written, but its turn ran out before its record was`);
    return refuse(OWN_TOKEN_BUSY);
  }
  try {
    await changeOwn(call, () => ({ last4: read.last4 ?? "", kind, at, proof: "unproven", test: null }));
  } catch (error) {
    deps.recent.note(NOTE, `${who.login}'s Claude token was kept, but its record was not: ${safeReason(error)}`);
    return said("Saved, but its record could not be kept, so this page may be behind. Save it again to be sure.");
  }
  deps.recent.note(NOTE, `${who.login} saved their own Claude token`);
  await moveStamp(deps);
  return said("Saved. Your runs use it from now on, and any waiting for it start within a minute. Test it to prove it.");
}

/**
 * POST /api/settings/account/claude-token/remove: the person's own token taken out, at once, under
 * the person's lease (ownTurn). Once the secret is gone its record goes too, even after the lease
 * ran out: a record that says a token is kept while the secret is gone would start runs that fail.
 */
async function removeOwn(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const port = deps.ui.team.claudeTokens;
  const objects = deps.ui.team.objects;
  if (objects === null) return refuse("Autopilot has no bucket to keep the setting in yet");
  if (port === null) return refuse(OWN_TOKEN_NOT_ALLOWED);
  return await ownTurn(call, objects, "removed", () => removeHeld(call, port));
}

async function removeHeld(call: WebCall, port: OwnTokenSecrets): Promise<HttpResponse> {
  const { deps, who } = call;
  try {
    await port.remove(personSecretName(port.prefix, who.id));
  } catch (error) {
    if (notAllowed(error)) {
      deps.recent.note(NOTE, `${who.login}'s Claude token: AWS did not allow it to be removed: ${safeReason(error)}`);
      return refuse(OWN_TOKEN_NOT_ALLOWED);
    }
    deps.recent.note(NOTE, `${who.login}'s Claude token could not be removed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  try {
    await changeOwn(call, () => null);
  } catch (error) {
    deps.recent.note(NOTE, `${who.login}'s Claude token was removed, but its record was not: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  deps.recent.note(NOTE, `${who.login} removed their own Claude token`);
  await moveStamp(deps);
  const holder = await sharedHolder(deps).catch(() => null);
  return said(
    holder !== null && holds(holder, who.id, who.login)
      ? "Removed. Your runs use the shared token in Settings, Connectors, which is yours."
      : "Removed. Your next runs wait until you add a token again.",
  );
}

/**
 * POST /api/settings/account/claude-token/test: one small worker task that reads the person's
 * secret, as their runs do, and asks Claude for one word with it (Settings, Connectors' test, with
 * the person named in its claims). The answer is kept with them.
 */
async function testOwn(call: WebCall): Promise<HttpResponse> {
  const { deps, who, request } = call;
  const port = deps.ui.team.claudeTokens;
  if (deps.ui.team.objects === null) return refuse("Autopilot has no bucket to keep the setting in yet");
  if (port === null) return refuse(OWN_TOKEN_NOT_ALLOWED);
  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) return refuse("the control function does not know its own address");
  const runId = randomBytes(6).toString("hex");
  const startedAt = new Date(deps.now()).toISOString();
  let before: KeptClaudeToken["test"] = null;
  try {
    const changed = await changeOwn(call, (kept) => {
      if (kept === null) return { refused: "no token to test" };
      if (testShown(kept.test, deps.now())?.state === "running") return { refused: "a test is running already" };
      before = kept.test;
      return { ...kept, test: { runId, startedAt } };
    });
    if (changed !== null && "refused" in changed) return refuse(changed.refused);
  } catch (error) {
    deps.recent.note(NOTE, `${who.login}'s test could not be recorded: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  const undo = async () => {
    await changeOwn(call, (kept) => (kept && kept.test?.runId === runId ? { ...kept, test: before } : kept)).catch(() => null);
  };
  const plan: ClaudePlan = { whose: "person", person: who.id, login: who.login };
  let outcome;
  try {
    outcome = await launchTask({
      deps,
      claims: { v: 1, kind: "connector-test", runId, person: who.id },
      baseUrl,
      environment: tokenEnvironment({ use: "own", plan, kind: null }),
    });
  } catch (error) {
    await undo();
    deps.recent.note(NOTE, `${who.login}'s test could not be started: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (outcome.outcome === "busy") {
    await undo();
    return refuse("every agent slot is in use");
  }
  deps.recent.note(NOTE, `${who.login} started a test of their own Claude token, ${runId}`);
  await moveStamp(deps);
  return json(200, { runId });
}

/**
 * A worker's report of a person's own token's test: kept with them. True when it was this test's
 * to report. The detail is cleaned by the caller.
 */
export async function keepOwnTest(deps: Deps, person: number, runId: string, tried: { ok: boolean; detail: string }): Promise<"kept" | "not this test" | "lost"> {
  const at = new Date(deps.now()).toISOString();
  const said: { outcome: "kept" | "not this test" | "lost" } = { outcome: "not this test" };
  await changePeople(deps, (doc) => {
    const one = doc.people[String(person)];
    const kept = one?.claude;
    if (!one || !kept || kept.test?.runId !== runId || kept.test.last?.runId === runId) {
      said.outcome = "not this test";
      return { refused: said.outcome };
    }
    if (deps.now() - Date.parse(kept.test.startedAt) > TEST_LOST_MS) {
      said.outcome = "lost";
      return { refused: said.outcome };
    }
    said.outcome = "kept";
    // A token saved after the test started was not what the worker had: its proof stays.
    const proof = Date.parse(kept.at) <= Date.parse(kept.test.startedAt) ? (tried.ok ? "proven" : "failed") : kept.proof;
    const claude: KeptClaudeToken = { ...kept, proof, test: { ...kept.test, last: { runId, at, ok: tried.ok, detail: tried.detail } } };
    return { v: 1, people: { ...doc.people, [String(person)]: { ...one, claude } } };
  });
  if (said.outcome === "kept") await moveStamp(deps);
  return said.outcome;
}

/**
 * What a person's run saw of their own token's kind in use: kept with them, the newer wins.
 * Never throws.
 */
export async function keepOwnSeen(deps: Deps, person: number, seen: { kind: SignInKind; at: number }): Promise<void> {
  try {
    await changePeople(deps, (doc) => {
      const one = doc.people[String(person)];
      const kept = one?.claude;
      if (!one || !kept || (kept.seen && kept.seen.at >= seen.at) || Date.parse(kept.at) > seen.at) return { refused: "nothing new" };
      return { v: 1, people: { ...doc.people, [String(person)]: { ...one, claude: { ...kept, seen: { kind: seen.kind, at: seen.at } } } } };
    });
  } catch (error) {
    deps.recent.note(NOTE, `what a run saw of a person's token was not kept: ${safeReason(error)}`);
  }
}

/**
 * POST /runs/claude-token, from a worker as it starts: the token of the person its run token
 * names (runs.ts has checked the token, and that the run has not ended). Only that person's: the
 * person is in the signed token, so no run can ask for another's. The answer is the one place the
 * value leaves the function; it is never noted or logged.
 */
export async function runOwnToken(deps: Deps, person: number | undefined, runId: string): Promise<HttpResponse> {
  if (person === undefined) return json(409, { error: OWN_TOKEN_UNREADABLE.shared });
  const port = deps.ui.team.claudeTokens;
  if (port === null) return json(409, { error: OWN_TOKEN_UNREADABLE.notAllowed });
  let text: string | null;
  try {
    text = await port.read(personSecretName(port.prefix, person));
  } catch (error) {
    if (notAllowed(error)) {
      deps.recent.note("runs", `run ${runId} could not have its person's Claude token: AWS did not allow it to be read: ${safeReason(error)}`);
      return json(409, { error: OWN_TOKEN_UNREADABLE.notAllowed });
    }
    deps.recent.note("runs", `run ${runId} could not have its person's Claude token: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (text === null) return json(404, { error: OWN_TOKEN_UNREADABLE.gone });
  const token = tokenInSecret(text);
  if (token === null) return json(409, { error: OWN_TOKEN_UNREADABLE.malformed });
  deps.recent.note("runs", `run ${runId} was given its person's own Claude token`);
  return json(200, { token });
}

/**
 * The same for a task that belongs to no ticket: only a test of a person's own token has one, and
 * only while it is the test that person started and it has not reported.
 */
export async function taskOwnToken(deps: Deps, task: TaskClaims): Promise<HttpResponse> {
  // A fresh read of a person's own plan (Team, step 4): while it is the read their plan's status
  // keeps as going, and only theirs.
  if (task.kind === "plan-read" && task.person !== undefined) {
    let going: boolean;
    try {
      const read = (await readStatus(deps, task.person))?.read ?? null;
      going = read !== null && read.runId === task.runId && read.endedAt === null;
    } catch (error) {
      deps.recent.note("runs", `read ${task.runId} could not have its person's Claude token: ${safeReason(error)}`);
      return json(502, { error: "upstream", connector: "AWS" });
    }
    if (!going) return json(409, { error: "another read took this one's place" });
    return await runOwnToken(deps, task.person, task.runId);
  }
  // The check of a batch's order (batches.ts): while it is the batch's check, and the batch is that person's.
  if (task.kind === "queue-order" && task.person !== undefined) {
    let going: boolean;
    try {
      const batch = (await readWaitsRecord(deps)).batches.find((each) => each.id === task.batch);
      going = batch !== undefined && batch.state === "checking" && batch.check?.runId === task.runId && batch.person === task.person;
    } catch (error) {
      deps.recent.note("runs", `check ${task.runId} could not have its person's Claude token: ${safeReason(error)}`);
      return json(502, { error: "upstream", connector: "AWS" });
    }
    if (!going) return json(409, { error: "the order is no longer being worked out by this check" });
    return await runOwnToken(deps, task.person, task.runId);
  }
  if (task.kind !== "connector-test" || task.person === undefined) return json(409, { error: OWN_TOKEN_UNREADABLE.shared });
  let people: PeopleDoc;
  try {
    people = await readPeople(deps);
  } catch (error) {
    deps.recent.note("runs", `test ${task.runId} could not have its person's Claude token: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  const test = people.people[String(task.person)]?.claude?.test;
  if (!test || test.runId !== task.runId || test.last !== undefined) return json(409, { error: "another test took this one's place" });
  return await runOwnToken(deps, task.person, task.runId);
}

/** Each person's own, for themselves only: nobody sets, removes or tests another's. */
export const CLAUDE_TOKEN_ROUTES: readonly WebRoute[] = [
  { method: "POST", path: "/api/settings/account/claude-token", handle: saveOwn },
  { method: "POST", path: "/api/settings/account/claude-token/remove", handle: removeOwn },
  { method: "POST", path: "/api/settings/account/claude-token/test", handle: testOwn },
  { method: "POST", path: TOKEN_WELCOME_DISMISS_PATH, handle: dismissWelcome },
];
