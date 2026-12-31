import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  IMPORTED_KEY,
  IMPORT_SAID,
  repositories,
  NEWER_KEY,
  NEWER_SAID,
  READING_SAID,
  changeKey,
  changeMarkerKey,
  readImportedDoc,
  readNewerDoc,
  readReadingMarker,
  readingMarkerKey,
  repoFullName,
  signRunToken,
  signSession,
  signTaskToken,
  type CodeClaims,
  type ImportedRow,
  type NewerVersionData,
  type RunInput,
  type SkillReadingData,
  type SkillsSettingsData,
} from "@autopilot/core";
import { gitBlobId } from "@autopilot/connectors/skill-source";
import type { Deps, ObjectStorePort } from "../src/ports";
import { NEWER_TICK_EVERY_MS, newerTick } from "../src/skill-newer";
import { tick } from "../src/tick";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, setup, type World } from "./world";

/**
 * A newer version of an imported skill (step 4), through the control function: the tick learns
 * that the source has a newer commit for the folder (GitHub's list of commits, with the last
 * ETag); the page reads it when a person opens it, keeps the copy and starts Codex; Move needs the
 * reading kept and moves the record over the version read; runs started before keep their copy.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const sessionFor = () => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 10 * 86_400 }, RUN_KEY);
const asApp = (method: string, path: string, body?: unknown) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

function bucket(deps: Deps) {
  const kept = new Map<string, { value: unknown; etag: string }>();
  let version = 0;
  let writes = 0;
  const put = (key: string, value: unknown) => {
    writes++;
    kept.set(checkedKey(key), { value: structuredClone(value), etag: `"v${++version}"` });
  };
  const objects: ObjectStorePort & ConditionalObjects = {
    getJson: async (key) => structuredClone(kept.get(checkedKey(key))?.value) ?? null,
    putJson: async (key, value) => void put(key, value),
    getJsonTagged: async (key) => {
      const got = kept.get(checkedKey(key));
      return got ? { value: structuredClone(got.value), etag: got.etag } : null;
    },
    putJsonIf: async (key, value, condition) => {
      const got = kept.get(checkedKey(key));
      const ok = "ifNoneMatch" in condition ? got === undefined : got?.etag === condition.ifMatch;
      if (!ok) return null;
      put(key, value);
      return kept.get(key)!.etag;
    },
    uploadUrl: async () => "https://example.com/upload",
    downloadUrl: async () => "https://example.com/download",
  };
  deps.ui.objects = objects;
  return { kept, get: (key: string) => kept.get(key)?.value, put, writes: () => writes };
}

/* ------------------------------------------------------------------ a made-up GitHub with two versions */

const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
const OLD = sha("old");
const NEW = sha("new");
const skillMd = (name: string, step: string) => `---\nname: ${name}\ndescription: Write a migration.\n---\n\n# Steps\n\n${step}\n`;
type Files = Record<string, { text: string; program?: boolean }>;
const V1: Files = { "SKILL.md": { text: skillMd("safe-migrations", "Fill it in batches.") } };
const V2: Files = { "SKILL.md": { text: skillMd("safe-migrations", "Fill it in batches of at most 10,000 rows.") }, "scripts/check.sh": { text: "#!/bin/sh\necho ok\n", program: true } };

interface Gh {
  head: string;
  versions: Map<string, Files>;
  /** What the list of commits answers: the newest touching the folder. Null: 404. */
  newest: string | null;
  etag: string;
  dates: Map<string, string>;
  asked: { url: URL; auth: string | null; ifNoneMatch: string | null }[];
  rate: boolean;
  fail: boolean;
}

function fakeGitHub(): Gh & { fetchGitHub: (input: string, init?: RequestInit) => Promise<Response> } {
  const gh: Gh = {
    head: OLD,
    versions: new Map([
      [OLD, V1],
      [NEW, V2],
    ]),
    newest: OLD,
    etag: '"e-old"',
    dates: new Map([
      [OLD, "2026-11-14T10:00:00Z"],
      [NEW, "2026-12-09T10:00:00Z"],
    ]),
    asked: [],
    rate: false,
    fail: false,
  };
  const base = "/repos/example-org/agent-skills";
  const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers });
  const fetchGitHub = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    gh.asked.push({ url, auth: headers.get("authorization"), ifNoneMatch: headers.get("if-none-match") });
    if (gh.fail) throw new Error("network down");
    if (url.hostname !== "api.github.com") throw new Error("another host");
    const path = url.pathname;
    if (gh.rate) return new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(NOW / 1000) + 30 * 60) } });
    if (path === `${base}/commits`) {
      if (gh.newest === null) return new Response("{}", { status: 404 });
      if (headers.get("if-none-match") === gh.etag) return new Response(null, { status: 304, headers: { etag: gh.etag } });
      return json([{ sha: gh.newest, commit: { committer: { date: gh.dates.get(gh.newest) } } }], { etag: gh.etag });
    }
    if (path === base) return json({ name: "agent-skills", owner: { login: "example-org" }, private: false, visibility: "public", default_branch: "main", license: { spdx_id: "MIT" } });
    if (path === `${base}/git/matching-refs/heads/main`) return json([{ ref: "refs/heads/main", object: { sha: gh.head, type: "commit" } }]);
    if (path.startsWith(`${base}/git/matching-refs/`)) return json([]);
    const compare = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path);
    if (compare) return json(compare[1] === compare[2] ? { status: "identical", behind_by: 0 } : compare[1] === OLD && compare[2] === NEW ? { status: "ahead", behind_by: 0 } : { status: "diverged", behind_by: 1 });
    const commit = /\/git\/commits\/([0-9a-f]{40})$/.exec(path);
    if (commit && gh.versions.has(commit[1]!)) return json({ sha: commit[1], committer: { date: gh.dates.get(commit[1]!) }, tree: { sha: sha(`root ${commit[1]}`) } });
    for (const [at, files] of gh.versions) {
      const folder = sha(`folder ${at}`);
      if (path === `${base}/git/trees/${sha(`root ${at}`)}`) return json({ tree: [{ path: "skills", mode: "040000", type: "tree", sha: sha(`skills ${at}`) }] });
      if (path === `${base}/git/trees/${sha(`skills ${at}`)}`) return json({ tree: [{ path: "safe-migrations", mode: "040000", type: "tree", sha: folder }] });
      if (path === `${base}/git/trees/${folder}`) {
        const entries: unknown[] = [];
        for (const [name, one] of Object.entries(files)) {
          const dir = name.split("/").slice(0, -1).join("/");
          if (dir && !entries.some((entry) => (entry as { path: string }).path === dir)) entries.push({ path: dir, mode: "040000", type: "tree", sha: sha(dir) });
          entries.push({ path: name, mode: one.program ? "100755" : "100644", type: "blob", sha: gitBlobId(new TextEncoder().encode(one.text)), size: new TextEncoder().encode(one.text).length });
        }
        return json({ tree: entries, truncated: false });
      }
      for (const one of Object.values(files)) {
        const id = gitBlobId(new TextEncoder().encode(one.text));
        if (path === `${base}/git/blobs/${id}`) return json({ encoding: "base64", content: Buffer.from(one.text).toString("base64") });
      }
    }
    return new Response("{}", { status: 404 });
  };
  return Object.assign(gh, { fetchGitHub });
}

function ready() {
  const world = setup({ web: WEB_ON, person: ADMIN });
  const s3 = bucket(world.deps);
  const gh = fakeGitHub();
  world.deps.fetchGitHub = gh.fetchGitHub;
  world.deps.publicBaseUrl = "https://abc123xyz.lambda-url.us-east-1.on.aws";
  return { ...world, s3, gh };
}

const call = async <T = any>(deps: Deps, method: string, path: string, body?: unknown) => {
  const response = await http(asApp(method, path, body), deps);
  return { status: response.statusCode, body: JSON.parse(response.body) as T & { error?: string } };
};

/** A reading handed in for a copy, as the task Look (or the newer page) started hands it in. */
async function readByCodex(deps: Deps, copy: string) {
  const marker = readReadingMarker(await deps.ui.objects!.getJson(readingMarkerKey(copy)))!;
  const token = signTaskToken({ v: 1, runId: marker.runId, exp: NOW / 1000 + 3600, kind: "skill-reading", copy }, RUN_KEY);
  await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${token}` }), deps);
  const handed = await http(httpEvent("POST", "/runs/result", JSON.stringify({ status: "read", answer: { does: ["Writes a migration."], reaches: [] }, model: "gpt-5.6-sol", effort: "high" }), { authorization: `Bearer ${token}` }), deps);
  expect(handed.statusCode).toBe(200);
}

/** Look at the skill at OLD and add it, with its reading kept. */
async function added(deps: Deps, address = "https://github.com/example-org/agent-skills/tree/main/skills/safe-migrations") {
  const looked = await call<{ look: string }>(deps, "POST", "/api/settings/skills/look", { address });
  expect(looked.status).toBe(200);
  const read = (await call<SkillReadingData>(deps, "GET", `/api/settings/skills/looks/${looked.body.look}`)).body;
  await readByCodex(deps, read.copy);
  const add = await call(deps, "POST", "/api/settings/skills/imported", { look: looked.body.look, copy: read.copy });
  expect(add.status).toBe(200);
  return read;
}

/** The source moves on: the branch and the folder's newest commit are NEW. */
const moveOn = (gh: Gh) => {
  gh.head = NEW;
  gh.newest = NEW;
  gh.etag = '"e-new"';
};

const rowOf = async (deps: Deps): Promise<ImportedRow> => (await call<SkillsSettingsData>(deps, "GET", "/api/settings/skills")).body.imported![0]!;
const newerOf = (deps: Deps) => call<NewerVersionData>(deps, "GET", "/api/settings/skills/imported/safe-migrations/newer");
const later = (deps: Deps, ms: number) => {
  const at = deps.now() + ms;
  deps.now = () => at;
};

describe("the tick looks for a newer version", () => {
  it("asks once a day per source, with the last ETag, and a new commit puts the mark on the row and the page", async () => {
    const { deps, gh } = ready();
    await added(deps);
    gh.asked.length = 0;
    await newerTick(deps, async () => null);
    const first = gh.asked.filter((one) => one.url.pathname.endsWith("/commits"));
    expect(first).toHaveLength(1);
    expect(first[0]!.url.search).toBe("?sha=main&path=skills%2Fsafe-migrations&per_page=1");
    expect((await rowOf(deps)).newer).toBeUndefined();

    // Ten minutes on, the day is not up: nothing is asked.
    later(deps, NEWER_TICK_EVERY_MS);
    gh.asked.length = 0;
    await newerTick(deps, async () => null);
    expect(gh.asked).toHaveLength(0);

    moveOn(gh);
    later(deps, 24 * 60 * 60_000);
    await newerTick(deps, async () => null);
    const asked = gh.asked.find((one) => one.url.pathname.endsWith("/commits"))!;
    expect(asked.ifNoneMatch).toBe('"e-old"');
    expect((await rowOf(deps)).newer).toEqual({ commit: NEW, at: "2026-12-09T10:00:00.000Z" });
    const page = (await call<SkillReadingData>(deps, "GET", "/api/settings/skills/imported/safe-migrations")).body;
    expect(page.newer).toEqual({ commit: NEW, at: "2026-12-09T10:00:00.000Z" });
    // The tick fetches no file and starts no reading: it asks only that the branch is still there.
    expect(gh.asked.filter((one) => one.url.pathname.includes("/git/")).map((one) => one.url.pathname)).toEqual(["/repos/example-org/agent-skills/git/matching-refs/heads/main"]);
  });

  it("an unchanged answer changes nothing but the day it was asked", async () => {
    const { deps, gh } = ready();
    await added(deps);
    await newerTick(deps, async () => null);
    const before = readNewerDoc(await deps.ui.objects!.getJson(NEWER_KEY))!.checks[0]!;
    later(deps, 24 * 60 * 60_000);
    await newerTick(deps, async () => null);
    const after = readNewerDoc(await deps.ui.objects!.getJson(NEWER_KEY))!.checks[0]!;
    expect(gh.asked.at(-1)!.ifNoneMatch).toBe('"e-old"');
    expect({ ...after, askedAt: null }).toEqual({ ...before, askedAt: null });
    expect(after.askedAt).not.toBe(before.askedAt);
  });

  it("never asks about a skill added at a commit's id, and its page says so", async () => {
    const { deps, gh } = ready();
    gh.head = OLD;
    await added(deps, `https://github.com/example-org/agent-skills/tree/${OLD}/skills/safe-migrations`);
    gh.asked.length = 0;
    await newerTick(deps, async () => null);
    expect(gh.asked).toHaveLength(0);
    expect((await call<SkillReadingData>(deps, "GET", "/api/settings/skills/imported/safe-migrations")).body.watch).toBe("fixed");
  });

  it("says a source that is gone on the page, and is no error", async () => {
    const { deps, gh } = ready();
    await added(deps);
    gh.newest = null;
    expect(await newerTick(deps, async () => null)).toContain("asked about 1");
    const page = (await call<SkillReadingData>(deps, "GET", "/api/settings/skills/imported/safe-migrations")).body;
    expect(page.watch).toEqual({ goneOn: new Date(NOW).toISOString() });
    expect(page.newer).toBeNull();
  });

  it("waits the time GitHub names after a rate refusal, and never fails when GitHub cannot be reached", async () => {
    const { deps, gh } = ready();
    await added(deps);
    gh.rate = true;
    await newerTick(deps, async () => null);
    const doc = readNewerDoc(await deps.ui.objects!.getJson(NEWER_KEY))!;
    expect(Date.parse(doc.pausedUntil!)).toBe(NOW + 30 * 60_000);
    gh.rate = false;
    gh.asked.length = 0;
    later(deps, NEWER_TICK_EVERY_MS);
    await newerTick(deps, async () => null);
    expect(gh.asked).toHaveLength(0);
    gh.fail = true;
    later(deps, 30 * 60_000);
    await expect(newerTick(deps, async () => null)).resolves.toBe("skills: asked about 1 imported skill(s)");
    await expect(tick(deps)).resolves.toBeDefined();
  });

  it("asks at most three skills a tick", async () => {
    const { deps, gh } = ready();
    const doc = readImportedDoc(await deps.ui.objects!.getJson(IMPORTED_KEY));
    expect(doc).toBeNull();
    // Five records by hand, each its own folder.
    const record = (name: string) => ({
      name,
      description: "x",
      source: { owner: "example-org", repo: "agent-skills", path: `skills/${name}`, ref: "main" },
      commit: OLD,
      committedAt: "2026-11-14T10:00:00.000Z",
      licence: { name: null, where: "none" },
      asksToUse: null,
      counts: { files: 1, bytes: 1, programs: 0 },
      copy: "a".repeat(64),
      addedBy: "octo-cat",
      addedAt: "2026-11-15T00:00:00.000Z",
    });
    await deps.ui.objects!.putJson(IMPORTED_KEY, { v: 1, skills: ["a", "b", "c", "d", "e"].map(record) });
    await newerTick(deps, async () => null);
    expect(gh.asked.filter((one) => one.url.pathname.endsWith("/commits"))).toHaveLength(3);
  });
});

describe("the newer version's page", () => {
  async function seen() {
    const world = ready();
    const read = await added(world.deps);
    moveOn(world.gh);
    await newerTick(world.deps, async () => null);
    return { ...world, read };
  }

  it("a GET reads no GitHub and writes nothing: the page is told it is not read yet", async () => {
    const { deps, gh, s3 } = await seen();
    gh.asked.length = 0;
    const writes = s3.writes();
    const page = await newerOf(deps);
    expect(page.body).toMatchObject({ state: "unread", to: { commit: NEW }, comparison: null });
    expect(gh.asked).toHaveLength(0);
    expect(s3.writes()).toBe(writes);
  });

  it("opening it reads the new version, keeps its copy, starts Codex's reading and what changed, and shows the difference", async () => {
    const { deps, launches, read } = await seen();
    const before = launches.length;
    const opened = await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    expect(opened.status).toBe(200);
    const page = (await newerOf(deps)).body;
    expect(page.state).toBe("read");
    expect(page.comparison!.programsAdded).toEqual(["scripts/check.sh"]);
    expect(page.comparison!.files.map((one) => [one.path, one.status])).toEqual([
      ["SKILL.md", "changed"],
      ["scripts/check.sh", "added"],
    ]);
    expect(page.reading).toMatchObject({ state: "reading" });
    expect(page.change).toMatchObject({ state: "reading" });
    expect(launches.length - before).toBe(2);
    expect(await deps.ui.objects!.getJson(changeMarkerKey(read.copy, page.copy!))).not.toBeNull();
  });

  it("Move needs the new copy's reading kept, then moves the record over the version read; runs before keep the old copy", async () => {
    const { deps, read } = await seen();
    expect((await call(deps, "PUT", "/api/settings/skills", await switchBody(deps))).status).toBe(200);
    const before = await runInput(deps);
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    const page = (await newerOf(deps)).body;
    const refused = await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/move", { copy: page.copy });
    expect(refused).toMatchObject({ status: 409, body: { error: NEWER_SAID.reading } });
    await readByCodex(deps, page.copy!);
    // Move does not wait for what changed: that is still being written.
    const moved = await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/move", { copy: page.copy });
    expect(moved.status).toBe(200);
    const record = readImportedDoc(await deps.ui.objects!.getJson(IMPORTED_KEY))!.skills[0]!;
    expect(record).toMatchObject({ commit: NEW, copy: page.copy, moved: { by: "octo-cat", from: OLD }, counts: { programs: 1 } });
    // Still on where it was on; the run started before named the old copy, one after names the new.
    expect(before.skills?.runImports?.[0]?.copy).toBe(read.copy);
    expect((await runInput(deps)).skills?.runImports?.[0]).toMatchObject({ commit: NEW, copy: page.copy });
    // The Send sheet's Imported group and the default import name the new commit: they read the record.
    const key = repositories().find((target) => repoFullName(target) === REPO)!.key;
    const offered = (await call<{ imported: { commit: string }[]; defaultImport?: string }>(deps, "GET", `/api/repos/${key}/skills`)).body;
    expect(offered.imported.map((one) => one.commit)).toEqual([NEW]);
    expect(offered.defaultImport).toBe("safe-migrations");
    // The mark goes away; the page shows who moved it.
    expect((await rowOf(deps)).newer).toBeUndefined();
    expect((await rowOf(deps)).moved).toMatchObject({ by: "octo-cat" });
    // The repository's form (its switches and its default-import control) reads these rows.
    expect((await rowOf(deps)).commit).toBe(NEW);
    expect((await newerOf(deps)).body.state).toBe("none");
    // A second Move of the same copy is refused: there is nothing newer to move to.
    expect((await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/move", { copy: page.copy })).status).toBe(409);
  });

  it("a slower read never writes over what another learned meanwhile, nor the tick over a person's", async () => {
    const { deps, s3, gh } = await seen();
    const learned = () => readNewerDoc(s3.get(NEWER_KEY))!.checks[0]!;
    const LATER = { commit: sha("later"), at: "2026-12-10T10:00:00.000Z" };
    /** Once, while the next read of GitHub that `when` names is under way: another write lands. */
    const meanwhile = (when: (url: URL) => boolean, write: () => void) => {
      const fetchGitHub = deps.fetchGitHub!;
      let done = false;
      deps.fetchGitHub = async (input, init) => {
        if (!done && when(new URL(input))) {
          done = true;
          write();
        }
        return fetchGitHub(input, init);
      };
      return () => (deps.fetchGitHub = fetchGitHub);
    };
    // A person's read of NEW is slow to fetch its files; another read learned LATER meanwhile.
    const undo = meanwhile((url) => url.pathname.includes("/git/blobs/"), () => s3.put(NEWER_KEY, { ...readNewerDoc(s3.get(NEWER_KEY))!, checks: [{ ...learned(), newest: LATER }] }));
    const slow = await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    undo();
    expect(slow).toMatchObject({ status: 409, body: { error: IMPORT_SAID.busy } });
    expect(learned()).toMatchObject({ newest: LATER, fetched: null });

    // The tick asks from the check it read; a person's read of NEW lands meanwhile, with a commit
    // found to change nothing: the tick's answer is not written over either.
    s3.put(NEWER_KEY, { ...readNewerDoc(s3.get(NEWER_KEY))!, checks: [{ ...learned(), newest: { commit: NEW, at: "2026-12-09T10:00:00.000Z" } }] });
    expect((await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {})).status).toBe(200);
    const read = learned();
    expect(read.fetched).toMatchObject({ commit: NEW });
    later(deps, 24 * 60 * 60_000);
    gh.etag = '"e-later"';
    const quiet = sha("quiet");
    const undoTick = meanwhile((url) => url.pathname.endsWith("/commits"), () => s3.put(NEWER_KEY, { ...readNewerDoc(s3.get(NEWER_KEY))!, checks: [{ ...learned(), quiet: [quiet] }] }));
    await newerTick(deps, async () => null);
    undoTick();
    expect(learned()).toEqual({ ...read, quiet: [quiet] });
    // Asked again by the next tick, from the check as it now is.
    later(deps, NEWER_TICK_EVERY_MS);
    await newerTick(deps, async () => null);
    expect(learned()).toMatchObject({ quiet: [quiet], fetched: { commit: NEW }, etag: '"e-later"' });
  });

  it("refuses Move to a version read once a check has learned of a later one, and moves nothing", async () => {
    const { deps, s3 } = await seen();
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    const page = (await newerOf(deps)).body;
    await readByCodex(deps, page.copy!);
    // The page stays open; meanwhile a check learns the branch moved on again, and keeps what was read.
    const doc = readNewerDoc(s3.get(NEWER_KEY))!;
    const later = { commit: sha("later"), at: new Date(Date.parse(doc.checks[0]!.newest!.at) + 3_600_000).toISOString() };
    s3.put(NEWER_KEY, { ...doc, checks: doc.checks.map((one) => ({ ...one, newest: later })) });
    const moved = await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/move", { copy: page.copy });
    expect(moved).toMatchObject({ status: 409, body: { error: NEWER_SAID.changed } });
    expect(readImportedDoc(s3.get(IMPORTED_KEY))!.skills[0]!.commit).toBe(OLD);
    // The page now says the later one is not read yet.
    expect((await newerOf(deps)).body).toMatchObject({ state: "unread", to: { commit: later.commit } });
  });

  it("refuses a newer version that names itself otherwise, and says so with no Move", async () => {
    const { deps, gh } = ready();
    await added(deps);
    gh.versions.set(NEW, { "SKILL.md": { text: skillMd("other-name", "x") } });
    moveOn(gh);
    await newerTick(deps, async () => null);
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    const page = (await newerOf(deps)).body;
    expect(page).toMatchObject({ state: "refused", refused: NEWER_SAID.otherName("other-name", "safe-migrations"), copy: null });
  });

  it("says why a newer version that breaks a rule cannot be moved to", async () => {
    const { deps, gh } = ready();
    await added(deps);
    gh.versions.set(NEW, { "README.md": { text: "no skill here\n" } });
    moveOn(gh);
    await newerTick(deps, async () => null);
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    expect((await newerOf(deps)).body).toMatchObject({ state: "refused", refused: "The newer version has no SKILL.md, so it is not a skill any more." });
  });

  it("a newest commit that changes nothing in the skill's files is said once and never marked again", async () => {
    const { deps, gh } = ready();
    await added(deps);
    gh.versions.set(NEW, V1);
    moveOn(gh);
    await newerTick(deps, async () => null);
    expect((await rowOf(deps)).newer).toBeDefined();
    const opened = await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    expect(opened.body).toMatchObject({ same: true });
    expect((await rowOf(deps)).newer).toBeUndefined();
    expect((await newerOf(deps)).body.state).toBe("same");
  });

  it("keeps what Codex says changed once, checked, and refuses an answer out of shape", async () => {
    const { deps, read } = await seen();
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    const page = (await newerOf(deps)).body;
    const marker = readReadingMarker(await deps.ui.objects!.getJson(changeMarkerKey(read.copy, page.copy!)))!;
    const token = signTaskToken({ v: 1, runId: marker.runId, exp: NOW / 1000 + 3600, kind: "skill-reading", copy: page.copy!, from: read.copy }, RUN_KEY);
    const input = await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${token}` }), deps);
    expect(JSON.parse(input.body)).toMatchObject({ kind: "skill-change", from: read.copy, to: page.copy });
    const bad = await http(httpEvent("POST", "/runs/result", JSON.stringify({ status: "changed", answer: { changed: Array.from({ length: 13 }, () => "x") }, model: null, effort: "high" }), { authorization: `Bearer ${token}` }), deps);
    expect(bad.statusCode).toBe(400);
    expect((await newerOf(deps)).body.change).toMatchObject({ state: "failed" });
    // Ask Codex again starts another task; its answer is kept once.
    expect((await call(deps, "POST", `/api/settings/skills/changes/${read.copy}/${page.copy}/read`, {})).status).toBe(200);
    const again = readReadingMarker(await deps.ui.objects!.getJson(changeMarkerKey(read.copy, page.copy!)))!;
    expect(again.runId).not.toBe(marker.runId);
    const token2 = signTaskToken({ v: 1, runId: again.runId, exp: NOW / 1000 + 3600, kind: "skill-reading", copy: page.copy!, from: read.copy }, RUN_KEY);
    const good = await http(httpEvent("POST", "/runs/result", JSON.stringify({ status: "changed", answer: { changed: ["Batches are now at most 10,000 rows.\nAnd more."] }, model: "gpt-5.6-sol", effort: "high" }), { authorization: `Bearer ${token2}` }), deps);
    expect(good.statusCode).toBe(200);
    expect((await newerOf(deps)).body.change).toMatchObject({ state: "kept", lines: ["Batches are now at most 10,000 rows. And more."] });
    expect(await deps.ui.objects!.getJson(changeKey(read.copy, page.copy!))).not.toBeNull();
    // The first task's token no longer reaches it.
    expect((await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${token}` }), deps)).statusCode).toBe(409);
  });

  it("asks Codex what changed only for the pair a live import's page shows", async () => {
    const { deps, read } = await seen();
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {});
    const page = (await newerOf(deps)).body;
    const ask = (from: string, to: string) => call(deps, "POST", `/api/settings/skills/changes/${from}/${to}/read`, {});
    // Both copies are kept, but no live import shows them this way round.
    expect((await ask(page.copy!, read.copy)).status).toBe(404);
    expect((await ask(read.copy, "e".repeat(64))).status).toBe(404);
    expect((await ask(read.copy, page.copy!)).status).toBe(200);
    // Once the import is removed, its pair is no one's.
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/remove", {});
    expect((await ask(read.copy, page.copy!)).status).toBe(404);
  });

  it("refuses Move with a copy the page did not read, and asks for a reading that was never made", async () => {
    const { deps } = await seen();
    expect((await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/move", { copy: "f".repeat(64) })).body.error).toBe(NEWER_SAID.readingNeeded);
    expect((await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/newer/read", {})).status).toBe(200);
  });
});

/* ------------------------------------------------------------------ a run's input */

const runClaims = (): CodeClaims => ({ v: 1, runId: "bbbbbbbbbbbb", issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: "autopilot/eng-42-x", exp: NOW / 1000 + 3600 });
async function runInput(deps: Deps): Promise<RunInput> {
  const answer = await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${signRunToken(runClaims(), RUN_KEY)}` }), deps);
  expect(answer.statusCode).toBe(200);
  return JSON.parse(answer.body) as RunInput;
}
async function switchBody(deps: Deps) {
  const data = (await call<SkillsSettingsData>(deps, "GET", "/api/settings/skills")).body;
  const row = data.repos.find((one) => one.repo === REPO)!;
  // As the page sends it: each switch on with the id of the row it shows.
  const importedIds = { "safe-migrations": data.imported!.find((one) => one.name === "safe-migrations")!.id! };
  return { repo: REPO, settings: { ...row.settings, imported: ["safe-migrations"], importedIds, defaultImport: "safe-migrations" }, revision: row.revision };
}
