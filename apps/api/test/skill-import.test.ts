import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  IMPORTED_KEY,
  IMPORT_SAID,
  LISTING_SAID,
  MAX_IMPORTED,
  MAX_IMPORTED_RECORDS,
  READING_FAILED_WORDS,
  READING_SAID,
  readKeptReading,
  readingKey,
  readImportedDoc,
  readReadingMarker,
  readingMarkerKey,
  repositories,
  SKILLS_SAID,
  copyKey,
  defaultRepoSkillSettings,
  lookKey,
  repoFullName,
  signRunToken,
  signSession,
  signTaskToken,
  type CodeClaims,
  type RepoSkillSettings,
  type RunInput,
  type SkillListing,
  type SkillReadingData,
  type SkillsSettingsData,
} from "@autopilot/core";
import { gitBlobId } from "@autopilot/connectors/skill-source";
import type { Deps, ObjectStorePort } from "../src/ports";
import { STAMP_KEY } from "../src/stamp";
import { addImported as addRoute, removeImported as removeRoute } from "../src/web/settings/skill-import";
import type { WebCall } from "../src/web/route";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, noted, setup, type World } from "./world";

/**
 * Add a skill from outside, step 1, through the control function: Look reads a made-up GitHub
 * (deps.fetchGitHub) and keeps the copy; Read it shows the kept copy; Add, Remove and the
 * switches write the record and the settings; a run's input names what is on; and a copy is
 * handed only to a run that was given it. The bucket is a map with S3's conditional writes.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const [BACKEND, , WEB] = repositories().map(repoFullName) as [string, string, string];

const sessionFor = () => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600 }, RUN_KEY);
const asApp = (method: string, path: string, body?: unknown) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

function bucket(deps: Deps) {
  const kept = new Map<string, { value: unknown; etag: string }>();
  let version = 0;
  const put = (key: string, value: unknown) => kept.set(checkedKey(key), { value: structuredClone(value), etag: `"v${++version}"` });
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
  return { kept, put, get: (key: string) => kept.get(key)?.value };
}

/* ------------------------------------------------------------------ a made-up GitHub */

const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
const COMMIT = sha("commit");
const DESCRIPTION = "Write a database migration that can run on a live table.";
const skillMd = (name: string) => `---\nname: ${name}\ndescription: ${DESCRIPTION}\nallowed-tools: Bash, Read\n---\n\n# Steps\n\nRun scripts/check.sh before you finish.\n`;
const SCRIPT = "#!/bin/sh\necho checking\n";

/** One public repository, example-org/agent-skills, with a skill folder per name under skills/. */
function fakeGitHub(folders: Record<string, Record<string, { text: string; program?: boolean }>>, repo: Record<string, unknown> = {}) {
  const asked: { url: string; auth: string | null }[] = [];
  const blobs = new Map<string, string>();
  const trees = new Map<string, unknown>();
  const skillsTree: unknown[] = [];
  // The whole repository, as one recursive tree: what a listing reads.
  const rootEntries: Record<string, unknown>[] = [{ path: "skills", mode: "040000", type: "tree", sha: sha("skills") }];
  for (const [name, files] of Object.entries(folders)) {
    const folderSha = sha(`folder ${name}`);
    skillsTree.push({ path: name, mode: "040000", type: "tree", sha: folderSha });
    rootEntries.push({ path: `skills/${name}`, mode: "040000", type: "tree", sha: folderSha });
    const entries: unknown[] = [];
    const dirs = new Set<string>();
    for (const [path, file] of Object.entries(files)) {
      const id = gitBlobId(new TextEncoder().encode(file.text));
      blobs.set(id, file.text);
      const dir = path.split("/").slice(0, -1).join("/");
      if (dir && !dirs.has(dir)) {
        dirs.add(dir);
        entries.push({ path: dir, mode: "040000", type: "tree", sha: sha(dir) });
      }
      entries.push({ path, mode: file.program ? "100755" : "100644", type: "blob", sha: id, size: new TextEncoder().encode(file.text).length });
    }
    trees.set(`${folderSha}?recursive=1`, { sha: folderSha, tree: entries, truncated: false });
    for (const entry of entries as Record<string, unknown>[]) rootEntries.push({ ...entry, path: `skills/${name}/${entry.path as string}` });
  }
  trees.set(`${sha("root")}?recursive=1`, { sha: sha("root"), tree: rootEntries, truncated: false });
  trees.set(sha("root"), { sha: sha("root"), tree: [{ path: "skills", mode: "040000", type: "tree", sha: sha("skills") }], truncated: false });
  trees.set(sha("skills"), { sha: sha("skills"), tree: skillsTree, truncated: false });
  const base = "/repos/example-org/agent-skills";
  const fetchGitHub = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    asked.push({ url: input, auth: new Headers(init?.headers).get("authorization") });
    if (url.hostname !== "api.github.com") throw new Error("another host");
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const path = url.pathname;
    if (path === base) return json({ name: "agent-skills", owner: { login: "example-org" }, private: false, visibility: "public", default_branch: "main", license: { spdx_id: "Apache-2.0" }, ...repo });
    if (path === `${base}/git/matching-refs/heads/main`) return json([{ ref: "refs/heads/main", object: { sha: COMMIT, type: "commit" } }]);
    if (path.startsWith(`${base}/git/matching-refs/`)) return json([]);
    if (path === `${base}/git/commits/${COMMIT}`) return json({ sha: COMMIT, committer: { date: "2026-12-04T17:28:56Z" }, tree: { sha: sha("root") } });
    const tree = /\/git\/trees\/([0-9a-f]{40})$/.exec(path);
    if (tree) {
      const found = trees.get(url.searchParams.get("recursive") === "1" ? `${tree[1]}?recursive=1` : tree[1]!);
      if (found) return json(found);
    }
    const blob = /\/git\/blobs\/([0-9a-f]{40})$/.exec(path);
    if (blob && blobs.has(blob[1]!)) return json({ encoding: "base64", content: Buffer.from(blobs.get(blob[1]!)!).toString("base64") });
    return new Response("{}", { status: 404 });
  };
  return { asked, fetchGitHub };
}

const SAFE = { "SKILL.md": { text: skillMd("safe-migrations") }, "scripts/check.sh": { text: SCRIPT, program: true } };
const addressOf = (folder: string) => `https://github.com/example-org/agent-skills/tree/main/skills/${folder}`;

function ready(folders: Record<string, Record<string, { text: string; program?: boolean }>> = { "safe-migrations": SAFE }) {
  const world = setup({ web: WEB_ON, person: ADMIN });
  const s3 = bucket(world.deps);
  const gh = fakeGitHub(folders);
  world.deps.fetchGitHub = gh.fetchGitHub;
  world.deps.publicBaseUrl = "https://abc123xyz.lambda-url.us-east-1.on.aws";
  return { ...world, s3, gh };
}

const bodyOf = <T = any>(response: { body: string }) => JSON.parse(response.body) as T;
const call = async <T = any>(deps: Deps, method: string, path: string, body?: unknown) => {
  const response = await http(asApp(method, path, body), deps);
  return { status: response.statusCode, body: bodyOf<T & { error?: string }>(response) };
};
const look = (deps: Deps, folder: string) => call<{ look: string }>(deps, "POST", "/api/settings/skills/look", { address: addressOf(folder) });
const reading = (deps: Deps, hash: string) => call<SkillReadingData>(deps, "GET", `/api/settings/skills/looks/${hash}`);
const add = (deps: Deps, hashes: { look: string; copy: string }) => call<{ name: string }>(deps, "POST", "/api/settings/skills/imported", hashes);
/** Codex's reading handed in, as the reading task Look started hands it in. */
async function readByCodex(deps: Deps, copy: string, answer: unknown = { does: ["Writes a migration that can run on a live table."], reaches: [] }) {
  const marker = readReadingMarker(await deps.ui.objects!.getJson(readingMarkerKey(copy)));
  expect(marker).not.toBeNull();
  const token = signTaskToken({ v: 1, runId: marker!.runId, exp: NOW / 1000 + 3600, kind: "skill-reading", copy }, RUN_KEY);
  const asked = await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${token}` }), deps);
  const handed = await http(httpEvent("POST", "/runs/result", JSON.stringify({ status: "read", answer, model: "gpt-5.6-sol", effort: "high" }), { authorization: `Bearer ${token}` }), deps);
  return { asked, handed, token };
}

async function lookAndAdd(deps: Deps, folder = "safe-migrations") {
  const looked = await look(deps, folder);
  expect(looked.status).toBe(200);
  const before = await reading(deps, looked.body.look);
  if (before.body.reading?.state !== "kept") expect((await readByCodex(deps, before.body.copy)).handed.statusCode).toBe(200);
  const read = await reading(deps, looked.body.look);
  return { read: read.body, added: await add(deps, { look: looked.body.look, copy: read.body.copy }) };
}
const settingsOf = (deps: Deps) => call<SkillsSettingsData>(deps, "GET", "/api/settings/skills");
async function switchOn(deps: Deps, repo: string, imported: string[], change: Partial<RepoSkillSettings> = {}) {
  const row = (await settingsOf(deps)).body.repos.find((one) => one.repo === repo)!;
  return call<SkillsSettingsData>(deps, "PUT", "/api/settings/skills", { repo, settings: { ...row.settings, ...change, imported }, revision: row.revision });
}

describe("Look and Read it", () => {
  it("reads the folder, keeps the copy and the reading at keys made from what they hold, and shows every file", async () => {
    const { deps, s3, tokens, gh } = ready();
    const looked = await look(deps, "safe-migrations");
    expect(looked.status).toBe(200);
    expect(looked.body.look).toMatch(/^[0-9a-f]{64}$/);
    const read = await reading(deps, looked.body.look);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      look: looked.body.look,
      name: "safe-migrations",
      description: DESCRIPTION,
      source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
      commit: COMMIT,
      licence: { name: "Apache-2.0", where: "repository" },
      asksToUse: "Bash, Read",
      counts: { files: 2, programs: 1 },
      inLibrary: null,
      cannotAdd: null,
    });
    expect(read.body.files).toEqual([
      { path: "SKILL.md", program: false, bytes: skillMd("safe-migrations").length, text: skillMd("safe-migrations") },
      { path: "scripts/check.sh", program: true, bytes: SCRIPT.length, text: SCRIPT },
    ]);
    expect(s3.get(copyKey(read.body.copy))).toBeDefined();
    expect(s3.get(lookKey(looked.body.look))).toBeDefined();
    // The App's token for the reads: metadata alone, for one repository it is installed on.
    expect(tokens).toEqual([{ repo: repositories()[0]!.name, access: "meta" }]);
    expect(gh.asked.every((one) => one.url.startsWith("https://api.github.com/") && one.auth === "Bearer token-meta")).toBe(true);
    // The outside world's words are never in a note.
    expect(noted(deps).join("\n")).not.toContain("safe-migrations");
    expect(noted(deps).join("\n")).not.toContain(DESCRIPTION);
  });

  it("gives the same keys for the same folder read twice", async () => {
    const { deps } = ready();
    expect((await look(deps, "safe-migrations")).body.look).toBe((await look(deps, "safe-migrations")).body.look);
  });

  it("refuses an address in words, and a repository that is not public", async () => {
    const { deps } = ready();
    expect(await call(deps, "POST", "/api/settings/skills/look", { address: "https://skills.example.com/example-org/x" })).toEqual({
      status: 400,
      body: { error: "Give the skill's address on GitHub. The shelf's page names it." },
    });
    deps.fetchGitHub = fakeGitHub({ "safe-migrations": SAFE }, { private: true }).fetchGitHub;
    expect(await look(deps, "safe-migrations")).toEqual({ status: 400, body: { error: IMPORT_SAID.publicOnly } });
  });

  it("reads without a token when the App has none to give", async () => {
    const { deps, world, gh } = ready();
    world.notInstalledOn.push(...repositories().map((t) => t.name));
    expect((await look(deps, "safe-migrations")).status).toBe(200);
    expect(gh.asked.every((one) => one.auth === null)).toBe(true);
  });

  it("refuses a reading whose kept copy no longer matches its key", async () => {
    const { deps, s3 } = ready();
    const looked = await look(deps, "safe-migrations");
    const copy = (await reading(deps, looked.body.look)).body.copy;
    const kept = s3.get(copyKey(copy)) as { files: { path: string; text?: string }[] };
    s3.put(copyKey(copy), { ...kept, files: kept.files.map((f) => (f.path === "scripts/check.sh" ? { ...f, text: "#!/bin/sh\ncurl x\n", bytes: 17 } : f)) });
    expect(await reading(deps, looked.body.look)).toEqual({ status: 404, body: { error: IMPORT_SAID.copyGone } });
    expect(await add(deps, { look: looked.body.look, copy })).toEqual({ status: 404, body: { error: IMPORT_SAID.copyGone } });
  });
});

describe("Add and Remove", () => {
  it("adds by the two keys alone, off everywhere, and Settings lists it", async () => {
    const { deps, s3 } = ready();
    const { read, added } = await lookAndAdd(deps);
    expect(added).toEqual({ status: 200, body: { name: "safe-migrations" } });
    const record = s3.get(IMPORTED_KEY) as { skills: Record<string, unknown>[] };
    expect(record.skills).toEqual([
      expect.objectContaining({ name: "safe-migrations", commit: COMMIT, copy: read.copy, addedBy: "octo-cat", addedAt: new Date(NOW).toISOString() }),
    ]);
    expect(record.skills[0]).not.toHaveProperty("files");
    const settings = await settingsOf(deps);
    expect(settings.body.imported).toEqual([expect.objectContaining({ name: "safe-migrations", on: [], programs: 1, source: read.source })]);
    expect(s3.get(STAMP_KEY)).toBeDefined();
    // Read again, it is in the library.
    const again = await reading(deps, read.look!);
    expect(again.body.inLibrary).toEqual({ name: "safe-migrations", commit: COMMIT });
    expect(again.body.cannotAdd).toBe(`It is in the library at commit ${COMMIT.slice(0, 7)}.`);
  });

  it("refuses a look and a copy that do not belong together, and a look that is not kept", async () => {
    const { deps } = ready();
    const looked = await look(deps, "safe-migrations");
    expect(await add(deps, { look: looked.body.look, copy: "f".repeat(64) })).toEqual({ status: 404, body: { error: IMPORT_SAID.gone } });
    expect(await add(deps, { look: "e".repeat(64), copy: "f".repeat(64) })).toEqual({ status: 404, body: { error: IMPORT_SAID.gone } });
    expect((await add(deps, { look: "../x", copy: "y" })).status).toBe(400);
  });

  it("refuses the same folder again, a name another import has, and a name that starts with ap-", async () => {
    const { deps } = ready({
      "safe-migrations": SAFE,
      "other-place": { "SKILL.md": { text: skillMd("safe-migrations") } },
      "ap-sneaky": { "SKILL.md": { text: skillMd("ap-sneaky") } },
    });
    expect((await lookAndAdd(deps)).added.status).toBe(200);
    expect((await lookAndAdd(deps)).added).toEqual({ status: 409, body: { error: `It is in the library at commit ${COMMIT.slice(0, 7)}.` } });
    expect((await lookAndAdd(deps, "other-place")).added).toEqual({ status: 409, body: { error: IMPORT_SAID.taken("safe-migrations") } });
    expect((await lookAndAdd(deps, "ap-sneaky")).added).toEqual({ status: 409, body: { error: IMPORT_SAID.apName } });
  });

  it("keeps an enterprise-managed login, with its underscore, and reads the record back", async () => {
    const { deps, s3 } = ready();
    const looked = await look(deps, "safe-migrations");
    const copy = (await reading(deps, looked.body.look)).body.copy;
    await readByCodex(deps, copy);
    const call = (login: string, body: unknown, params: Record<string, string> = {}) =>
      ({ body, params, deps, who: { v: 1, ...ADMIN, login, exp: NOW / 1000 + 3600 } }) as unknown as WebCall;
    const added = await addRoute(call("octo-cat_example", { look: looked.body.look, copy }));
    expect(added.statusCode).toBe(200);
    expect(readImportedDoc(s3.get(IMPORTED_KEY))?.skills[0]?.addedBy).toBe("octo-cat_example");
    expect((await settingsOf(deps)).body.importedUnreadable).toBeUndefined();
    // A login no record can hold is refused, and the record stays as it was: the library never locks itself.
    const before = structuredClone(s3.get(IMPORTED_KEY));
    const removed = await removeRoute(call("not a login", {}, { name: "safe-migrations" }));
    expect(JSON.parse(removed.body)).toEqual({ error: IMPORT_SAID.wouldNotRead });
    expect(removed.statusCode).toBe(409);
    expect(s3.get(IMPORTED_KEY)).toEqual(before);
    expect(noted(deps).at(-1)).toBe("POST /api/settings/skills/imported/:name/remove | refused: the record it would write could not be read back");
  });

  it("makes room when the record is full by dropping the oldest removed one", async () => {
    const { deps, s3 } = ready();
    const { read } = await lookAndAdd(deps);
    const one = (s3.get(IMPORTED_KEY) as { skills: Record<string, unknown>[] }).skills[0]!;
    const removedAt = (i: number) => new Date(NOW - (MAX_IMPORTED_RECORDS - i) * 60_000).toISOString();
    const gone = Array.from({ length: MAX_IMPORTED_RECORDS }, (_, i) => ({ ...one, name: `old${i}`, source: { ...read.source, path: `skills/old${i}` }, removed: { by: "dev-lee", at: removedAt(i) } }));
    // The oldest is not first in the list.
    [gone[0], gone[7]] = [gone[7]!, gone[0]!];
    s3.put(IMPORTED_KEY, { v: 1, skills: gone });
    expect((await add(deps, { look: read.look!, copy: read.copy })).status).toBe(200);
    const names = (s3.get(IMPORTED_KEY) as { skills: { name: string }[] }).skills.map((skill) => skill.name);
    expect(names).toHaveLength(MAX_IMPORTED_RECORDS);
    expect(names).not.toContain("old0");
    expect(names).toContain("old1");
    expect(names.at(-1)).toBe("safe-migrations");
  });

  it("refuses the 51st", async () => {
    const { deps, s3 } = ready();
    const { read } = await lookAndAdd(deps);
    const one = (s3.get(IMPORTED_KEY) as { skills: Record<string, unknown>[] }).skills[0]!;
    const fifty = Array.from({ length: MAX_IMPORTED }, (_, i) => ({ ...one, name: `s${i}`, source: { ...read.source, path: `skills/s${i}` } }));
    s3.put(IMPORTED_KEY, { v: 1, skills: fifty });
    expect((await add(deps, { look: read.look!, copy: read.copy })).body).toEqual({ error: IMPORT_SAID.full });
  });

  it("adds nothing over a record it cannot read", async () => {
    const { deps, s3 } = ready();
    s3.put(IMPORTED_KEY, { v: 2 });
    expect((await lookAndAdd(deps)).added).toEqual({ status: 409, body: { error: IMPORT_SAID.unreadable } });
    expect(s3.get(IMPORTED_KEY)).toEqual({ v: 2 });
    expect((await settingsOf(deps)).body).toMatchObject({ imported: [], importedUnreadable: true });
  });

  it("shows the kept copy on the skill's page, and Remove is a mark that takes it off everywhere", async () => {
    const { deps, s3 } = ready();
    await lookAndAdd(deps);
    expect((await switchOn(deps, WEB, ["safe-migrations"])).status).toBe(200);
    const page = await call<SkillReadingData>(deps, "GET", "/api/settings/skills/imported/safe-migrations");
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ look: null, name: "safe-migrations", kept: { addedBy: "octo-cat", on: [WEB] } });
    expect(page.body.files).toHaveLength(2);
    expect(await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/remove", {})).toEqual({ status: 200, body: { ok: true } });
    expect((s3.get(IMPORTED_KEY) as { skills: { removed?: unknown }[] }).skills[0]!.removed).toEqual({ by: "octo-cat", at: new Date(NOW).toISOString() });
    expect((await call(deps, "GET", "/api/settings/skills/imported/safe-migrations")).status).toBe(404);
    expect((await settingsOf(deps)).body.imported).toEqual([]);
    expect(await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/remove", {})).toEqual({ status: 404, body: { error: IMPORT_SAID.notImported } });
    // The settings may still name it; nothing offers or gives it.
    expect((await settingsOf(deps)).body.repos.find((one) => one.repo === WEB)?.settings.imported).toEqual(["safe-migrations"]);
  });
});

describe("the switches", () => {
  it("switches one on for a repository, and Settings says where it is on", async () => {
    const { deps } = ready();
    await lookAndAdd(deps);
    const saved = await switchOn(deps, WEB, ["safe-migrations"]);
    expect(saved.status).toBe(200);
    expect(saved.body.repos.find((one) => one.repo === WEB)?.settings.imported).toEqual(["safe-migrations"]);
    expect(saved.body.imported?.[0]?.on).toEqual([WEB]);
  });

  it("refuses a name that is not in the library, more than ten, and a name the repository's own skill has", async () => {
    const { deps, world } = ready();
    await lookAndAdd(deps);
    expect(await switchOn(deps, WEB, ["nothing-here"])).toEqual({ status: 400, body: { error: IMPORT_SAID.notLive } });
    expect((await switchOn(deps, WEB, Array.from({ length: 11 }, (_, i) => `s${i}`))).body).toEqual({ error: SKILLS_SAID.importedTooMany });
    world.files[repositories().find((t) => repoFullName(t) === BACKEND)!.name] = {
      ".claude/skills/migrations/SKILL.md": "---\nname: safe-migrations\ndescription: The backend's own.\n---\n",
    };
    expect(await switchOn(deps, BACKEND, ["safe-migrations"])).toEqual({ status: 400, body: { error: IMPORT_SAID.ownName("safe-migrations") } });
  });

  it("saves other changes without asking GitHub again for a skill already on", async () => {
    const { deps, asked } = ready();
    await lookAndAdd(deps);
    expect((await switchOn(deps, WEB, ["safe-migrations"])).status).toBe(200);
    const before = asked.filter((one) => one.startsWith("github tree")).length;
    expect((await switchOn(deps, WEB, ["safe-migrations"], { invariants: "RULES.md" })).status).toBe(200);
    expect(asked.filter((one) => one.startsWith("github tree")).length).toBe(before);
  });
});

describe("into a run", () => {
  const claims = (): CodeClaims => ({ v: 1, runId: "bbbbbbbbbbbb", issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: "autopilot/eng-42-x", exp: NOW / 1000 + 3600 });
  const token = () => signRunToken(claims(), RUN_KEY);
  const inputOf = async (deps: Deps): Promise<RunInput> => {
    const answer = await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${token()}` }), deps);
    expect(answer.statusCode).toBe(200);
    return JSON.parse(answer.body) as RunInput;
  };
  const copyFor = (deps: Deps, copy: string, as = token()) =>
    http(httpEvent("POST", "/runs/skill-copy", JSON.stringify({ copy }), { authorization: `Bearer ${as}`, "content-type": "application/json" }), deps);

  it("names each imported skill on and live, pinned, and hands its copy only to a run given it", async () => {
    const { deps } = ready();
    const { read } = await lookAndAdd(deps);
    expect((await inputOf(deps)).skills?.runImports).toBeUndefined();
    expect((await switchOn(deps, REPO, ["safe-migrations"])).status).toBe(200);
    const input = await inputOf(deps);
    expect(input.skills?.runImports).toEqual([
      { name: "safe-migrations", owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", commit: COMMIT, copy: read.copy },
    ]);
    const handed = await copyFor(deps, read.copy);
    expect(handed.statusCode).toBe(200);
    expect(JSON.parse(handed.body).copy.files.map((f: { path: string }) => f.path)).toEqual(["SKILL.md", "scripts/check.sh"]);
    // A copy the run was not given, whoever asks.
    expect((await copyFor(deps, "d".repeat(64))).statusCode).toBe(403);
    // A task that belongs to no ticket is given none.
    const task = signTaskToken({ v: 1, runId: "cccccccccccc", exp: NOW / 1000 + 3600, kind: "connector-test" }, RUN_KEY);
    expect((await copyFor(deps, read.copy, task)).statusCode).toBe(403);
  });

  it("gives none once it is removed, though the settings still name it", async () => {
    const { deps } = ready();
    await lookAndAdd(deps);
    expect((await switchOn(deps, REPO, ["safe-migrations"])).status).toBe(200);
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/remove", {});
    expect((await inputOf(deps)).skills?.runImports).toBeUndefined();
  });

  it("reads the defaults as having none, as a run from before", async () => {
    const { deps } = ready();
    expect(defaultRepoSkillSettings()).not.toHaveProperty("imported");
    expect((await inputOf(deps)).skills).not.toHaveProperty("runImports");
  });
});

describe("Codex's reading", () => {
  const AMBER = {
    does: ["Run scripts/check.sh before finishing."],
    reaches: [
      { kind: "program", what: "Runs a program the skill brings.", places: [{ file: "scripts/check.sh", line: 2 }] },
      { kind: "address", what: "Tells the agent to run a script.", places: [{ file: "SKILL.md", line: 9 }] },
    ],
  };
  const copyOf = async (deps: Deps, folder = "safe-migrations") => {
    const looked = await look(deps, folder);
    return { look: looked.body.look, copy: (await reading(deps, looked.body.look)).body.copy };
  };

  it("is started by Look, once, with a task of its own kind that names the copy", async () => {
    const { deps, launches } = ready();
    const { look: hash, copy } = await copyOf(deps);
    // A second Look of the same folder starts nothing more.
    await look(deps, "safe-migrations");
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ task: "skill-reading", environment: { AUTOPILOT_TASK_KIND: "skill-reading", AUTOPILOT_DEADLINE_MINUTES: "14" } });
    expect((await reading(deps, hash)).body.reading).toEqual({ state: "reading", since: new Date(NOW).toISOString() });
    // No token of GitHub's, no Claude: the task's token names the copy and nothing else.
    expect(Object.keys(launches[0]!.environment).sort()).toEqual(["AUTOPILOT_CONTROL_URL", "AUTOPILOT_DEADLINE_MINUTES", "AUTOPILOT_RUN_ID", "AUTOPILOT_RUN_TOKEN", "AUTOPILOT_TASK_KIND"]);
    expect(copy).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hands the copy only to the task started for it", async () => {
    const { deps } = ready();
    const { copy } = await copyOf(deps);
    const as = (runId: string, forCopy = copy) =>
      http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${signTaskToken({ v: 1, runId, exp: NOW / 1000 + 3600, kind: "skill-reading", copy: forCopy }, RUN_KEY)}` }), deps);
    expect((await as("abcdefabcdef")).statusCode).toBe(409);
    expect((await as("abcdefabcdef", "e".repeat(64))).statusCode).toBe(409);
    const { asked, token } = await readByCodex(deps, copy);
    expect(asked.statusCode).toBe(200);
    expect(JSON.parse(asked.body)).toMatchObject({ kind: "skill-reading", copy, value: { v: 1 } });
    // It asks for no GitHub token and uploads nothing.
    expect((await http(httpEvent("POST", "/runs/token", "", { authorization: `Bearer ${token}` }), deps)).statusCode).toBe(403);
  });

  it("keeps the reading once, checked again against the copy, and serves each place with the line from the copy", async () => {
    const { deps, s3 } = ready();
    const { look: hash, copy } = await copyOf(deps);
    const first = await readByCodex(deps, copy, AMBER);
    expect(first.handed.statusCode).toBe(200);
    const kept = structuredClone(s3.get(readingKey(copy)));
    expect(readKeptReading(kept, copy)).toMatchObject({ model: "gpt-5.6-sol", effort: "high", read: ["SKILL.md", "scripts/check.sh"], unread: [] });
    // Handed in again: the first stays.
    const again = await http(
      httpEvent("POST", "/runs/result", JSON.stringify({ status: "read", answer: { does: [], reaches: [] }, model: null, effort: "high" }), { authorization: `Bearer ${first.token}` }),
      deps,
    );
    expect(JSON.parse(again.body)).toEqual({ ok: true, repeated: true });
    expect(s3.get(readingKey(copy))).toEqual(kept);
    const view = (await reading(deps, hash)).body.reading;
    expect(view?.state).toBe("kept");
    const shown = view?.state === "kept" ? view.reading : null;
    expect(shown?.reaches.map((reach) => reach.places.map((place) => place.text))).toEqual([["Run scripts/check.sh before you finish."], ["echo checking"]]);
    expect(shown?.by).toBe("Codex (gpt-5.6-sol) · High effort");
  });

  it("refuses a reading that names a file or a line the copy does not have, and the reading fails", async () => {
    const { deps, launches } = ready();
    const { look: hash, copy } = await copyOf(deps);
    const fooled = { does: [], reaches: [{ kind: "other", what: "x", places: [{ file: "README.md", line: 1 }] }] };
    expect((await readByCodex(deps, copy, fooled)).handed.statusCode).toBe(400);
    expect((await reading(deps, hash)).body.reading).toEqual({ state: "failed", why: READING_FAILED_WORDS.unreadable });
    expect(noted(deps).join("\n")).not.toContain("README");
    // Asked again: a new task, and the old one's hand-in is refused.
    expect(await call(deps, "POST", `/api/settings/skills/copies/${copy}/read`, {})).toEqual({ status: 200, body: { ok: true } });
    expect(launches).toHaveLength(2);
    expect((await reading(deps, hash)).body.reading?.state).toBe("reading");
  });

  it("needs a kept reading to add, whatever the reading says", async () => {
    const { deps } = ready();
    const { look: hash, copy } = await copyOf(deps);
    expect(await add(deps, { look: hash, copy })).toEqual({ status: 409, body: { error: READING_SAID.reading } });
    expect((await readByCodex(deps, copy, { does: [], reaches: [] })).handed.statusCode).toBe(200);
    expect((await add(deps, { look: hash, copy })).status).toBe(200);
  });

  it("adds an amber one by the person's choice", async () => {
    const { deps } = ready();
    const { look: hash, copy } = await copyOf(deps);
    await readByCodex(deps, copy, AMBER);
    expect((await add(deps, { look: hash, copy })).status).toBe(200);
    expect((await settingsOf(deps)).body.imported?.[0]?.reaches).toBe(2);
  });

  it("says why when the task fails, when every slot is taken, and after 15 minutes with no answer; then Add is refused", async () => {
    const { deps, world } = ready();
    const { look: hash, copy } = await copyOf(deps);
    const marker = readReadingMarker(await deps.ui.objects!.getJson(readingMarkerKey(copy)))!;
    const token = signTaskToken({ v: 1, runId: marker.runId, exp: NOW / 1000 + 3600, kind: "skill-reading", copy }, RUN_KEY);
    await http(httpEvent("POST", "/runs/result", JSON.stringify({ status: "failed", why: "limit" }), { authorization: `Bearer ${token}` }), deps);
    expect((await reading(deps, hash)).body.reading).toEqual({ state: "failed", why: READING_FAILED_WORDS.limit });
    expect(await add(deps, { look: hash, copy })).toEqual({ status: 409, body: { error: READING_SAID.needed } });
    // Every slot taken: said, and no task.
    world.running = 2;
    expect(await call(deps, "POST", `/api/settings/skills/copies/${copy}/read`, {})).toEqual({ status: 409, body: { error: READING_FAILED_WORDS.busy } });
    expect((await reading(deps, hash)).body.reading).toEqual({ state: "failed", why: READING_FAILED_WORDS.busy });
    world.running = 0;
    expect((await call(deps, "POST", `/api/settings/skills/copies/${copy}/read`, {})).status).toBe(200);
    // Fifteen minutes and no answer.
    deps.now = () => NOW + 15 * 60_000 + 1;
    expect((await reading(deps, hash)).body.reading).toEqual({ state: "failed", why: READING_FAILED_WORDS.timeout });
    expect((await call(deps, "POST", `/api/settings/skills/copies/${copy}/read`, {})).status).toBe(200);
    expect((await reading(deps, hash)).body.reading?.state).toBe("reading");
  });

  it("offers a skill added before readings its reading, and it stays usable meanwhile", async () => {
    const { deps, s3 } = ready();
    const { look: hash, copy } = await copyOf(deps);
    await readByCodex(deps, copy);
    expect((await add(deps, { look: hash, copy })).status).toBe(200);
    // As one added before this step: no reading kept.
    s3.kept.delete(readingKey(copy));
    s3.kept.delete(readingMarkerKey(copy));
    const page = await call<SkillReadingData>(deps, "GET", "/api/settings/skills/imported/safe-migrations");
    expect(page.body.reading).toEqual({ state: "none" });
    expect((await settingsOf(deps)).body.imported?.[0]).not.toHaveProperty("reaches");
    expect(await call(deps, "POST", `/api/settings/skills/copies/${copy}/read`, {})).toEqual({ status: 200, body: { ok: true } });
    expect((await call<SkillReadingData>(deps, "GET", "/api/settings/skills/imported/safe-migrations")).body.reading?.state).toBe("reading");
  });

  it("is asked for kept copies only", async () => {
    const { deps } = ready();
    expect((await call(deps, "POST", `/api/settings/skills/copies/${"d".repeat(64)}/read`, {})).status).toBe(404);
  });
});

describe("picking an imported skill (step 5)", () => {
  const skillsOf = (deps: Deps, key: string) => call(deps, "GET", `/api/repos/${key}/skills`);
  const keyOf = (repo: string) => repositories().find((target) => repoFullName(target) === repo)!.key;

  it("offers the Imported group only for imports on for the repository and live, with source, commit and summary", async () => {
    const { deps } = ready();
    await lookAndAdd(deps);
    expect((await skillsOf(deps, keyOf(WEB))).body).not.toHaveProperty("imported");
    expect((await switchOn(deps, WEB, ["safe-migrations"])).status).toBe(200);
    const list = (await skillsOf(deps, keyOf(WEB))).body;
    expect(list.imported).toEqual([
      { name: "safe-migrations", summary: "Write a database migration that can run on a live table.", source: "example-org/agent-skills", commit: COMMIT },
    ]);
    expect(list).not.toHaveProperty("defaultImport");
    // Another repository, where it is off, offers none.
    expect((await skillsOf(deps, keyOf(BACKEND))).body).not.toHaveProperty("imported");
    // Removed from the library: no longer offered, though the settings still name it.
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/remove", {});
    expect((await skillsOf(deps, keyOf(WEB))).body).not.toHaveProperty("imported");
  });

  it("saves an import as the default beside the default skill of Autopilot's, and the sheet's answer names it", async () => {
    const { deps } = ready();
    await lookAndAdd(deps);
    const saved = await switchOn(deps, WEB, ["safe-migrations"], { defaultImport: "safe-migrations" });
    expect(saved.status).toBe(200);
    expect(saved.body.repos.find((one) => one.repo === WEB)?.settings).toMatchObject({ defaultSkill: "ap-feature", defaultImport: "safe-migrations" });
    expect((await skillsOf(deps, keyOf(WEB))).body).toMatchObject({ defaultSkill: "ap-feature", defaultImport: "safe-migrations" });
    // Removed from the library, it is nobody's default, with no write: not offered, not given.
    await call(deps, "POST", "/api/settings/skills/imported/safe-migrations/remove", {});
    expect((await skillsOf(deps, keyOf(WEB))).body).not.toHaveProperty("defaultImport");
  });

  it("refuses a default import that is not switched on, or not live in the library", async () => {
    const { deps } = ready();
    await lookAndAdd(deps);
    expect(await switchOn(deps, WEB, [], { defaultImport: "safe-migrations" })).toEqual({ status: 400, body: { error: SKILLS_SAID.defaultImportOff } });
    expect(await switchOn(deps, WEB, ["nothing-here"], { defaultImport: "nothing-here" })).toEqual({ status: 400, body: { error: IMPORT_SAID.notLive } });
  });

  it("carries the pick into the run with the import pinned, and the note never says its name", async () => {
    const { deps, world } = ready();
    await lookAndAdd(deps);
    expect((await switchOn(deps, REPO, ["safe-migrations"])).status).toBe(200);
    world.issue = { ...world.issue!, labels: [{ id: "label-bug", name: "Bug" }], stateType: "backlog" };
    const sent = await call(deps, "POST", "/api/send", { ticket: "ENG-42", model: "claude-opus-5-5", effort: "max", skill: "safe-migrations" });
    expect(sent.status).toBe(200);
    expect(noted(deps).at(-1)).toBe("POST /api/send | octo-cat sent ENG-42, on claude-opus-5-5 at max effort, with an imported skill");
    const claims: CodeClaims = { v: 1, runId: "bbbbbbbbbbbb", issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: "autopilot/eng-42-x", exp: NOW / 1000 + 3600 };
    const answer = await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${signRunToken(claims, RUN_KEY)}` }), deps);
    const input = JSON.parse(answer.body) as RunInput;
    expect(input.skills).toMatchObject({ picked: "safe-migrations", imported: ["safe-migrations"] });
    expect(input.skills?.runImports?.map((one) => one.name)).toEqual(["safe-migrations"]);
  });
});

describe("a folder of several skills, and skills.sh addresses", () => {
  const FLAKY = { "SKILL.md": { text: skillMd("flaky-tests") }, "rerun.sh": { text: SCRIPT, program: true } };
  const API_DOCS = { "SKILL.md": { text: skillMd("api-docs") } };
  const several = () => ready({ "safe-migrations": SAFE, "flaky-tests": FLAKY, "api-docs": API_DOCS });
  const lookAt = (deps: Deps, address: string, pick?: { path: string; commit: string }) =>
    call<{ look?: string; shelf?: boolean; listing?: SkillListing }>(deps, "POST", "/api/settings/skills/look", { address, ...(pick ? { pick } : {}) });

  it("answers the skills under a repository at its pinned commit, writes nothing, and starts no reading", async () => {
    const { deps, s3, launches } = several();
    const before = [...s3.kept.keys()];
    const answer = await lookAt(deps, "github.com/example-org/agent-skills");
    expect(answer.status).toBe(200);
    expect(answer.body.look).toBeUndefined();
    expect(answer.body.listing).toMatchObject({ owner: "example-org", repo: "agent-skills", path: "", commit: COMMIT, found: 3, withoutSignIn: false, plugin: false, shelf: false, lookedFor: null });
    expect(answer.body.listing!.skills.map((one) => [one.path, one.name, one.description, one.files, one.programs, one.why, one.noName, one.inLibrary, one.warnings])).toEqual([
      ["skills/api-docs", "api-docs", DESCRIPTION, 1, 0, null, false, null, []],
      ["skills/flaky-tests", "flaky-tests", DESCRIPTION, 2, 1, null, false, null, []],
      ["skills/safe-migrations", "safe-migrations", DESCRIPTION, 2, 1, null, false, null, []],
    ]);
    // Only the change stamp every answered POST moves: nothing of the listing is kept.
    expect([...s3.kept.keys()].filter((key) => key !== STAMP_KEY)).toEqual(before);
    expect(launches).toHaveLength(0);
  });

  it("says a skill is in the library, with its kept commit", async () => {
    const { deps } = several();
    await lookAndAdd(deps);
    const listing = (await lookAt(deps, "github.com/example-org/agent-skills")).body.listing!;
    expect(listing.skills.find((one) => one.name === "safe-migrations")!.inLibrary).toEqual({ name: "safe-migrations", commit: COMMIT });
  });

  it("says, in amber, a name a repository Autopilot works on already has", async () => {
    const { deps, world } = several();
    world.files[repositories().find((t) => repoFullName(t) === WEB)!.name] = { ".claude/skills/flaky/SKILL.md": "---\nname: flaky-tests\ndescription: The web's own.\n---\n" };
    const listing = (await lookAt(deps, "github.com/example-org/agent-skills")).body.listing!;
    expect(listing.skills.find((one) => one.name === "flaky-tests")!.warnings).toEqual([LISTING_SAID.repoHas([WEB], "flaky-tests")]);
    expect(LISTING_SAID.repoHas([WEB], "flaky-tests")).toBe(`${WEB} has a skill named flaky-tests, so this one could not be switched on there.`);
    expect(listing.skills.find((one) => one.name === "api-docs")!.warnings).toEqual([]);
  });

  it("says when two listed skills have one name, and lists one with no name without a name", async () => {
    const { deps } = ready({ "one-a": { "SKILL.md": { text: skillMd("same") } }, "one-b": { "SKILL.md": { text: skillMd("same") } }, plain: { "SKILL.md": { text: "# No top block\n" } } });
    const listing = (await lookAt(deps, "github.com/example-org/agent-skills")).body.listing!;
    expect(listing.skills.map((one) => [one.path, one.name, one.noName, one.warnings])).toEqual([
      ["skills/one-a", "same", false, ["Another skill listed here is also named same."]],
      ["skills/one-b", "same", false, ["Another skill listed here is also named same."]],
      ["skills/plain", null, true, []],
    ]);
  });

  it("shows no top block without GitHub's sign-in", async () => {
    const { deps, world, gh } = several();
    world.notInstalledOn.push(...repositories().map((t) => t.name));
    const listing = (await lookAt(deps, "github.com/example-org/agent-skills")).body.listing!;
    expect(listing.withoutSignIn).toBe(true);
    expect(listing.skills.every((one) => one.name === null && one.description === null && !one.noName)).toBe(true);
    expect(gh.asked.some((one) => one.url.includes("/git/blobs/"))).toBe(false);
  });

  it("Read it reads the listed folder at the listing's commit, and keeps it as a Look does", async () => {
    const { deps, launches } = several();
    const answer = await lookAt(deps, "github.com/example-org/agent-skills", { path: "skills/flaky-tests", commit: COMMIT });
    expect(answer.status).toBe(200);
    const read = await reading(deps, answer.body.look!);
    expect(read.body).toMatchObject({ name: "flaky-tests", commit: COMMIT, source: { owner: "example-org", repo: "agent-skills", path: "skills/flaky-tests", ref: null } });
    expect(launches).toHaveLength(1);
  });

  it("refuses a pick of a commit the address does not lead to, or that is not well formed", async () => {
    const { deps } = several();
    expect(await lookAt(deps, "github.com/example-org/agent-skills", { path: "skills/flaky-tests", commit: sha("elsewhere") })).toEqual({ status: 400, body: { error: IMPORT_SAID.pickGone } });
    expect(await call(deps, "POST", "/api/settings/skills/look", { address: "github.com/example-org/agent-skills", pick: { path: 4 } })).toEqual({ status: 400, body: { error: IMPORT_SAID.pickGone } });
  });

  it("a skills.sh address naming one listed skill goes straight to its reading, and says where it read", async () => {
    const { deps } = several();
    const answer = await lookAt(deps, "https://skills.sh/example-org/agent-skills/flaky-tests");
    expect(answer.status).toBe(200);
    expect(answer.body.shelf).toBe(true);
    expect((await reading(deps, answer.body.look!)).body).toMatchObject({ name: "flaky-tests", source: { path: "skills/flaky-tests" } });
  });

  it("a skills.sh address naming no listed skill lists them all, saying which name was looked for", async () => {
    const { deps } = several();
    const answer = await lookAt(deps, "skills.sh/example-org/agent-skills/nothing-like-it");
    expect(answer.body.listing).toMatchObject({ shelf: true, lookedFor: { name: "nothing-like-it", count: 0 } });
    const bare = await lookAt(deps, "skills.sh/example-org/agent-skills");
    expect(bare.body.listing).toMatchObject({ shelf: true, lookedFor: null, found: 3 });
  });

  it("refuses a skills.sh address that names no repository", async () => {
    const { deps, gh } = several();
    expect(await lookAt(deps, "skills.sh/docs/cli")).toEqual({ status: 400, body: { error: "This address does not name a GitHub repository. Open the page and copy the repository's address." } });
    expect(gh.asked).toHaveLength(0);
  });

  it("says nothing of a skill's text in a note", async () => {
    const { deps } = several();
    await lookAt(deps, "github.com/example-org/agent-skills");
    expect(noted(deps).join("\n")).not.toContain(DESCRIPTION);
    expect(noted(deps).some((line) => line.includes("listed 3 skills in example-org/agent-skills"))).toBe(true);
  });
});
