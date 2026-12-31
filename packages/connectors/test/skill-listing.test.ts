import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IMPORT_SAID, LISTING_SAID, NO_SKILL_MD, TREE_SAID, parseSkillAddress, type SkillAddress } from "@autopilot/core/screens";
import { SkillReadRefused, SkillSourceReader, gitBlobId, type SkillPick } from "../src/skill-source";

/**
 * A folder of several skills, listed from GitHub (docs/skills-from-outside.md, step 3), against a
 * made-up GitHub in the shape api.github.com answers. The repository example-org/agent-skills
 * holds skills under skills/; its main branch may move on between the listing and Read it.
 */

const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
const OLD = sha("old commit");
const NEW = sha("new commit");
const ROOT = sha("root");
const STRANGER = sha("a fork's commit");
const base = "/repos/example-org/agent-skills";

const md = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n# ${name}\n`;
const fileOf = (text: string) => {
  const data = new TextEncoder().encode(text);
  return { text, sha: gitBlobId(data), size: data.length };
};

interface Options {
  names?: string[];
  head?: string;
  truncated?: boolean;
  /** Answers for a path before the made-up GitHub's own. */
  extra?: (url: URL, auth: string | null) => Response | undefined;
  /** The tree's own extra entries. */
  more?: unknown[];
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "x-ratelimit-remaining": "50" } });

function github(options: Options = {}) {
  const names = options.names ?? ["api-docs", "flaky-tests", "release-notes"];
  const head = options.head ?? OLD;
  const seen: { path: string; auth: string | null }[] = [];
  const blobs = new Map<string, string>();
  const entries: unknown[] = [{ path: "skills", mode: "040000", type: "tree", sha: sha("skills") }];
  for (const name of names) {
    const file = fileOf(md(name));
    blobs.set(file.sha, file.text);
    entries.push({ path: `skills/${name}`, mode: "040000", type: "tree", sha: sha(name) });
    entries.push({ path: `skills/${name}/SKILL.md`, mode: "100644", type: "blob", sha: file.sha, size: file.size });
  }
  entries.push(...(options.more ?? []));
  const fetchImpl = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const auth = new Headers(init?.headers).get("authorization");
    seen.push({ path: `${url.pathname}${url.search}`, auth });
    if (url.hostname !== "api.github.com") throw new Error("another host");
    const early = options.extra?.(url, auth);
    if (early) return early;
    const path = url.pathname;
    if (path === base) return ok({ name: "agent-skills", owner: { login: "example-org" }, private: false, visibility: "public", default_branch: "main" });
    if (path === `${base}/git/matching-refs/heads/main`) return ok([{ ref: "refs/heads/main", object: { sha: head, type: "commit" } }]);
    if (path.startsWith(`${base}/git/matching-refs/`)) return ok([]);
    // OLD is in NEW's history; a fork's commit is in neither.
    if (path === `${base}/compare/${OLD}...${NEW}`) return ok({ status: "ahead", ahead_by: 1, behind_by: 0 });
    if (path.startsWith(`${base}/compare/`)) return ok({ status: "diverged", ahead_by: 1, behind_by: 1 });
    for (const commit of [OLD, NEW, STRANGER]) {
      if (path === `${base}/git/commits/${commit}`) return ok({ sha: commit, committer: { date: "2026-12-10T09:00:00Z" }, tree: { sha: ROOT } });
    }
    if (path === `${base}/git/trees/${ROOT}` && url.searchParams.get("recursive") === "1") return ok({ sha: ROOT, tree: entries, truncated: options.truncated ?? false });
    if (path === `${base}/git/trees/${ROOT}`) return ok({ sha: ROOT, tree: [{ path: "skills", mode: "040000", type: "tree", sha: sha("skills") }] });
    if (path === `${base}/git/trees/${sha("skills")}`) return ok({ tree: names.map((name) => ({ path: name, mode: "040000", type: "tree", sha: sha(name) })) });
    for (const name of names) {
      const file = fileOf(md(name));
      if (path === `${base}/git/trees/${sha(name)}` && url.searchParams.get("recursive") === "1")
        return ok({ sha: sha(name), tree: [{ path: "SKILL.md", mode: "100644", type: "blob", sha: file.sha, size: file.size }], truncated: false });
    }
    const blob = /\/git\/blobs\/([0-9a-f]{40})$/.exec(path);
    if (blob && blobs.has(blob[1]!)) return ok({ encoding: "base64", content: Buffer.from(blobs.get(blob[1]!)!).toString("base64") });
    return new Response("{}", { status: 404 });
  };
  const blobsAsked = () => seen.filter((one) => one.path.includes("/git/blobs/")).length;
  const treesAsked = () => seen.filter((one) => one.path.includes("?recursive=1")).length;
  return { seen, fetchImpl, blobsAsked, treesAsked };
}

const at = (typed: string) => parseSkillAddress(typed) as SkillAddress;
const REPO = at("github.com/example-org/agent-skills");

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SkillReadRefused) return error.said;
    throw error;
  }
  throw new Error("it was not refused");
}

describe("listing a folder of several skills", () => {
  it("reads one recursive tree and one SKILL.md per skill listed, each checked against the tree", async () => {
    const gh = github();
    const found = await new SkillSourceReader("app-token", gh.fetchImpl).look(REPO);
    if (found.kind !== "listing") throw new Error("not a listing");
    expect(found).toMatchObject({ source: { owner: "example-org", repo: "agent-skills", path: "", ref: null }, commit: OLD, found: 3, withoutToken: false, plugin: false });
    expect(found.folders.map((folder) => [folder.path, folder.files, folder.why, new TextDecoder().decode(folder.top!)])).toEqual([
      ["skills/api-docs", 1, null, md("api-docs")],
      ["skills/flaky-tests", 1, null, md("flaky-tests")],
      ["skills/release-notes", 1, null, md("release-notes")],
    ]);
    expect(gh.treesAsked()).toBe(1);
    expect(gh.blobsAsked()).toBe(3);
    expect(gh.seen.every((one) => one.auth === "Bearer app-token")).toBe(true);
  });

  it("reads no top block at all without GitHub's sign-in", async () => {
    const gh = github();
    const found = await new SkillSourceReader(null, gh.fetchImpl).look(REPO);
    if (found.kind !== "listing") throw new Error("not a listing");
    expect(found.withoutToken).toBe(true);
    expect(found.folders.every((folder) => folder.top === null)).toBe(true);
    expect(gh.blobsAsked()).toBe(0);
  });

  it("reads no top block once GitHub refused the token and the rest goes without it", async () => {
    const gh = github({ extra: (url, auth) => (auth !== null && url.pathname === base ? new Response("{}", { status: 401 }) : undefined) });
    const found = await new SkillSourceReader("app-token", gh.fetchImpl).look(REPO);
    if (found.kind !== "listing") throw new Error("not a listing");
    expect(found.withoutToken).toBe(true);
    expect(gh.blobsAsked()).toBe(0);
  });

  it("reads no top block without the sign-in, and still lists, when GitHub refuses the sign-in in the middle of the six", async () => {
    // The sign-in stops working after the tree: every top block is refused with it, the first at
    // once and the rest a moment later, and each would be answered without it.
    const names = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"];
    const gh = github({ names, extra: (url, auth) => (auth !== null && url.pathname.includes("/git/blobs/") ? new Response("{}", { status: 401 }) : undefined) });
    let blobs = 0;
    const fetchImpl = async (input: string, init?: RequestInit) => {
      const signed = new Headers(init?.headers).get("authorization") !== null;
      if (signed && input.includes("/git/blobs/") && blobs++ > 0) await new Promise((done) => setTimeout(done, 20));
      return gh.fetchImpl(input, init);
    };
    const found = await new SkillSourceReader("app-token", fetchImpl).look(REPO);
    if (found.kind !== "listing") throw new Error("not a listing");
    expect(found.folders.map((folder) => folder.top)).toEqual(names.map(() => null));
    expect(found.withoutToken).toBe(true);
    expect(gh.seen.filter((one) => one.path.includes("/git/blobs/") && one.auth === null)).toEqual([]);
    // The first refusal stops the reading: the second six are not asked.
    expect(gh.blobsAsked()).toBe(6);
  });

  it("asks a read refused with the sign-in once without it, while another read at the same time dropped the sign-in", async () => {
    // Two branches' refs read at once, both refused with the sign-in: each is asked again without it.
    const gh = github({ extra: (url, auth) => (auth !== null && url.pathname.includes("/git/matching-refs/") ? new Response("{}", { status: 401 }) : undefined) });
    let refs = 0;
    const fetchImpl = async (input: string, init?: RequestInit) => {
      const signed = new Headers(init?.headers).get("authorization") !== null;
      if (signed && input.includes("/git/matching-refs/") && refs++ > 0) await new Promise((done) => setTimeout(done, 20));
      return gh.fetchImpl(input, init);
    };
    const reader = new SkillSourceReader("app-token", fetchImpl);
    const kinds = await Promise.all([reader.refKind({ owner: "example-org", repo: "agent-skills", path: "", ref: "main" }), reader.refKind({ owner: "example-org", repo: "agent-skills", path: "", ref: "main" })]);
    expect(kinds).toEqual(["branch", "branch"]);
  });

  it("reads at most sixty top blocks when more skills are found, six at a time", async () => {
    const names = Array.from({ length: 70 }, (_, i) => `skill-${String(i).padStart(2, "0")}`);
    const gh = github({ names });
    const found = await new SkillSourceReader("app-token", gh.fetchImpl).look(REPO);
    if (found.kind !== "listing") throw new Error("not a listing");
    expect(found.found).toBe(70);
    expect(found.folders).toHaveLength(60);
    expect(gh.blobsAsked()).toBe(60);
  });

  it("refuses a tree GitHub cut short", async () => {
    expect(await refusal(new SkillSourceReader("app-token", github({ truncated: true }).fetchImpl).look(REPO))).toBe(LISTING_SAID.truncated);
  });

  it("lists a folder that breaks a rule greyed, reads none of its files, and notices a plugin", async () => {
    const gh = github({
      names: ["api-docs"],
      more: [
        { path: "plugins/x/.claude-plugin", mode: "040000", type: "tree", sha: sha("p") },
        { path: "plugins/x/skills/linked/SKILL.md", mode: "100644", type: "blob", sha: sha("l"), size: 10 },
        { path: "plugins/x/skills/linked/tool", mode: "120000", type: "blob", sha: sha("t"), size: 4 },
      ],
    });
    const found = await new SkillSourceReader("app-token", gh.fetchImpl).look(REPO);
    if (found.kind !== "listing") throw new Error("not a listing");
    expect(found.plugin).toBe(true);
    expect(found.folders.find((folder) => folder.path === "plugins/x/skills/linked")).toEqual({
      path: "plugins/x/skills/linked",
      why: TREE_SAID.link("tool"),
      files: 0,
      programs: 0,
      top: null,
    });
    expect(gh.blobsAsked()).toBe(1);
  });

  it("refuses a top block that does not come back as the tree listed it", async () => {
    const gh = github({ extra: (url) => (url.pathname.includes("/git/blobs/") ? ok({ encoding: "base64", content: Buffer.from("other").toString("base64") }) : undefined) });
    expect(await refusal(new SkillSourceReader("app-token", gh.fetchImpl).look(REPO))).toMatch(/SKILL\.md did not come back as GitHub listed it/);
  });

  it("still refuses a listing where a single skill's folder is asked for", async () => {
    expect(await refusal(new SkillSourceReader(null, github().fetchImpl).read(REPO))).toBe(NO_SKILL_MD);
  });
});

describe("Read it from a listing", () => {
  const pick = (path: string, commit: string): SkillPick => ({ path, commit });

  it("reads the folder at the listing's commit, after the branch moved on", async () => {
    const gh = github({ head: NEW });
    const read = await new SkillSourceReader(null, gh.fetchImpl).read(REPO, pick("skills/flaky-tests", OLD));
    expect(read.commit).toBe(OLD);
    expect(read.source).toEqual({ owner: "example-org", repo: "agent-skills", path: "skills/flaky-tests", ref: null });
    expect(read.files.map((file) => file.path)).toEqual(["SKILL.md"]);
    expect(gh.seen.some((one) => one.path.startsWith(`${base}/compare/${OLD}...${NEW}`))).toBe(true);
  });

  it("asks no comparison when the branch has not moved", async () => {
    const gh = github();
    await new SkillSourceReader(null, gh.fetchImpl).read(REPO, pick("skills/api-docs", OLD));
    expect(gh.seen.some((one) => one.path.includes("/compare/"))).toBe(false);
  });

  it("refuses a commit that is not in the history of what the address names", async () => {
    expect(await refusal(new SkillSourceReader(null, github({ head: NEW }).fetchImpl).read(REPO, pick("skills/api-docs", STRANGER)))).toBe(IMPORT_SAID.pickGone);
  });

  it.each([
    ["a folder outside the address", "github.com/example-org/agent-skills/tree/main/skills/api-docs", "skills/flaky-tests"],
    ["the address's own folder", "github.com/example-org/agent-skills/tree/main/skills", "skills"],
    ["a part that is not plain", "github.com/example-org/agent-skills", "skills/../secrets"],
    ["an empty folder", "github.com/example-org/agent-skills", ""],
  ])("refuses %s", async (_what, typed, path) => {
    const gh = github();
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at(typed), pick(path, OLD)))).toBe(IMPORT_SAID.pickGone);
    expect(gh.seen.some((one) => one.path.includes("/git/trees/"))).toBe(false);
  });

  it("refuses a commit that is not forty hex digits", async () => {
    expect(await refusal(new SkillSourceReader(null, github().fetchImpl).read(REPO, pick("skills/api-docs", "main")))).toBe(IMPORT_SAID.pickGone);
  });
});
