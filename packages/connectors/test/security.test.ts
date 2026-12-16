import { generateKeyPairSync } from "node:crypto";
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { GitHubInstallations, branchHead } from "../src/github-security";
import type { FetchLike } from "../src/http";
import { ObjectStore } from "../src/s3";

/**
 * What Security asks of GitHub and of the bucket. Nothing here reaches either: every answer is
 * made up, as GitHub and S3 document theirs.
 */

interface Call {
  url: string;
  method: string;
  authorization: string;
  body: unknown;
}

function fakeGitHub(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      authorization: headers.authorization ?? "",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return new Response(JSON.stringify(answer(call)), { status: 200 });
  };
  return { fetchImpl, calls };
}

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const app = (fetchImpl: FetchLike) => new GitHubInstallations("12345", PEM, fetchImpl, () => 1_800_000_000_000);

const repository = (id: number, fullName: string, over: Record<string, unknown> = {}) => ({
  id,
  name: fullName.split("/")[1],
  full_name: fullName,
  owner: { login: fullName.split("/")[0] },
  private: true,
  archived: false,
  disabled: false,
  default_branch: "main",
  language: "Go",
  pushed_at: "2026-03-01T10:00:00Z",
  ...over,
});

describe("the repositories the GitHub App can see", () => {
  it("lists every installation's repositories, by name, with a token that reads only their names", async () => {
    const { fetchImpl, calls } = fakeGitHub((call) => {
      if (call.url.includes("/app/installations?")) return [{ id: 7 }, { id: 8, suspended_at: "2026-01-01T00:00:00Z" }, { id: 9 }];
      if (call.url.endsWith("/access_tokens")) return { token: `listing-${call.url.split("/").at(-2)}` };
      if (call.authorization === "Bearer listing-7") {
        return { total_count: 2, repositories: [repository(2, "zeta/web"), repository(1, "Acme/api", { language: null, archived: true })] };
      }
      return { total_count: 3, repositories: [repository(3, "acme/empty", { default_branch: "" }), repository(4, "acme/off", { disabled: true }), repository(5, "acme/mobile")] };
    });
    const { repositories, more } = await app(fetchImpl).repositories();
    expect(more).toBe(false);
    expect(repositories.map((one) => [one.id, one.fullName, one.installationId])).toEqual([
      [1, "Acme/api", 7],
      [5, "acme/mobile", 9],
      [2, "zeta/web", 7],
    ]);
    expect(repositories[0]).toEqual({
      id: 1,
      owner: "Acme",
      name: "api",
      fullName: "Acme/api",
      defaultBranch: "main",
      private: true,
      archived: true,
      installationId: 7,
      language: null,
      pushedAt: "2026-03-01T10:00:00.000Z",
    });
    // The suspended installation is never asked for a token, and each token may read names alone.
    const tokens = calls.filter((call) => call.url.endsWith("/access_tokens"));
    expect(tokens.map((call) => call.url)).toEqual([
      "https://api.github.com/app/installations/7/access_tokens",
      "https://api.github.com/app/installations/9/access_tokens",
    ]);
    expect(tokens.every((call) => call.method === "POST")).toBe(true);
    expect(tokens.map((call) => call.body)).toEqual([{ permissions: { metadata: "read" } }, { permissions: { metadata: "read" } }]);
  });

  it("reads page after page, and says when the App sees more than it lists", async () => {
    const page = (from: number, count: number) => Array.from({ length: count }, (_, index) => repository(from + index, `acme/r${from + index}`));
    const { fetchImpl, calls } = fakeGitHub((call) => {
      if (call.url.includes("/app/installations?")) return [{ id: 7 }];
      if (call.url.endsWith("/access_tokens")) return { token: "listing" };
      const number = Number(new URL(call.url).searchParams.get("page"));
      return { repositories: number === 1 ? page(1, 100) : number === 2 ? page(101, 100) : page(201, 30) };
    });
    const all = await app(fetchImpl).repositories();
    expect(all.repositories).toHaveLength(230);
    expect(all.more).toBe(false);
    expect(calls.filter((call) => call.url.includes("/installation/repositories")).map((call) => call.url)).toEqual([
      "https://api.github.com/installation/repositories?per_page=100&page=1",
      "https://api.github.com/installation/repositories?per_page=100&page=2",
      "https://api.github.com/installation/repositories?per_page=100&page=3",
    ]);
    const some = await app(fetchImpl).repositories(150);
    expect(some.repositories).toHaveLength(150);
    expect(some.more).toBe(true);
  });

  it("leaves out an entry that is no repository", async () => {
    const { fetchImpl } = fakeGitHub((call) => {
      if (call.url.includes("/app/installations?")) return [{ id: 7 }, { id: "x" }];
      if (call.url.endsWith("/access_tokens")) return { token: "listing" };
      return { repositories: [repository(0, "acme/zero"), repository(6, "not a name"), {}, repository(7, "acme/ok")] };
    });
    expect((await app(fetchImpl).repositories()).repositories.map((one) => one.fullName)).toEqual(["acme/ok"]);
  });

  it("asks which commit a branch is at, and knows a branch that is not there", async () => {
    const sha = "c".repeat(40);
    const asked: { url: string; accept: string }[] = [];
    const answers = (status: number, text: string): FetchLike => async (url, init) => {
      asked.push({ url, accept: ((init?.headers ?? {}) as Record<string, string>).accept ?? "" });
      return new Response(text, { status });
    };
    const ask = (fetchImpl: FetchLike) => branchHead({ token: "t", owner: "acme", name: "api", branch: "release/2026 q1", fetchImpl });
    expect(await ask(answers(200, `${sha}\n`))).toBe(sha);
    expect(asked[0]).toEqual({
      url: "https://api.github.com/repos/acme/api/commits/heads/release/2026%20q1",
      accept: "application/vnd.github.sha",
    });
    expect(await ask(answers(404, '{"message":"Not Found"}'))).toBeNull();
    expect(await ask(answers(409, '{"message":"Git Repository is empty."}'))).toBeNull();
    expect(await ask(answers(200, "<html>"))).toBeNull();
    await expect(ask(answers(502, "Bad Gateway"))).rejects.toThrow("GitHub answered 502");
  });
});

describe("what Security reads from the bucket", () => {
  function bucket(objects: Record<string, string>) {
    const s3 = {
      send: async (command: unknown) => {
        if (command instanceof GetObjectCommand) {
          const key = command.input.Key ?? "";
          if (!(key in objects)) throw Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
          const text = objects[key]!;
          return {
            ContentLength: Buffer.byteLength(text),
            ETag: `"${text.length}"`,
            Body: { transformToString: async () => text, transformToByteArray: async () => new Uint8Array(Buffer.from(text)) },
          };
        }
        if (command instanceof ListObjectsV2Command) {
          const prefix = command.input.Prefix ?? "";
          const keys = Object.keys(objects).filter((key) => key.startsWith(prefix)).sort();
          return { Contents: keys.slice(0, command.input.MaxKeys ?? 1000).map((Key) => ({ Key, Size: Buffer.byteLength(objects[Key]!) })) };
        }
        throw new Error("not expected");
      },
    };
    return new ObjectStore("bucket", s3 as unknown as S3Client);
  }

  const large = JSON.stringify({ findings: "x".repeat(1_200_000) });

  it("reads a document larger than a setting only when told how much to take", async () => {
    const store = bucket({ "config/security/findings/1.json": large });
    await expect(store.getJsonTagged("config/security/findings/1.json")).rejects.toThrow("larger than Autopilot reads");
    const read = await store.getJsonTagged("config/security/findings/1.json", { maxBytes: 8_000_000 });
    expect((read?.value as { findings: string }).findings).toHaveLength(1_200_000);
    await expect(store.getJsonTagged("config/security/findings/1.json", { maxBytes: 100_000_000 })).rejects.toThrow("Not a size Autopilot reads");
    expect(await store.getJsonTagged("config/security/findings/2.json", { maxBytes: 8_000_000 })).toBeNull();
  });

  it("reads an upload as it is, whole or not at all", async () => {
    const store = bucket({ "transcripts/security/scans/0123456789ab/report.json": '{"v":1}' });
    const bytes = await store.getBytes("transcripts/security/scans/0123456789ab/report.json", 1_000);
    expect(Buffer.from(bytes!).toString("utf8")).toBe('{"v":1}');
    await expect(store.getBytes("transcripts/security/scans/0123456789ab/report.json", 3)).rejects.toThrow("larger than Autopilot reads");
    expect(await store.getBytes("transcripts/security/scans/0123456789ab/inventory.json", 1_000)).toBeNull();
    await expect(store.getBytes("secrets/x", 10)).rejects.toThrow("Not a key Autopilot uses");
  });

  it("says how large an object is without reading it", async () => {
    const store = bucket({ "config/security/data/osv/npm.zip": "x".repeat(4_096), "config/security/data/osv/npm.zip.part": "y" });
    expect(await store.sizeOf("config/security/data/osv/npm.zip")).toBe(4_096);
    expect(await store.sizeOf("config/security/data/osv/np")).toBeNull();
    expect(await store.sizeOf("config/security/data/osv/pypi.zip")).toBeNull();
  });
});
