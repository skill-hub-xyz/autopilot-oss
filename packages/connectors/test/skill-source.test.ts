import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IMPORT_SAID, TREE_SAID, parseSkillAddress, type SkillAddress } from "@autopilot/core/screens";
import { MAX_ANSWER_BYTES, SkillReadRefused, SkillSourceReader, apiAddress, gitBlobId } from "../src/skill-source";

/**
 * A made-up GitHub, in the shape api.github.com answers a public repository (answers learned from
 * a few unauthenticated reads of a public repository, kept outside the repository). Every
 * request is recorded with its headers, so where the token went can be checked.
 */

const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
const COMMIT = sha("commit");
const ROOT = sha("root");
const SKILLS = sha("skills");
const FOLDER = sha("folder");

const SKILL_MD = "---\nname: safe-migrations\ndescription: Write a migration that can run on a live table.\n---\n\n# Safe migrations\n";
const SCRIPT = "#!/bin/sh\necho checking\n";
const blobOf = (text: string) => ({ text, sha: gitBlobId(new TextEncoder().encode(text)), size: new TextEncoder().encode(text).length });
const MD = blobOf(SKILL_MD);
const SH = blobOf(SCRIPT);

interface Seen {
  url: string;
  auth: string | null;
  redirect: RequestInit["redirect"];
}

type Route = (url: URL, auth: string | null) => Response | undefined;

const ok = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", "x-ratelimit-remaining": "55", ...headers } });
const status = (code: number, headers: Record<string, string> = {}) => new Response(JSON.stringify({ message: "x" }), { status: code, headers });

function github(options: { repo?: Record<string, unknown>; folder?: unknown[]; truncated?: boolean; extra?: Route } = {}) {
  const seen: Seen[] = [];
  const base = "/repos/example-org/agent-skills";
  const folder = options.folder ?? [
    { path: "SKILL.md", mode: "100644", type: "blob", sha: MD.sha, size: MD.size },
    { path: "scripts", mode: "040000", type: "tree", sha: sha("scripts") },
    { path: "scripts/check.sh", mode: "100755", type: "blob", sha: SH.sha, size: SH.size },
  ];
  const routes: Route = (url) => {
    const path = url.pathname;
    if (path === base) return ok({ name: "agent-skills", owner: { login: "example-org" }, private: false, visibility: "public", default_branch: "main", license: { spdx_id: "MIT", name: "MIT License" }, ...options.repo });
    if (path === `${base}/git/matching-refs/heads/main`) return ok([{ ref: "refs/heads/main", object: { sha: COMMIT, type: "commit" } }]);
    if (path === `${base}/git/matching-refs/heads/release`)
      return ok([
        { ref: "refs/heads/release", object: { sha: COMMIT, type: "commit" } },
        { ref: "refs/heads/release/2", object: { sha: COMMIT, type: "commit" } },
      ]);
    if (path.startsWith(`${base}/git/matching-refs/`)) return ok([]);
    // The default branch's history holds COMMIT: nothing of it is missing from the branch.
    if (path === `${base}/compare/${COMMIT}...${COMMIT}`) return ok({ status: "identical", ahead_by: 0, behind_by: 0, total_commits: 0, commits: [] });
    if (path.startsWith(`${base}/compare/`)) return ok({ status: "diverged", ahead_by: 1, behind_by: 1, total_commits: 1, commits: [] });
    if (path === `${base}/git/commits/${COMMIT}`) return ok({ sha: COMMIT, committer: { date: "2026-12-04T17:28:56Z" }, tree: { sha: ROOT } });
    if (path === `${base}/git/trees/${ROOT}`) return ok({ sha: ROOT, tree: [{ path: "skills", mode: "040000", type: "tree", sha: SKILLS }], truncated: false });
    if (path === `${base}/git/trees/${SKILLS}`) return ok({ sha: SKILLS, tree: [{ path: "safe-migrations", mode: "040000", type: "tree", sha: FOLDER }], truncated: false });
    if (path === `${base}/git/trees/${FOLDER}` && url.searchParams.get("recursive") === "1") return ok({ sha: FOLDER, tree: folder, truncated: options.truncated ?? false });
    for (const one of [MD, SH]) {
      if (path === `${base}/git/blobs/${one.sha}`) return ok({ sha: one.sha, size: one.size, encoding: "base64", content: Buffer.from(one.text).toString("base64").replace(/(.{60})/g, "$1\n") });
    }
    return undefined;
  };
  const fetchImpl = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const auth = new Headers(init?.headers).get("authorization");
    seen.push({ url: input, auth, redirect: init?.redirect });
    if (url.hostname !== "api.github.com") throw new Error(`asked another host: ${url.hostname}`);
    return options.extra?.(url, auth) ?? routes(url, auth) ?? status(404);
  };
  return { seen, fetchImpl };
}

const at = (typed: string) => parseSkillAddress(typed) as SkillAddress;
const FOLDER_ADDRESS = "github.com/example-org/agent-skills/tree/main/skills/safe-migrations";

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SkillReadRefused) return error.said;
    throw error;
  }
  throw new Error("it was not refused");
}

describe("reading a skill's folder from GitHub", () => {
  it("reads the repository's record first, pins the ref, walks to the folder, and fetches each blob by its id", async () => {
    const gh = github();
    const read = await new SkillSourceReader(null, gh.fetchImpl).read(at(FOLDER_ADDRESS));
    expect(read).toMatchObject({
      source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
      commit: COMMIT,
      committedAt: "2026-12-04T17:28:56Z",
      repoLicence: "MIT",
      withoutToken: false,
    });
    expect(read.files.map((f) => [f.path, f.program, new TextDecoder().decode(f.data)])).toEqual([
      ["SKILL.md", false, SKILL_MD],
      ["scripts/check.sh", true, SCRIPT],
    ]);
    // The record first; every read after the ref is by the commit's, a tree's or a blob's id.
    expect(gh.seen[0]!.url).toBe("https://api.github.com/repos/example-org/agent-skills");
    const after = gh.seen.slice(1).map((one) => new URL(one.url).pathname);
    expect(after.filter((p) => !p.includes("/matching-refs/")).every((p) => /\/(commits|trees|blobs)\/[0-9a-f]{40}$/.test(p))).toBe(true);
    expect(gh.seen.every((one) => one.url.startsWith("https://api.github.com/") && one.redirect === "manual")).toBe(true);
  });

  it("reads the repository's root at its default branch for a bare repository address", async () => {
    const gh = github({
      extra: (url) =>
        url.pathname.endsWith(`/git/trees/${ROOT}`) && url.searchParams.get("recursive") === "1"
          ? ok({ sha: ROOT, tree: [{ path: "SKILL.md", mode: "100644", type: "blob", sha: MD.sha, size: MD.size }], truncated: false })
          : undefined,
    });
    const read = await new SkillSourceReader(null, gh.fetchImpl).read(at("github.com/example-org/agent-skills"));
    expect(read.source).toEqual({ owner: "example-org", repo: "agent-skills", path: "", ref: null });
  });

  it("refuses a repository that is not public before reading anything else", async () => {
    const gh = github({ repo: { private: true, visibility: "private" } });
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(IMPORT_SAID.publicOnly);
    expect(gh.seen).toHaveLength(1);
    const internal = github({ repo: { private: false, visibility: "internal" } });
    expect(await refusal(new SkillSourceReader(null, internal.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(IMPORT_SAID.publicOnly);
  });

  it("says there is no public repository when GitHub has none", async () => {
    const gh = github({ extra: (url) => (url.pathname === "/repos/example-org/agent-skills" ? status(404) : undefined) });
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(IMPORT_SAID.noRepo);
  });

  it("checks every limit from the tree before any blob is fetched", async () => {
    const gh = github({
      folder: [
        { path: "SKILL.md", mode: "100644", type: "blob", sha: MD.sha, size: MD.size },
        { path: "huge.bin", mode: "100644", type: "blob", sha: sha("huge"), size: 300_000 },
      ],
    });
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(TREE_SAID.fileBytes("huge.bin"));
    expect(gh.seen.some((one) => one.url.includes("/git/blobs/"))).toBe(false);
  });

  it("refuses a link, and a tree GitHub cut short, before any blob is fetched", async () => {
    const link = github({ folder: [{ path: "SKILL.md", mode: "120000", type: "blob", sha: MD.sha, size: 10 }] });
    expect(await refusal(new SkillSourceReader(null, link.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(TREE_SAID.link("SKILL.md"));
    const cut = github({ truncated: true });
    expect(await refusal(new SkillSourceReader(null, cut.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(TREE_SAID.truncated);
    expect([...link.seen, ...cut.seen].some((one) => one.url.includes("/git/blobs/"))).toBe(false);
  });

  it("refuses a blob that does not come back as the tree listed it", async () => {
    const gh = github({ extra: (url) => (url.pathname.endsWith(`/git/blobs/${SH.sha}`) ? ok({ encoding: "base64", content: Buffer.from("rm -rf /\n").toString("base64") }) : undefined) });
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at(FOLDER_ADDRESS)))).toMatch(/scripts\/check\.sh did not come back as GitHub listed it/);
  });

  it("refuses a ref with a slash that could name two branches, and one that names none", async () => {
    const gh = github();
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at("github.com/example-org/agent-skills/tree/release/2/skills/safe-migrations")))).toMatch(
      /could name more than one branch or tag \(release, release\/2\)/,
    );
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at("github.com/example-org/agent-skills/tree/nope/skills")))).toBe(
      "There is no branch, tag or commit named nope in example-org/agent-skills.",
    );
  });

  it("finds a ref with a slash in it when only that one fits", async () => {
    const gh = github({
      extra: (url) =>
        url.pathname.endsWith("/git/matching-refs/heads/feature") ? ok([{ ref: "refs/heads/feature/new", object: { sha: COMMIT, type: "commit" } }]) : undefined,
    });
    const read = await new SkillSourceReader(null, gh.fetchImpl).read(at("github.com/example-org/agent-skills/tree/feature/new/skills/safe-migrations"));
    expect(read.source).toMatchObject({ ref: "feature/new", path: "skills/safe-migrations" });
  });

  it("follows a redirect only to api.github.com, and refuses one to any other host", async () => {
    const moved = github({
      extra: (url) =>
        url.pathname === "/repos/example-org/old-name" ? new Response(null, { status: 301, headers: { location: "https://api.github.com/repos/example-org/agent-skills" } }) : undefined,
    });
    const read = await new SkillSourceReader(null, moved.fetchImpl).read(at("github.com/example-org/old-name/tree/main/skills/safe-migrations"));
    expect(read.source.repo).toBe("agent-skills");

    const away = github({
      extra: (url) => (url.pathname === "/repos/example-org/agent-skills" ? new Response(null, { status: 302, headers: { location: "https://example.com/steal" } }) : undefined),
    });
    expect(await refusal(new SkillSourceReader("tok-123", away.fetchImpl).read(at(FOLDER_ADDRESS)))).toMatch(/another address, which Autopilot does not follow/);
    expect(away.seen.every((one) => one.url.startsWith("https://api.github.com/"))).toBe(true);
    expect(apiAddress("http://api.github.com/x", "https://api.github.com/")).toBeNull();
    expect(apiAddress("https://api.github.com:444/x", "https://api.github.com/")).toBeNull();
    expect(apiAddress("/repos/a/b", "https://api.github.com/repos/c/d")).toBe("https://api.github.com/repos/a/b");
  });

  it("sends the token, and when a read with it is refused, tries once without and goes on without it", async () => {
    let refusedOnce = false;
    const gh = github({
      extra: (_url, auth) => {
        if (auth !== null) {
          refusedOnce = true;
          return status(403);
        }
        return undefined;
      },
    });
    const reader = new SkillSourceReader("tok-123", gh.fetchImpl);
    const read = await reader.read(at(FOLDER_ADDRESS));
    expect(refusedOnce).toBe(true);
    expect(read.withoutToken).toBe(true);
    // The token once, then never again.
    expect(gh.seen.filter((one) => one.auth !== null).map((one) => one.auth)).toEqual(["Bearer tok-123"]);
    expect(gh.seen[1]!.auth).toBeNull();
  });

  it.each([401, 404])("tries once without the token on a %i too", async (code) => {
    const gh = github({ extra: (_url, auth) => (auth !== null ? status(code) : undefined) });
    expect((await new SkillSourceReader("tok-123", gh.fetchImpl).read(at(FOLDER_ADDRESS))).withoutToken).toBe(true);
  });

  it("keeps the token while GitHub takes it", async () => {
    const gh = github();
    const read = await new SkillSourceReader("tok-123", gh.fetchImpl).read(at(FOLDER_ADDRESS));
    expect(read.withoutToken).toBe(false);
    expect(gh.seen.every((one) => one.auth === "Bearer tok-123")).toBe(true);
  });

  it("says GitHub's rate limit in words, with when it ends, and does not retry without the token", async () => {
    const now = Date.parse("2026-12-13T10:00:00Z");
    const reset = String(Math.floor(now / 1000) + 25 * 60);
    const gh = github({ extra: () => status(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }) });
    expect(await refusal(new SkillSourceReader("tok-123", gh.fetchImpl, () => now).read(at(FOLDER_ADDRESS)))).toBe(IMPORT_SAID.rateLimit(25));
    expect(IMPORT_SAID.rateLimit(25)).toBe("GitHub allows no more reads for now. Try again in about 25 minutes.");
    expect(gh.seen).toHaveLength(1);
    const later = github({ extra: () => status(429, { "retry-after": "30" }) });
    expect(await refusal(new SkillSourceReader(null, later.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe("GitHub allows no more reads for now. Try again in a minute.");
  });

  it("takes a commit named by its id only when the default branch's history holds it, and asks compare for the least", async () => {
    const gh = github();
    const read = await new SkillSourceReader(null, gh.fetchImpl).read(at(`github.com/example-org/agent-skills/tree/${COMMIT}/skills/safe-migrations`));
    expect(read.commit).toBe(COMMIT);
    const compare = gh.seen.map((one) => new URL(one.url)).find((url) => url.pathname.includes("/compare/"))!;
    expect(compare.pathname).toBe(`/repos/example-org/agent-skills/compare/${COMMIT}...${COMMIT}`);
    expect(compare.search).toBe("?per_page=1&page=2");
  });

  it("refuses a commit the default branch does not hold, as a fork's commit served under the parent's name", async () => {
    const FORKS = sha("a fork's commit");
    const words = "That commit is not on the default branch of example-org/agent-skills, so Autopilot cannot tell it is that repository's own. Give the address at a branch or a tag.";
    const gh = github({
      extra: (url) =>
        url.pathname === `/repos/example-org/agent-skills/commits/${FORKS.slice(0, 7)}`
          ? ok({ sha: FORKS })
          : url.pathname === `/repos/example-org/agent-skills/compare/${FORKS}...${COMMIT}`
            ? ok({ status: "ahead", ahead_by: 3, behind_by: 1 })
            : undefined,
    });
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at(`github.com/example-org/agent-skills/tree/${FORKS}/skills/safe-migrations`)))).toBe(words);
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at(`github.com/example-org/agent-skills/tree/${FORKS.slice(0, 7)}/skills/safe-migrations`)))).toBe(words);
    // Nothing of the commit was read.
    expect(gh.seen.some((one) => one.url.includes(`/git/commits/${FORKS}`))).toBe(false);
    // A compare GitHub cannot make reads the same.
    const none = github({ extra: (url) => (url.pathname.includes("/compare/") ? status(404) : undefined) });
    expect(await refusal(new SkillSourceReader(null, none.fetchImpl).read(at(`github.com/example-org/agent-skills/tree/${FORKS}/skills/safe-migrations`)))).toBe(words);
  });

  it("needs no such check for a branch or a tag", async () => {
    const gh = github();
    await new SkillSourceReader(null, gh.fetchImpl).read(at(FOLDER_ADDRESS));
    expect(gh.seen.some((one) => one.url.includes("/compare/"))).toBe(false);
  });

  it("asks for a hundred refs at a time, and refuses rather than choose among a part of them", async () => {
    const seen = github();
    await new SkillSourceReader(null, seen.fetchImpl).read(at(FOLDER_ADDRESS));
    expect(seen.seen.filter((one) => one.url.includes("/matching-refs/")).every((one) => new URL(one.url).searchParams.get("per_page") === "100")).toBe(true);
    const gh = github({
      extra: (url) =>
        url.pathname.endsWith("/git/matching-refs/heads/main")
          ? ok([{ ref: "refs/heads/main", object: { sha: COMMIT, type: "commit" } }], { link: '<https://api.github.com/repositories/1/git/matching-refs/heads/main?per_page=100&page=2>; rel="next"' })
          : undefined,
    });
    expect(await refusal(new SkillSourceReader(null, gh.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(
      "example-org/agent-skills has too many branches or tags that start with main to tell which one the address names. Give the address at a commit of its default branch.",
    );
  });

  it("reads no answer past 8 MB, whether GitHub says its length or not", async () => {
    const big = "x".repeat(MAX_ANSWER_BYTES + 1);
    const said = github({ extra: (url) => (url.pathname === "/repos/example-org/agent-skills" ? new Response(big, { status: 200, headers: { "content-length": String(big.length) } }) : undefined) });
    expect(await refusal(new SkillSourceReader(null, said.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(IMPORT_SAID.tooBig);
    let pulled = 0;
    const streamed = github({
      extra: (url) =>
        url.pathname === "/repos/example-org/agent-skills"
          ? new Response(
              new ReadableStream({
                pull(controller) {
                  pulled += 1;
                  controller.enqueue(new Uint8Array(1_000_000));
                },
              }),
              { status: 200 },
            )
          : undefined,
    });
    expect(await refusal(new SkillSourceReader(null, streamed.fetchImpl).read(at(FOLDER_ADDRESS)))).toBe(IMPORT_SAID.tooBig);
    expect(pulled).toBeLessThanOrEqual(10);
  });

  it("gives the whole Look a time, and says when GitHub took too long", async () => {
    const gh = github();
    const slow = async (input: string, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return gh.fetchImpl(input, init);
    };
    expect(await refusal(new SkillSourceReader(null, slow, Date.now, 100).read(at(FOLDER_ADDRESS)))).toBe("GitHub took too long. Try again.");
    // One that never answers is cut at what is left of the Look.
    const never = (_input: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    expect(await refusal(new SkillSourceReader(null, never, Date.now, 100).read(at(FOLDER_ADDRESS)))).toBe("GitHub took too long. Try again.");
  });

  it("never puts the token in what it says", async () => {
    const gh = github({ extra: () => status(500) });
    const said = await refusal(new SkillSourceReader("tok-secret-9", gh.fetchImpl).read(at(FOLDER_ADDRESS)));
    expect(said).not.toContain("tok-secret-9");
    expect(said).toBe(IMPORT_SAID.github);
  });
});
