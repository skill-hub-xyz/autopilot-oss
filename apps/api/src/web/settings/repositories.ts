import {
  checkRepositories,
  isRecord,
  repositories,
  setRepositories,
  type RepoTarget,
  type RepositoriesData,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { skillsObjects } from "../../skill-settings";
import type { ConfigStore } from "../../store";
import { moveStamp, sinceChange } from "../../stamp";
import type { WebCall } from "../route";
import { TEAM_FIRST_WAIT_MS, TEAM_WAIT_MS, withinWait } from "./connector-config";
import { SEEDED_BY, SEED_FILE, installSeed } from "./install-seed";
import { NO_BUCKET, upstreamAws } from "./tools";

/**
 * Settings, Repositories: the repositories Autopilot works on, as an admin enters them in the web
 * app. One document in the bucket, config/repositories.json:
 * `{ v: 1, repositories, by, at, seeded? }`, checked whole by core's checkRepositories on every
 * save and every read. Every reader goes by core's repositories(): the function puts the kept
 * list in force as each call comes in (applyRepositories), and hands it to each worker with its
 * input (handedRepositories).
 *
 *   GET /api/settings/repositories   RepositoriesData
 *   PUT /api/settings/repositories   SaveRepositoriesRequest, answers RepositoriesData
 *
 * The first time, there is no setting. When the bucket then holds the install seed with its
 * repositories (install-seed.ts), the setting is written from it once, and that install goes on
 * exactly as before. A new install has neither, and works on no repository until an admin adds one.
 */

export { SEEDED_BY } from "./install-seed";
/** How long a copy goes by the list it read before it reads it again, when nothing has changed meanwhile. */
const REPOS_TTL_MS = 15_000;

const WHAT = "repositories";
const SAVE = "PUT /api/settings/repositories";

/** What a save says when the list changed since the page read it. */
export const REPOS_STALE = "Someone changed the repositories since this page read them. The page shows theirs now: make the change again.";

export interface RepositoriesDoc {
  v: 1;
  repositories: RepoTarget[];
  by: string;
  at: string;
  /** Written from the seed, and not changed by anyone since. */
  seeded?: true;
}

/** The setting as kept, checked as a save is. Null when it cannot be read: a list that fails is not used. */
export function repositoriesDocOf(value: unknown): RepositoriesDoc | null {
  if (!isRecord(value)) return null;
  const checked = checkRepositories(value.repositories);
  if (!checked.ok) return null;
  return {
    v: 1,
    repositories: checked.value,
    by: typeof value.by === "string" ? value.by : "",
    at: typeof value.at === "string" ? value.at : "",
    ...(value.seeded === true ? { seeded: true as const } : {}),
  };
}

/** What a save sends back, to say which version of the list it changes. */
const revisionOf = (doc: RepositoriesDoc | null): string | null => (doc ? `${doc.at}|${doc.by}` : null);

/**
 * The setting as kept. With none, and a seed in the bucket, the setting is written from the seed
 * first, once: a write that only lands where nothing is yet, so a person's save is never written
 * over. Null when there is neither, or the setting cannot be read. Throws when the bucket cannot.
 */
export async function loadRepositories(deps: Deps): Promise<RepositoriesDoc | null> {
  const store = deps.ui.store;
  if (!store) return null;
  const kept = await store.get("repositories");
  if (kept !== null && kept !== undefined) {
    const doc = repositoriesDocOf(kept);
    if (!doc) deps.recent.note(WHAT, "config/repositories.json could not be read: the repositories in force stay until a save");
    return doc;
  }
  const seed = await installSeed(deps);
  if (seed?.repositories === undefined) return null;
  const checked = checkRepositories(seed.repositories);
  if (!checked.ok) {
    deps.recent.note(WHAT, `the repositories in ${SEED_FILE} were not used: ${checked.why}`);
    return null;
  }
  const doc: RepositoriesDoc = { v: 1, repositories: checked.value, by: SEEDED_BY, at: new Date(deps.now()).toISOString(), seeded: true };
  const objects = skillsObjects(deps);
  if (objects) {
    // Only where nothing is yet: a save that came first stands, and is read instead.
    const written = await objects.putJsonIf("config/repositories.json", doc, { ifNoneMatch: "*" });
    if (written === null) return repositoriesDocOf(await store.get("repositories"));
  } else {
    await store.put("repositories", doc);
  }
  deps.recent.note(WHAT, `set once from ${SEED_FILE}: ${checked.value.map((one) => one.key).join(", ") || "none"}`);
  return doc;
}

/**
 * Puts the repositories set in Settings in force for this call, as applyTeamKey does the team
 * (connector-config.ts): read again after a few seconds, and at once when the change stamp moved.
 * It never throws. A copy that has read them once goes on with what it has when the bucket is
 * slow or down; one that never has waits up to 3 seconds, and answers false if it still could
 * not: the caller then does no repository-scoped work. Without a bucket, nothing changes.
 */
export async function applyRepositories(deps: Deps): Promise<boolean> {
  if (!deps.ui.store) return true;
  const memory = deps.webMemory;
  if (memory.reposRead && memory.repos !== undefined && deps.now() - memory.repos < REPOS_TTL_MS && sinceChange(deps, memory.repos)) {
    return true;
  }
  const at = deps.now();
  try {
    const read = await withinWait(loadRepositories(deps), memory.reposRead ? TEAM_WAIT_MS : TEAM_FIRST_WAIT_MS);
    if (read === "late") memory.bucketLateAt = deps.now();
    else {
      // Nothing kept: a new install works on none. A list that cannot be read leaves the one in force.
      if (read !== null) setRepositories(read.repositories);
      memory.reposRead = true;
    }
  } catch {
    memory.bucketLateAt = deps.now();
  }
  if (memory.reposRead) memory.repos = at;
  return memory.reposRead === true;
}

/**
 * A worker's input, with the repositories in force: the worker goes by them as the function does
 * (the tests it runs, the paths it protects). Any other answer is left as it is.
 */
export function handedRepositories(response: HttpResponse): HttpResponse {
  if (response.statusCode !== 200) return response;
  try {
    const body: unknown = JSON.parse(response.body);
    if (!isRecord(body)) return response;
    return { ...response, body: JSON.stringify({ ...body, repositories: repositories() }) };
  } catch {
    return response;
  }
}

function dataOf(deps: Deps, doc: RepositoriesDoc | null): RepositoriesData {
  return {
    repositories: doc ? doc.repositories : [...repositories()],
    changedBy: doc && !doc.seeded ? doc.by || null : null,
    changedAt: doc ? doc.at || null : null,
    seeded: doc?.seeded === true,
    revision: revisionOf(doc),
    canSave: deps.ui.store !== null,
    generatedAt: new Date(deps.now()).toISOString(),
  };
}

/** GET /api/settings/repositories */
export async function getRepositories({ deps }: WebCall): Promise<HttpResponse> {
  try {
    return json(200, dataOf(deps, await loadRepositories(deps)));
  } catch (error) {
    deps.recent.note("GET /api/settings/repositories", `the setting could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/**
 * Writes the list over exactly the version whose revision the page read, with the bucket's
 * condition: false, and nothing written, when another save landed first, between the read and the
 * write. A store without conditional writes (a test's stand-in) is written as it is.
 */
async function writeOver(store: ConfigStore, doc: RepositoriesDoc, revision: string | null): Promise<boolean> {
  if (!store.getTagged || !store.putIf) {
    await store.put("repositories", doc);
    return true;
  }
  const there = await store.getTagged("repositories");
  if (revisionOf(there === null ? null : repositoriesDocOf(there.value)) !== revision) return false;
  return (await store.putIf("repositories", doc, there === null ? { ifNoneMatch: "*" } : { ifMatch: there.etag })) !== null;
}

/**
 * PUT /api/settings/repositories: the whole list, with the revision the page read. It answers the
 * list as kept now. A list that fails a check is refused with its sentence (400); one changed
 * since the page read it is refused (409, REPOS_STALE), and nothing is written. Of two saves at
 * the same moment over the same revision, one is written and the other is refused so.
 */
export async function saveRepositories({ body, who, deps }: WebCall): Promise<HttpResponse> {
  if (!isRecord(body) || !("revision" in body) || (body.revision !== null && typeof body.revision !== "string")) {
    return json(400, { error: "The repositories could not be read." });
  }
  const checked = checkRepositories(body.repositories);
  if (!checked.ok) return json(400, { error: checked.why });
  const store = deps.ui.store;
  // Kept in one copy's memory, the list would hold for some calls and not for others.
  if (!store) return json(409, { error: NO_BUCKET });
  try {
    const kept = await loadRepositories(deps);
    if (body.revision !== revisionOf(kept)) {
      deps.recent.note(SAVE, `${who.login}'s save was refused: the repositories changed since they read them`);
      return json(409, { error: REPOS_STALE });
    }
    const doc: RepositoriesDoc = { v: 1, repositories: checked.value, by: who.login, at: new Date(deps.now()).toISOString() };
    if (!(await writeOver(store, doc, body.revision))) {
      deps.recent.note(SAVE, `${who.login}'s save was refused: another save landed first`);
      return json(409, { error: REPOS_STALE });
    }
    // In force on this copy at once; every other copy reads it within seconds, at once when told by the stamp.
    setRepositories(doc.repositories);
    deps.recent.note(SAVE, `${who.login} saved ${doc.repositories.length} repositories: ${doc.repositories.map((one) => one.key).join(", ") || "none"}`);
    await moveStamp(deps);
    deps.webMemory.reposRead = true;
    deps.webMemory.repos = deps.now();
    return json(200, dataOf(deps, doc));
  } catch (error) {
    deps.recent.note(SAVE, `the setting could not be saved: ${safeReason(error)}`);
    return upstreamAws();
  }
}
