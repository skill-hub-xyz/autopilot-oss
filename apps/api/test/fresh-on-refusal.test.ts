import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubApp } from "@autopilot/connectors/github";
import { LinearClient } from "@autopilot/connectors/linear";
import { HttpError } from "@autopilot/connectors/http";
import type { ControlSecrets } from "../src/config";
import { freshOnRefusal } from "../src/fresh-on-refusal";

/** A credential changed in Settings: a copy that kept the old one reads the secret again once. */

const secretsWith = (key: string): ControlSecrets => ({
  linearWebhookSecret: "w".repeat(20),
  linearApiKey: key,
  githubAppId: "1",
  githubAppPrivateKey: "k",
  runTokenKey: "r".repeat(40),
});

class Client {
  constructor(readonly key: string) {}
  async viewer() {
    if (this.key !== "new") throw new HttpError("Linear", 401, "not authenticated");
    return { id: "v" };
  }
  async broken() {
    throw new HttpError("Linear", 500, "down");
  }
}

function world(current: string, kept: string) {
  const reads: boolean[] = [];
  const secrets = async (options?: { fresh?: boolean }) => {
    reads.push(options?.fresh === true);
    return secretsWith(options?.fresh ? current : kept);
  };
  return { reads, linear: freshOnRefusal(secrets, (s) => s.linearApiKey, (s) => new Client(s.linearApiKey)) };
}

describe("a call refused for its kept credential", () => {
  it("reads the secret afresh once and tries again with the new one", async () => {
    const { reads, linear } = world("new", "old");
    expect(await (await linear()).viewer()).toEqual({ id: "v" });
    expect(reads).toEqual([false, true]);
  });

  it("gives up when the credential has not changed", async () => {
    const { reads, linear } = world("old", "old");
    await expect((await linear()).viewer()).rejects.toThrow("401");
    expect(reads).toEqual([false, true]);
  });

  it("does not read again for any other failure", async () => {
    const { reads, linear } = world("new", "old");
    await expect((await linear()).broken()).rejects.toThrow("500");
    expect(reads).toEqual([false]);
  });
});

describe("with the real Linear and GitHub clients", () => {
  /** The prototype's methods, private helpers included: what a caller could reach through the wrapper. */
  const methodsOf = (proto: object) =>
    Object.getOwnPropertyNames(proto).filter((name) => name !== "constructor" && typeof (proto as Record<string, unknown>)[name] === "function");

  it("wraps no synchronous method: every public one is async, and a sync helper passes through as it is", async () => {
    const linear = freshOnRefusal(async () => secretsWith("old"), (s) => s.linearApiKey, (s) => new LinearClient(s.linearApiKey));
    const client = (await linear()) as unknown as Record<string, unknown>;
    const plain = new LinearClient("old") as unknown as Record<string, unknown>;
    for (const name of methodsOf(LinearClient.prototype)) {
      const method = (LinearClient.prototype as unknown as Record<string, { constructor: { name: string } }>)[name]!;
      if (method.constructor.name !== "AsyncFunction") expect(client[name]).toBe(plain[name]);
    }
    const sync = (proto: object, privates: string[]) =>
      methodsOf(proto).filter((name) => (proto as Record<string, { constructor: { name: string } }>)[name]!.constructor.name !== "AsyncFunction" && !privates.includes(name));
    // A sync method is only a private helper: callers reach none.
    expect(sync(LinearClient.prototype, [])).toEqual([]);
    expect(sync(GitHubApp.prototype, ["headers"])).toEqual([]);
  });

  const LINEAR_REFUSALS: [string, number, unknown][] = [
    ["400 with Linear's authentication error", 400, { errors: [{ message: "Authentication required, not authenticated", extensions: { code: "AUTHENTICATION_ERROR" } }] }],
    ["401", 401, { errors: [{ message: "Authentication required, not authenticated" }] }],
    ["200 with an authentication error", 200, { errors: [{ message: "Authentication required, not authenticated" }] }],
  ];

  it.each(LINEAR_REFUSALS)("re-reads once and retries when Linear refuses the kept key: %s", async (_, status, body) => {
    const seen: string[] = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      const key = (init?.headers as Record<string, string>).authorization!;
      seen.push(key);
      return key === "new"
        ? new Response(JSON.stringify({ data: { viewer: { id: "v", name: "Autopilot" } } }), { status: 200 })
        : new Response(JSON.stringify(body), { status });
    };
    const reads: boolean[] = [];
    const linear = freshOnRefusal(
      async (options?: { fresh?: boolean }) => (reads.push(options?.fresh === true), secretsWith(options?.fresh ? "new" : "old")),
      (s) => s.linearApiKey,
      (s) => new LinearClient(s.linearApiKey, fetchImpl),
    );
    await (await linear()).viewer();
    expect(reads).toEqual([false, true]);
    expect(seen).toEqual(["old", "new"]);
  });

  it.each([
    ["500", 500, { error: "down" }],
    ["404", 404, { error: "not found" }],
    ["a GraphQL error that is not about the key", 200, { errors: [{ message: "Entity not found: Issue" }] }],
  ] as [string, number, unknown][])("does not re-read for a plain failure from Linear: %s", async (_, status, body) => {
    const reads: boolean[] = [];
    const linear = freshOnRefusal(
      async (options?: { fresh?: boolean }) => (reads.push(options?.fresh === true), secretsWith(options?.fresh ? "new" : "old")),
      (s) => s.linearApiKey,
      (s) => new LinearClient(s.linearApiKey, async () => new Response(JSON.stringify(body), { status })),
    );
    await expect((await linear()).viewer()).rejects.toThrow();
    expect(reads).toEqual([false]);
  });

  it("re-reads once and retries when GitHub refuses the App's kept key (401, its real answer), not for a 500", async () => {
    const pair = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
    const oldKey = pair();
    const newKey = pair();
    const pem = (key: ReturnType<typeof pair>) => key.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    let down = false;
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      if (down) return new Response(JSON.stringify({ message: "Server Error" }), { status: 500 });
      const [header, payload, signature] = (init?.headers as Record<string, string>).authorization!.replace("Bearer ", "").split(".");
      const ok = createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(newKey.publicKey, Buffer.from(signature!, "base64url"));
      return ok
        ? new Response(JSON.stringify({ id: 1, slug: "autopilot", client_id: "Iv1" }), { status: 200 })
        : new Response(JSON.stringify({ message: "A JSON web token could not be decoded", documentation_url: "https://docs.github.com/rest" }), { status: 401 });
    };
    const reads: boolean[] = [];
    const secrets = async (options?: { fresh?: boolean }) => {
      reads.push(options?.fresh === true);
      return { ...secretsWith("k"), githubAppPrivateKey: pem(options?.fresh ? newKey : oldKey) };
    };
    const app = freshOnRefusal(secrets, (s) => s.githubAppPrivateKey, (s) => new GitHubApp("1", s.githubAppPrivateKey, fetchImpl));
    expect((await (await app()).describe()).slug).toBe("autopilot");
    expect(reads).toEqual([false, true]);
    down = true;
    reads.length = 0;
    await expect((await app()).describe()).rejects.toThrow("500");
    expect(reads).toEqual([false]);
  });
});
