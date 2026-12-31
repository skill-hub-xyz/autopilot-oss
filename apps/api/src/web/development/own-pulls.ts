import { isAutopilotBranch, isRecord, type ActAsWhy, type OpenedAs } from "@autopilot/core";
import type { PullAuthor } from "@autopilot/connectors/github-pulls";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { sinceChange } from "../../stamp";
import { triedAgain } from "../../try-again";
import { appLoginOf, type Own } from "./facts";

/**
 * Autopilot's own pull requests, by record (docs/how-it-works.md, "Acting as each person on
 * GitHub").
 *
 * A pull request Autopilot opens carries the name of the person whose run it is, when Autopilot
 * holds their GitHub permission, so its author on GitHub tells nothing: a person may open one by
 * hand in the same repository, on any branch. So when the control function opens a pull request
 * for a run (runs/pull.ts), it writes a small record of it, once: the repository, the number, the
 * ticket, the run, whom it was opened as, and when. A pull request is Autopilot's own when it has
 * that record, or, for the ones opened before there were records, when its author is the App's
 * own account (facts.ts, byAutopilot). Never by its branch's name or by text in it: the branch
 * only says which pull requests are worth looking up, since Autopilot opens them on its own
 * branches alone.
 *
 * One object for each, `config/own-pulls/<owner>/<name>/<number>.json`, written only where
 * nothing is (the first write stays), never changed and never removed. Each copy of the function
 * remembers the records it has read for good, and that one is missing for a minute, or until the
 * change stamp moves; a merge looks again for a missing one.
 */

/**
 * Why one was opened in the App's name: the run has no person, Autopilot could not act as them
 * (core's ActAsWhy), or GitHub failed when it tried.
 */
export type AppWhy = "no person" | ActAsWhy | "github_failed";

/** Whom a pull request was opened as: the person, or the App's own account and why. */
export type OwnPullAs = { person: number; login: string } | { app: true; why: AppWhy };

export interface OwnPull {
  v: 1;
  /** owner/name, as Autopilot names the repository. */
  repo: string;
  number: number;
  /** The ticket's key. */
  ticket: string;
  /** The run that opened it. */
  run: string;
  as: OwnPullAs;
  /** Epoch ms. */
  at: number;
}

/** How long a copy takes a missing record as missing. */
export const MISSING_TTL_MS = 60_000;

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const TICKET = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;
const RUN = /^[0-9a-f]{12}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** Where a pull request's record is. Null for a name that is not one. */
export function ownPullKey(owner: string, name: string, number: number): string | null {
  if (!NAME.test(owner) || !NAME.test(name) || owner.startsWith(".") || name.startsWith(".")) return null;
  if (!Number.isSafeInteger(number) || number < 1 || number > 999_999_999) return null;
  return `config/own-pulls/${owner.toLowerCase()}/${name.toLowerCase()}/${number}.json`;
}

/** "owner/name#number", in lower case: how a set of records names each. */
export const ownName = (owner: string, name: string, number: number) => `${owner}/${name}#${number}`.toLowerCase();

/** A pull request's address as one of those names. Null for an address that is not a pull request's. */
export function ownNameOf(url: string): string | null {
  const found = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,8})$/.exec(url);
  return found ? ownName(found[1]!, found[2]!, Number(found[3])) : null;
}

function asOf(value: unknown): OwnPullAs | null {
  if (!isRecord(value)) return null;
  if (typeof value.person === "number" && Number.isSafeInteger(value.person) && typeof value.login === "string" && LOGIN.test(value.login)) {
    return { person: value.person, login: value.login };
  }
  const whys: readonly unknown[] = ["no person", "not_connected", "sign_in_again", "no_access", "github_failed"];
  if (value.app === true && whys.includes(value.why)) return { app: true, why: value.why as AppWhy };
  return null;
}

/** A record as kept, checked against the pull request it is under. Null when it is not one. */
export function readOwnPull(value: unknown, owner: string, name: string, number: number): OwnPull | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.repo !== "string" || value.number !== number) return null;
  if (value.repo.toLowerCase() !== `${owner}/${name}`.toLowerCase()) return null;
  const as = asOf(value.as);
  if (as === null || typeof value.ticket !== "string" || !TICKET.test(value.ticket) || typeof value.run !== "string" || !RUN.test(value.run)) return null;
  return { v: 1, repo: value.repo, number, ticket: value.ticket, run: value.run, as, at: typeof value.at === "number" ? value.at : 0 };
}

interface Memory {
  known: Map<string, OwnPull>;
  /** When each was found missing, in ms. */
  missing: Map<string, number>;
}

const memories = new WeakMap<Deps, Memory>();

function memoryOf(deps: Deps): Memory {
  let memory = memories.get(deps);
  if (!memory) {
    memory = { known: new Map(), missing: new Map() };
    memories.set(deps, memory);
  }
  return memory;
}

/**
 * The record of one pull request, or null when it has none. `fresh`: a missing one is looked for
 * again (a merge). Throws when the bucket cannot be read; null without a bucket.
 */
export async function ownPullOf(deps: Deps, owner: string, name: string, number: number, fresh = false): Promise<OwnPull | null> {
  const objects = deps.ui.development.writes;
  const key = ownPullKey(owner, name, number);
  if (!objects || key === null) return null;
  const memory = memoryOf(deps);
  const id = ownName(owner, name, number);
  const known = memory.known.get(id);
  if (known) return known;
  const missingAt = memory.missing.get(id);
  if (!fresh && missingAt !== undefined && sinceChange(deps, missingAt) && deps.now() - missingAt < MISSING_TTL_MS) return null;
  const read = readOwnPull((await objects.getJsonTagged(key))?.value, owner, name, number);
  if (read === null) memory.missing.set(id, deps.now());
  else {
    memory.missing.delete(id);
    memory.known.set(id, read);
  }
  return read;
}

/**
 * Writes a pull request's record, once: when one is there already, that one stays and is given
 * back. Tried again when the bucket fails; throws when it keeps failing, or there is no bucket.
 */
export async function keepOwnPull(deps: Deps, record: OwnPull): Promise<OwnPull> {
  const objects = deps.ui.development.writes;
  const [owner = "", name = ""] = record.repo.split("/");
  const key = ownPullKey(owner, name, record.number);
  if (!objects) throw new Error("there is no bucket to keep Autopilot's pull requests in");
  if (key === null) throw new Error("not a pull request's name");
  const kept = await triedAgain(deps, async () => {
    if ((await objects.putJsonIf(key, record, { ifNoneMatch: "*" })) !== null) return record;
    const there = readOwnPull((await objects.getJsonTagged(key))?.value, owner, name, record.number);
    if (there === null) throw new Error(`the record of ${record.repo}#${record.number} cannot be read`);
    return there;
  });
  const memory = memoryOf(deps);
  memory.known.set(ownName(owner, name, record.number), kept);
  memory.missing.delete(ownName(owner, name, record.number));
  return kept;
}

/** At most this many records are read at once. */
const AT_ONCE = 6;

/** Whether its author is the App's own account. */
const byApp = (author: PullAuthor | null, app: string | null) => app !== null && author?.bot === true && author.login.toLowerCase() === app.toLowerCase();

/**
 * What tells Autopilot's own pull requests apart, for the pull requests given: the App's account,
 * for the older ones, and the record of each that has one. Only those on one of Autopilot's
 * branches and not by the App's account are looked up: Autopilot opens pull requests on its own
 * branches alone, and the App's own are its own already. A record that cannot be read counts as
 * none, and is noted. `fresh`: missing ones are looked for again (a merge).
 */
export async function ownOf(
  deps: Deps,
  pulls: readonly { url: string; author: PullAuthor | null; branch: string }[],
  fresh = false,
): Promise<Own> {
  const app = await appLoginOf(deps);
  const records = new Map<string, OwnPull>();
  const asked = pulls.filter((pull) => isAutopilotBranch(pull.branch) && !byApp(pull.author, app));
  const names = new Map<string, { owner: string; name: string; number: number }>();
  for (const pull of asked) {
    const found = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,8})$/.exec(pull.url);
    if (found) names.set(ownName(found[1]!, found[2]!, Number(found[3])), { owner: found[1]!, name: found[2]!, number: Number(found[3]) });
  }
  const each = [...names.entries()];
  for (let i = 0; i < each.length; i += AT_ONCE) {
    await Promise.all(
      each.slice(i, i + AT_ONCE).map(async ([id, pull]) => {
        try {
          const record = await ownPullOf(deps, pull.owner, pull.name, pull.number, fresh);
          if (record) records.set(id, record);
        } catch (error) {
          deps.recent.note("own pull requests", `the record of ${pull.name}#${pull.number} could not be read: ${safeReason(error)}`);
        }
      }),
    );
  }
  return { app, records };
}

/** Whose name one of Autopilot's own pull requests carries on GitHub. Undefined for one that is not its own. */
export function openedAsOf(pull: { url: string; author: PullAuthor | null }, own: Own): OpenedAs | undefined {
  const id = ownNameOf(pull.url);
  const record = id === null ? undefined : own.records.get(id);
  if (record) return "person" in record.as ? { as: "person", login: record.as.login } : { as: "app" };
  return byApp(pull.author, own.app) ? { as: "app" } : undefined;
}
