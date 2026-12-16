import type { AdvisoriesClaims } from "@autopilot/core";
import {
  GATHERING_LOST_MINUTES,
  SECURITY_KEYS,
  SECURITY_SOURCES,
  isGathering,
  matchesName,
  readAdvisoriesNote,
  readAdvisoriesResult,
  readAdvisoriesUpload,
  readGatheringDoc,
  readRematch,
  sourceIsOn,
  whenFor,
  type AdvisoriesInput,
  type DataManifest,
  type GatheringDoc,
  type InventoryForWorker,
  type SignedUpload,
  type Uploaded,
} from "@autopilot/core/security";
import { json, type HttpResponse } from "../http";
import { TASK_MINUTES } from "../launch";
import type { Deps } from "../ports";
import { applyPass } from "../web/security/apply";
import { repositoriesSeen, repositoryById } from "../web/security/registry";
import { bucketOf, changeDoc, readDoc, readManifest, readSettings, readSummary } from "../web/security/store";
import type { SecurityTaskRoute, TaskCall } from "./index";
import { ADDRESS_SECONDS, dataForWorker, readUploaded, workerAnswer } from "./scan";

/**
 * The gathering of the vulnerability data: the worker's calls to the control function. What is
 * said in each call is in packages/core/src/security/tasks.ts, and the data's design in data.ts.
 *
 * /runs/input     AdvisoriesInput: the data sources that are on, the data as it stands, and the
 *                 kept inventory of every repository that is scanned on a schedule. Asked
 *                 twice: at the start, and again before the matching.
 * /runs/upload    AdvisoriesUpload: an address for one piece of the data, at its own key, or
 *                 for one repository's matches.
 * /runs/security  AdvisoriesNote. "data": every piece is up; each is checked to be where the
 *                 manifest says, at that size (sizeOf), and the manifest is kept. A piece
 *                 that is no OSV archive (Trivy's database, trivy/db.tar.gz, up to
 *                 MAX_PIECE_BYTES) is checked the same way. "matches":
 *                 one repository's matches are read (readRematch) and merged (applyPass) as a
 *                 look that speaks for no source, so it adds and never closes; they are left
 *                 unmerged when the repository's kept inventory is of another commit by then.
 * /runs/result    AdvisoriesResult: the gathering is over (SECURITY_KEYS.gathering), with
 *                 what it says of itself.
 * /runs/token     refused: it reads no repository.
 *
 * What it keeps to:
 * - The manifest is kept only when every piece it names is in the bucket at the size it says:
 *   a scan is never handed a manifest it cannot download.
 * - A piece is uploaded to its own key, over the last. A scan that reads a piece while it is
 *   replaced sees that its SHA-256 is not the manifest's, and asks again.
 * - Only the gathering that is going (GatheringDoc.going, within its time) is given an address,
 *   keeps a manifest or merges matches (secondsLeft). Its address ends when it counts as lost.
 *   S3 checks an address's time when an upload begins, not when it ends, so an upload begun
 *   just before could still land: the next gathering starts only once ECS says the lost one's
 *   task has stopped (launchAdvisories), and S3 keeps nothing of an upload that did not finish.
 *   One given up as lost never writes over its successor's pieces.
 * - One repository's matches are one call, so each merge is well within the function's minute.
 * - Only a repository the GitHub App still sees, and whose findings are kept, is matched.
 */

/** How many pieces are looked at at once, when a manifest is handed in. */
const SIZES_AT_ONCE = 8;

export async function handleAdvisoriesTask(call: TaskCall<AdvisoriesClaims, SecurityTaskRoute>): Promise<HttpResponse> {
  switch (call.route) {
    case "/runs/input":
      return await workerAnswer(() => advisoriesInput(call.deps));
    case "/runs/upload":
      return await workerAnswer(async () => {
        const left = await secondsLeft(call);
        return typeof left === "number" ? await advisoriesUpload(call, left) : left;
      });
    case "/runs/security":
      return await workerAnswer(async () => {
        const left = await secondsLeft(call);
        return typeof left === "number" ? await advisoriesNote(call) : left;
      });
    case "/runs/result":
      return await workerAnswer(() => advisoriesResult(call));
    case "/runs/token":
      return json(403, { error: "the gathering reads no repository" });
  }
}

async function advisoriesInput(deps: Deps): Promise<HttpResponse> {
  const [settings, manifest, summary, seen] = await Promise.all([readSettings(deps), readManifest(deps), readSummary(deps), repositoriesSeen(deps)]);
  const objects = bucketOf(deps);
  const inventories: InventoryForWorker[] = [];
  for (const repository of seen.repositories) {
    const entry = summary.repositories[String(repository.id)];
    // Matched: a repository on a schedule whose findings and packages are kept.
    if (!entry?.inventory || entry.counts === null || whenFor(settings, repository.id).schedule.every === "off") continue;
    inventories.push({
      repoId: repository.id,
      repo: repository.fullName,
      commit: entry.inventory.commit,
      url: await objects.downloadUrl(SECURITY_KEYS.inventory(repository.id), ADDRESS_SECONDS, { reader: "service" }),
      bytes: entry.inventory.bytes,
    });
  }
  const input: AdvisoriesInput = {
    kind: "advisories",
    // Every data source that is on, Trivy's database for the base images among them.
    sources: SECURITY_SOURCES.filter((source) => source.sort === "data" && sourceIsOn(settings.sources, source.key)).map((source) => source.key),
    data: await dataForWorker(deps, manifest),
    inventories,
  };
  return json(200, input);
}

/**
 * How many seconds this gathering has before it counts as lost (GATHERING_LOST_MINUTES), when it
 * is the one going: only it uploads, keeps a manifest or merges matches. Any other (given up as
 * lost, or never claimed) is refused with 409 and writes nothing. A newer gathering starts only
 * once this one counts as lost and its task has stopped, so no upload of its lands over the
 * newer one's pieces.
 */
async function secondsLeft(call: TaskCall<AdvisoriesClaims, SecurityTaskRoute>): Promise<number | HttpResponse> {
  const { deps, claims } = call;
  const doc = await readDoc(deps, SECURITY_KEYS.gathering, readGatheringDoc);
  const now = deps.now();
  if (doc.going?.runId !== claims.runId || !isGathering(doc, now)) {
    deps.recent.note("security", `the gathering ${claims.runId} is not the one going: its ${call.route} was refused`);
    return json(409, { error: "this gathering is not the one going: it was given up as lost" });
  }
  return Math.floor((Date.parse(doc.going.startedAt) + GATHERING_LOST_MINUTES * 60_000 - now) / 1000);
}

const contentTypeOf = (name: string): string =>
  name.endsWith(".zip") ? "application/zip" : name.endsWith(".gz") ? "application/gzip" : "application/json";

async function advisoriesUpload(call: TaskCall<AdvisoriesClaims, SecurityTaskRoute>, left: number): Promise<HttpResponse> {
  const asked = readAdvisoriesUpload(call.body);
  if (asked === null) return json(400, { error: "say what is uploaded, a piece or a repository's matches, and its size in bytes" });
  const key = asked.what === "piece" ? SECURITY_KEYS.piece(asked.name) : SECURITY_KEYS.upload(call.claims.runId, matchesName(asked.repoId));
  const contentType = asked.what === "piece" ? contentTypeOf(asked.name) : "application/json";
  const url = await bucketOf(call.deps).uploadUrl(key, contentType, Math.max(1, Math.min(ADDRESS_SECONDS, left)), { bytes: asked.bytes });
  return json(200, { url, contentType, bytes: asked.bytes } satisfies SignedUpload);
}

async function advisoriesNote(call: TaskCall<AdvisoriesClaims, SecurityTaskRoute>): Promise<HttpResponse> {
  const note = readAdvisoriesNote(call.body);
  if (typeof note === "string") return json(400, { error: note });
  return note.what === "data" ? await keepManifest(call, note.data) : await mergeMatches(call, note.repoId, note.matches);
}

/** Keeps the manifest, once every piece it names is in the bucket at the size it says. */
async function keepManifest(call: TaskCall<AdvisoriesClaims, SecurityTaskRoute>, manifest: DataManifest): Promise<HttpResponse> {
  const { deps, claims } = call;
  if (manifest.runId !== claims.runId) return json(400, { error: "the manifest names another task than this one" });
  const objects = bucketOf(deps);
  const missing: string[] = [];
  for (let at = 0; at < manifest.pieces.length; at += SIZES_AT_ONCE) {
    const some = manifest.pieces.slice(at, at + SIZES_AT_ONCE);
    const sizes = await Promise.all(some.map((piece) => objects.sizeOf(SECURITY_KEYS.piece(piece.name))));
    some.forEach((piece, index) => {
      if (sizes[index] !== piece.bytes) missing.push(piece.name);
    });
  }
  if (missing.length > 0) {
    return json(409, { error: `not every piece is in the bucket at the size the manifest says: ${missing.slice(0, 5).join(", ")}` });
  }
  const versionOf = (kept: unknown): string | null =>
    typeof kept === "object" && kept !== null && typeof (kept as { version?: unknown }).version === "string"
      ? (kept as { version: string }).version
      : null;
  // An older build handed in late never takes the place of a newer one.
  const kept = await changeDoc(deps, SECURITY_KEYS.data, (value) => value, (there) => {
    const version = versionOf(there);
    return version !== null && version > manifest.version ? null : manifest;
  });
  if (!kept.changed) return json(409, { error: `a newer build of the data is kept already: ${versionOf(kept.doc) ?? ""}` });
  deps.recent.note("security", `the vulnerability data ${manifest.version} is kept: ${manifest.pieces.length} pieces`);
  return json(200, { ok: true, version: manifest.version });
}

/** Merges one repository's matches: they add, and never close. */
async function mergeMatches(call: TaskCall<AdvisoriesClaims, SecurityTaskRoute>, repoId: number, said: Uploaded): Promise<HttpResponse> {
  const { deps, claims } = call;
  const uploaded = await readUploaded(deps, SECURITY_KEYS.upload(claims.runId, matchesName(repoId)), said);
  if ("refused" in uploaded) return json(400, { error: `the matches cannot be read: ${uploaded.refused}` });
  const rematch = readRematch(uploaded.value);
  if (typeof rematch === "string") return json(400, { error: `the matches cannot be read: ${rematch}` });
  if (rematch.repoId !== repoId) return json(400, { error: "the matches are of another repository than the note says" });

  const repository = repositoryById(await repositoriesSeen(deps), repoId);
  const entry = (await readSummary(deps)).repositories[String(repoId)];
  if (!repository || !entry || entry.counts === null) {
    return json(200, { ok: true, merged: false, why: "the repository is not one whose findings are kept" });
  }
  if (entry.inventory?.commit !== rematch.commit) {
    return json(200, { ok: true, merged: false, why: "the repository was scanned again meanwhile" });
  }
  const applied = await applyPass(deps, {
    repoId,
    repo: repository.fullName,
    at: new Date(deps.now()).toISOString(),
    commit: rematch.commit,
    scan: claims.runId,
    // It has the packages, not the code: it adds, and closes nothing.
    speaksFor: [],
    findings: rematch.findings,
  });
  if (!applied.summarised) return json(503, { error: "the findings are kept and the summary is not: hand the matches in again" });
  deps.recent.note("security", `matched ${repository.fullName}'s packages against new data: ${applied.fresh.length} new`);
  return json(200, { ok: true, merged: true, fresh: applied.fresh.length });
}

async function advisoriesResult(call: TaskCall<AdvisoriesClaims, SecurityTaskRoute>): Promise<HttpResponse> {
  const { deps, claims } = call;
  const result = readAdvisoriesResult(call.body);
  if (result === null) return json(400, { error: "the result says neither done nor failed" });
  const at = new Date(deps.now()).toISOString();
  const over = { endedAt: at, ok: result.status === "done", summary: result.summary || null };
  const startedAt = new Date((claims.exp - (TASK_MINUTES.advisories + 30) * 60) * 1000).toISOString();
  await changeDoc(deps, SECURITY_KEYS.gathering, readGatheringDoc, (doc): GatheringDoc | null => {
    if (doc.going?.runId === claims.runId) return { ...doc, going: null, last: { ...doc.going, ...over } };
    if (doc.last?.runId === claims.runId) return { ...doc, last: { ...doc.last, ...over } };
    // One given up as lost while another goes: it is the last only when none newer ended.
    if (doc.last !== null && doc.last.startedAt > startedAt) return null;
    return { ...doc, last: { runId: claims.runId, by: null, startedAt, ...over } };
  });
  deps.recent.note("security", `the gathering ${claims.runId} is over: ${result.status}`);
  return json(200, { ok: true });
}
