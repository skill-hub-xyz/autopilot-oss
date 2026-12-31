import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IMPORT_SAID } from "@autopilot/core/screens";
import { SkillReadRefused, SkillSourceReader, gitBlobId, type SkillSourceRef } from "../src/skill-source";

/**
 * Looking for a newer version of a skill, against a made-up GitHub in the shape GitHub's
 * reference gives for "List commits" (GET /repos/{owner}/{repo}/commits, with sha, path and
 * per_page) and for conditional requests (an etag answered, If-None-Match sent, 304 when
 * nothing changed).
 */

const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
const OLD = sha("old");
const NEW = sha("new");
const ROOT = sha("root");
const SKILLS = sha("skills");
const FOLDER = sha("folder");
const MD = "---\nname: safe-migrations\ndescription: Write a migration.\n---\n";
const MD_ID = gitBlobId(new TextEncoder().encode(MD));
const base = "/repos/example-org/agent-skills";
const SOURCE: SkillSourceRef = { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" };

const ok = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "x-ratelimit-remaining": "50", ...headers } });
const status = (code: number, headers: Record<string, string> = {}) => new Response(JSON.stringify({ message: "x" }), { status: code, headers });

interface Seen {
  url: URL;
  auth: string | null;
  ifNoneMatch: string | null;
}

function github(options: { commits?: (url: URL, seen: Seen) => Response; repo?: Record<string, unknown>; head?: string; refs?: Record<string, unknown[]> } = {}) {
  const seen: Seen[] = [];
  const head = options.head ?? NEW;
  const fetchImpl = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const one = { url, auth: headers.get("authorization"), ifNoneMatch: headers.get("if-none-match") };
    seen.push(one);
    const path = url.pathname;
    if (path === `${base}/commits`) {
      if (options.commits) return options.commits(url, one);
      if (one.ifNoneMatch === '"e-new"') return new Response(null, { status: 304, headers: { etag: '"e-new"' } });
      return ok([{ sha: NEW, commit: { committer: { date: "2026-12-09T10:00:00Z" } } }], { etag: '"e-new"' });
    }
    if (path === base) return ok({ name: "agent-skills", owner: { login: "example-org" }, private: false, visibility: "public", default_branch: "main", ...options.repo });
    if (path.startsWith(`${base}/git/matching-refs/`)) {
      const key = path.slice(`${base}/git/matching-refs/`.length);
      if (options.refs?.[key]) return ok(options.refs[key]);
      if (key === "heads/main") return ok([{ ref: "refs/heads/main", object: { sha: head, type: "commit" } }]);
      return ok([]);
    }
    if (path === `${base}/compare/${OLD}...${NEW}`) return ok({ status: "ahead", behind_by: 0 });
    if (path.startsWith(`${base}/compare/`)) return ok({ status: "diverged", behind_by: 2 });
    if (path === `${base}/git/commits/${NEW}` || path === `${base}/git/commits/${OLD}`) return ok({ sha: path.split("/").pop(), committer: { date: "2026-12-09T10:00:00Z" }, tree: { sha: ROOT } });
    if (path === `${base}/git/trees/${ROOT}`) return ok({ tree: [{ path: "skills", type: "tree", mode: "040000", sha: SKILLS }] });
    if (path === `${base}/git/trees/${SKILLS}`) return ok({ tree: [{ path: "safe-migrations", type: "tree", mode: "040000", sha: FOLDER }] });
    if (path === `${base}/git/trees/${FOLDER}`) return ok({ tree: [{ path: "SKILL.md", type: "blob", mode: "100644", sha: MD_ID, size: MD.length }], truncated: false });
    if (path === `${base}/git/blobs/${MD_ID}`) return ok({ encoding: "base64", content: Buffer.from(MD).toString("base64") });
    return status(404);
  };
  return { seen, fetchImpl };
}

describe("the newest commit that touches a skill's folder", () => {
  it("asks GitHub's list of commits once, for the branch and the folder, one to a page, and keeps its ETag", async () => {
    const gh = github();
    const answer = await new SkillSourceReader("tok", gh.fetchImpl).newestCommit(SOURCE, null);
    expect(answer).toEqual({ kind: "commit", commit: NEW, at: "2026-12-09T10:00:00.000Z", etag: '"e-new"' });
    const asked = gh.seen[0]!;
    expect(asked.url.pathname).toBe(`${base}/commits`);
    expect([...asked.url.searchParams.entries()]).toEqual([
      ["sha", "main"],
      ["path", "skills/safe-migrations"],
      ["per_page", "1"],
    ]);
    expect(asked.auth).toBe("Bearer tok");
    expect(asked.ifNoneMatch).toBeNull();
    // A new commit is taken only while the branch is there, and the repository's record says it is still public.
    expect(gh.seen.map((one) => one.url.pathname)).toEqual([`${base}/commits`, `${base}/git/matching-refs/heads/main`, base]);
  });

  it("says a branch that a tag of its name took the place of is gone, and never reads the folder at the tag", async () => {
    // The branch was deleted and a tag named main made: GitHub's list of commits answers the tag's.
    const refs = { "heads/main": [], "tags/main": [{ ref: "refs/tags/main", object: { sha: NEW, type: "commit" } }] };
    const gh = github({ refs });
    expect(await new SkillSourceReader("tok", gh.fetchImpl).newestCommit(SOURCE, null)).toEqual({ kind: "gone" });
    // A branch whose name another branch only starts with is not it either.
    const longer = github({ refs: { "heads/main": [{ ref: "refs/heads/main-old", object: { sha: NEW, type: "commit" } }] } });
    expect(await new SkillSourceReader("tok", longer.fetchImpl).newestCommit(SOURCE, null)).toEqual({ kind: "gone" });
    // Reading the folder at the tag's commit is refused: the address no longer names the branch.
    await expect(new SkillSourceReader("tok", github({ refs }).fetchImpl).readAt(SOURCE, NEW)).rejects.toMatchObject({ said: IMPORT_SAID.pickGone });
  });

  it("sends the last ETag, and an unchanged answer is one 304 and nothing more", async () => {
    const gh = github();
    expect(await new SkillSourceReader("tok", gh.fetchImpl).newestCommit(SOURCE, '"e-new"')).toEqual({ kind: "same" });
    expect(gh.seen).toHaveLength(1);
    expect(gh.seen[0]!.ifNoneMatch).toBe('"e-new"');
  });

  it("asks the default branch with no sha, and the root with no path", async () => {
    const gh = github();
    await new SkillSourceReader(null, gh.fetchImpl).newestCommit({ ...SOURCE, ref: null, path: "" }, null);
    expect([...gh.seen[0]!.url.searchParams.keys()]).toEqual(["per_page"]);
    expect(gh.seen[0]!.auth).toBeNull();
  });

  it("says a source that is gone, private or empty is gone, never an error", async () => {
    for (const code of [404, 409, 451]) {
      const gh = github({ commits: () => status(code) });
      expect(await new SkillSourceReader(null, gh.fetchImpl).newestCommit(SOURCE, null)).toEqual({ kind: "gone" });
    }
    const went = github({ repo: { private: true, visibility: "private" } });
    expect(await new SkillSourceReader(null, went.fetchImpl).newestCommit(SOURCE, null)).toEqual({ kind: "gone" });
    const none = github({ commits: () => ok([], { etag: '"e0"' }) });
    expect(await new SkillSourceReader(null, none.fetchImpl).newestCommit(SOURCE, null)).toEqual({ kind: "none", etag: '"e0"' });
  });

  it("tries once without the token when it is refused, and sends no ETag then", async () => {
    const gh = github({ commits: (_url, one) => (one.auth ? status(401) : ok([{ sha: NEW, commit: { committer: { date: "2026-12-09T10:00:00Z" } } }], { etag: '"e2"' })) });
    const answer = await new SkillSourceReader("tok", gh.fetchImpl).newestCommit(SOURCE, '"e1"');
    expect(answer).toMatchObject({ kind: "commit", commit: NEW, etag: '"e2"' });
    expect(gh.seen[1]!.auth).toBeNull();
    expect(gh.seen[1]!.ifNoneMatch).toBeNull();
  });

  it("says GitHub's rate refusal with the minutes it names", async () => {
    const gh = github({ commits: () => status(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 25 * 60) }) });
    const answer = await new SkillSourceReader("tok", gh.fetchImpl).newestCommit(SOURCE, null);
    expect(answer.kind).toBe("rate");
    expect((answer as { minutes: number }).minutes).toBeGreaterThanOrEqual(24);
    const after = github({ commits: () => status(429, { "retry-after": "120" }) });
    expect(await new SkillSourceReader(null, after.fetchImpl).newestCommit(SOURCE, null)).toEqual({ kind: "rate", minutes: 2 });
  });

  it("sends no ETag that is not one", async () => {
    const gh = github();
    await new SkillSourceReader(null, gh.fetchImpl).newestCommit(SOURCE, 'abc\r\nx: y');
    expect(gh.seen[0]!.ifNoneMatch).toBeNull();
  });
});

describe("whether a ref is a branch", () => {
  it("learns a branch, a tag, a commit's id, and a ref the repository does not have", async () => {
    const tags = github({ refs: { "tags/v1": [{ ref: "refs/tags/v1", object: { sha: NEW, type: "commit" } }] } });
    expect(await new SkillSourceReader(null, github().fetchImpl).refKind(SOURCE)).toBe("branch");
    expect(await new SkillSourceReader(null, tags.fetchImpl).refKind({ ...SOURCE, ref: "v1" })).toBe("fixed");
    expect(await new SkillSourceReader(null, github().fetchImpl).refKind({ ...SOURCE, ref: NEW })).toBe("fixed");
    expect(await new SkillSourceReader(null, github().fetchImpl).refKind({ ...SOURCE, ref: "abc1234" })).toBe("fixed");
    expect(await new SkillSourceReader(null, github().fetchImpl).refKind({ ...SOURCE, ref: "gone-branch" })).toBe("gone");
    expect(await new SkillSourceReader(null, github().fetchImpl).refKind({ ...SOURCE, ref: null })).toBe("branch");
  });
});

describe("reading the newer version", () => {
  it("reads the folder at a commit in the branch's history, as Look reads one", async () => {
    const gh = github();
    const read = await new SkillSourceReader(null, gh.fetchImpl).readAt(SOURCE, NEW);
    expect(read.commit).toBe(NEW);
    expect(read.files.map((one) => one.path)).toEqual(["SKILL.md"]);
    expect(gh.seen[0]!.url.pathname).toBe(base);
  });

  it("takes an older commit only when the branch's history holds it, and refuses one it does not", async () => {
    expect((await new SkillSourceReader(null, github().fetchImpl).readAt(SOURCE, OLD)).commit).toBe(OLD);
    const elsewhere = sha("a fork's");
    await expect(new SkillSourceReader(null, github().fetchImpl).readAt(SOURCE, elsewhere)).rejects.toThrow(SkillReadRefused);
    await expect(new SkillSourceReader(null, github().fetchImpl).readAt(SOURCE, elsewhere)).rejects.toMatchObject({ said: IMPORT_SAID.pickGone });
  });

  it("refuses a repository that is no longer public before reading anything else", async () => {
    const gh = github({ repo: { private: true } });
    await expect(new SkillSourceReader(null, gh.fetchImpl).readAt(SOURCE, NEW)).rejects.toMatchObject({ said: IMPORT_SAID.publicOnly });
    expect(gh.seen).toHaveLength(1);
  });
});
