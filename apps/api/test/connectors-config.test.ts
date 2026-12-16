import { createHmac, createPublicKey, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signRunToken, signSession, signTaskToken, type ConnectorsConfigData, type ConnectorField, type ConnectorFieldKey } from "@autopilot/core";
import { KeyedSecret } from "@autopilot/connectors/aws-sm";
import { parseSecrets, SECRET_KEYS } from "../src/config";
import type { ObjectStorePort } from "../src/ports";
import { configStore } from "../src/store";
import { credentialChecks } from "../src/web/settings/connector-checks";
import { CONNECTORS_KEY, TEST_LOST_MS, WEBHOOK_DAY_MS } from "../src/web/settings/connector-config";
import { MAX_PRIVATE_KEY } from "../src/web/settings/connector-fields";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { handle } from "../src/handler";
import { BRANCH, CLIENT_ID, ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, noted, setup, taggedObjects, type World } from "./world";
import { fakeOpenAI } from "./openai-fake";

/**
 * Settings, Connectors: credentials set and replaced in the web app, kept in Secrets Manager.
 * Secrets Manager, the bucket, Linear, GitHub and OpenAI are stand-ins; the checks are the real
 * ones, given a fetch of the test's own. No credential here is a literal: each is made at run
 * time, from parts, as this repository is scanned for secrets.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const HOUR = 60 * 60_000;

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const alnum = (length: number) => randomBytes(length).toString("base64").replace(/[^A-Za-z0-9]/g, "a").slice(0, length);
const made = {
  linearKey: () => ["lin", "api", alnum(40)].join("_"),
  webhookSecret: () => ["lin", "wh", alnum(32)].join("_"),
  clientSecret: () => hex(20),
  claudeToken: () => ["sk", "ant", "oat01", alnum(60)].join("-"),
  codexKey: () => ["sk", "proj", alnum(60)].join("-"),
  adminKey: () => ["sk", "admin", `test${alnum(40)}`].join("-"),
  runKey: () => RUN_KEY,
};

const rsa = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const APP_KEY = rsa();
const OTHER_KEY = rsa();
const APP_ID = "123456";

const sessionFor = (id = ADMIN.id) => signSession({ v: 1, ...ADMIN, id, exp: NOW / 1000 + 3 * 86_400 }, RUN_KEY);
const asApp = (method: string, path: string, body?: unknown, id?: number) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor(id)}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

/** A Secrets Manager secret with versions, as the SDK's client sends to it. */
function fakeSecret(start: Record<string, string> | string) {
  const versions: { id: string; text: string; created: Date }[] = [];
  let clock = NOW - HOUR;
  /** `lostAnswer`: AWS takes the next write, but its answer never comes back. */
  const state = { denyPut: false, denyGet: false, puts: 0, lostAnswer: false };
  const put = (text: string) => {
    clock += 1000;
    const id = `v-${versions.length + 1}-${hex(4)}`;
    versions.push({ id, text, created: new Date(clock) });
    return id;
  };
  put(typeof start === "string" ? start : JSON.stringify(start));
  const denied = () => Object.assign(new Error("User is not authorized to perform this action"), { name: "AccessDeniedException" });
  const client = {
    send: async (command: { constructor: { name: string }; input: { VersionId?: string; SecretString?: string } }) => {
      const name = command.constructor.name;
      if (name === "GetSecretValueCommand") {
        if (state.denyGet) throw denied();
        const version = command.input.VersionId ? versions.find((one) => one.id === command.input.VersionId) : versions.at(-1);
        if (!version) throw Object.assign(new Error("not found"), { name: "ResourceNotFoundException" });
        return { SecretString: version.text, VersionId: version.id, CreatedDate: version.created };
      }
      if (name === "PutSecretValueCommand") {
        if (state.denyPut) throw denied();
        state.puts++;
        const id = put(command.input.SecretString ?? "");
        if (state.lostAnswer) {
          state.lostAnswer = false;
          throw Object.assign(new Error("socket hang up"), { name: "TimeoutError" });
        }
        return { VersionId: id };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  const text = () => versions.at(-1)!.text;
  const value = () => JSON.parse(text()) as Record<string, string>;
  return { client: client as never, state, versions, text, value };
}

/** What the providers answer, and every request the checks sent them. */
function fakeProviders() {
  const state = {
    linear: "ok" as "ok" | "refused" | "down",
    teams: ["ENG", "PLAT"],
    installedEverywhere: true,
    exchange: "bad_verification_code",
    openai: 200,
    clientId: "Iv23liFakeClientId",
    /** GitHub takes the App's key APP_KEY, and this one too when it is set. */
    alsoTaken: null as string | null,
    /** OpenAI's administration endpoints take any made-up admin key while this is true. */
    openaiAdmin: true,
  };
  const admin = fakeOpenAI((key) => state.openaiAdmin && key.startsWith("sk-admin-test"));
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const signedByApp = (authorization: string) => {
    const [header, payload, signature] = authorization.replace(/^Bearer /, "").split(".");
    if (!header || !payload || !signature) return false;
    const by = (pem: string) => createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(createPublicKey(pem), Buffer.from(signature, "base64url"));
    return (by(APP_KEY) || (state.alsoTaken !== null && by(state.alsoTaken))) && JSON.parse(Buffer.from(payload, "base64url").toString()).iss === APP_ID;
  };
  const answer = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    requests.push({ url, init });
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (url === "https://api.linear.app/graphql") {
      if (state.linear === "down") throw new TypeError("fetch failed");
      if (state.linear === "refused") {
        return answer(400, { errors: [{ message: "Authentication required, not authenticated" }] });
      }
      const team = (JSON.parse(String(init?.body)) as { variables: { team: string } }).variables.team;
      return answer(200, { data: { viewer: { id: "viewer-1" }, teams: { nodes: state.teams.includes(team) ? [{ key: team }] : [] } } });
    }
    if (url.startsWith("https://api.github.com/")) {
      if (!signedByApp(headers.authorization ?? "")) return answer(401, { message: "A JSON web token could not be decoded" });
      if (url === "https://api.github.com/app") return answer(200, { id: Number(APP_ID), slug: "autopilot-test", client_id: state.clientId });
      if (url.endsWith("/installation")) {
        return state.installedEverywhere || !url.includes("site") ? answer(200, { id: 77 }) : answer(404, { message: "Not Found" });
      }
    }
    if (url === "https://github.com/login/oauth/access_token") return answer(200, { error: state.exchange });
    if (url === "https://api.openai.com/v1/models") return answer(state.openai, state.openai === 200 ? { data: [] } : { error: { message: "Incorrect API key" } });
    if (url.startsWith("https://api.openai.com/v1/organization/")) return admin.fetchImpl(url, init);
    throw new Error(`unexpected request to ${url}`);
  };
  return { state, requests, fetchImpl, admin };
}

/** The bucket: conditional writes, plain reads and writes, all in memory. */
function memoryBucket() {
  const tagged = taggedObjects();
  const objects: ObjectStorePort & ConditionalObjects = {
    getJsonTagged: tagged.getJsonTagged,
    putJsonIf: tagged.putJsonIf,
    getJson: async (key) => structuredClone(tagged.saved.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => void tagged.saved.set(checkedKey(key), structuredClone(value)),
    uploadUrl: async (key) => (checkedKey(key), "https://example.com/upload"),
    downloadUrl: async (key) => (checkedKey(key), "https://example.com/download"),
  };
  return { objects, saved: tagged.saved };
}

const ORIGINAL = () => ({
  LINEAR_WEBHOOK_SECRET: made.webhookSecret(),
  LINEAR_API_KEY: made.linearKey(),
  GITHUB_APP_ID: APP_ID,
  GITHUB_APP_PRIVATE_KEY: APP_KEY,
  RUN_TOKEN_KEY: RUN_KEY,
  GITHUB_APP_CLIENT_SECRET: made.clientSecret(),
  SOMETHING_BY_HAND: "kept as it is: é \"quoted\" \\ slash",
});

function ready(options: { bucket?: boolean; worker?: boolean; control?: string } = {}) {
  const world = setup({ web: WEB_ON });
  const bucket = memoryBucket();
  const original = ORIGINAL();
  const control = fakeSecret(options.control ?? original);
  const worker = fakeSecret({ CLAUDE_CODE_OAUTH_TOKEN: made.claudeToken(), CODEX_API_KEY: made.codexKey() });
  const providers = fakeProviders();
  let clock = NOW;
  const { deps } = world;
  deps.now = () => clock;
  deps.secrets = async () => parseSecrets(control.value());
  deps.fetchOpenAI = providers.fetchImpl;
  const withBucket = options.bucket !== false;
  deps.ui = {
    ...deps.ui,
    objects: withBucket ? bucket.objects : null,
    store: withBucket ? configStore(bucket.objects) : null,
    connectors: {
      control: new KeyedSecret("control", control.client),
      worker: options.worker === false ? null : new KeyedSecret("worker", worker.client),
      writes: withBucket ? bucket.objects : null,
      checks: credentialChecks(providers.fetchImpl),
    },
  };
  /** Every answer the function gave in this test, whole. */
  const answers: string[] = [];
  const call = async (method: string, path: string, body?: unknown, id?: number) => {
    const response = await http(asApp(method, path, body, id), deps);
    answers.push(JSON.stringify(response));
    return { status: response.statusCode, body: JSON.parse(response.body || "null") as Record<string, unknown> };
  };
  const save = (field: ConnectorFieldKey, body: unknown, id?: number) => call("POST", `/api/settings/connectors/${field}/save`, body, id);
  const putBack = (field: ConnectorFieldKey) => call("POST", `/api/settings/connectors/${field}/put-back`, {});
  const config = async () => {
    const got = await call("GET", "/api/settings/connectors/config");
    expect(got.status).toBe(200);
    return got.body as unknown as ConnectorsConfigData;
  };
  const field = async (key: ConnectorFieldKey) => (await config()).fields.find((one) => one.key === key) as ConnectorField;
  /** Asserts that no value appears anywhere the function wrote, said or sent besides its own provider. */
  const neverShown = (values: readonly string[]) => {
    const everywhere = [
      ...answers,
      noted(deps).join("\n"),
      JSON.stringify([...bucket.saved.entries()]),
      ...providers.requests.map((one) => one.url),
      ...world.launches.map((one) => JSON.stringify(one)),
    ].join("\n");
    for (const value of values) {
      expect(everywhere).not.toContain(value);
      expect(everywhere).not.toContain(value.slice(0, 12));
    }
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  return { ...world, bucket, control, worker, providers, original, call, save, putBack, config, field, neverShown, advance, answers };
}

const sign = (body: string, secret: string) => createHmac("sha256", secret).update(body).digest("hex");
const webhook = (secret: string, at: number) => {
  const body = JSON.stringify({ webhookTimestamp: at - 1_000, type: "Comment", action: "create", data: { id: "c1" } });
  return httpEvent("POST", "/webhooks/linear", body, { "Linear-Signature": sign(body, secret) });
};

describe("who may see and change connectors", () => {
  it("answers only a signed-in admin, and writes nothing for anyone else", async () => {
    const world = ready();
    const value = made.linearKey();
    expect((await world.call("GET", "/api/settings/connectors/config", undefined, 999)).status).toBe(403);
    expect((await world.save("linear-api-key", { value }, 999)).status).toBe(403);
    expect((await world.putBack("linear-api-key")).status).toBe(409);
    expect(world.control.versions).toHaveLength(1);
    expect(world.providers.requests).toHaveLength(0);
    const signedOut = await http(httpEvent("POST", "/api/settings/connectors/linear-api-key/save", JSON.stringify({ value }), { origin: ORIGIN }), world.deps);
    expect(signedOut.statusCode).toBe(401);
    world.neverShown([value]);
  });

  it("shows each field without its value, and what Autopilot runs on in AWS", async () => {
    const world = ready();
    const data = await world.config();
    expect(data.fields.map((one) => [one.key, one.state, one.value])).toEqual([
      ["linear-api-key", "set", null],
      ["linear-webhook-secret", "set", null],
      ["linear-team", "set", "ENG"],
      ["github-app", "set", null],
      ["github-client-secret", "set", null],
      ["claude-token", "unknown", null],
      ["codex-key", "unknown", null],
      ["openai-admin-key", "not-set", null],
    ]);
    expect(data.aws).toEqual({
      region: "us-east-1",
      cluster: "acme-production",
      taskDefinition: "autopilot-worker",
      readonlyRole: null,
      bucket: null,
    });
    world.neverShown(Object.values(world.original).filter((one) => one !== APP_ID && !one.startsWith("kept")));
  });
});

describe("the Linear API key", () => {
  it("is saved once Linear says whose it is and that the team is there, keeping every other key as it was", async () => {
    const world = ready();
    const before = world.control.value();
    const value = made.linearKey();
    const saved = await world.save("linear-api-key", { value: `  ${value}\n` });
    expect(saved).toEqual({ status: 200, body: { field: "linear-api-key", said: "Saved. Autopilot uses it from now on." } });
    const after = world.control.value();
    expect(after.LINEAR_API_KEY).toBe(value);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    for (const key of Object.keys(before).filter((one) => one !== "LINEAR_API_KEY")) expect(after[key]).toBe(before[key]);
    // The check went to Linear's own address, with the key in a header and nowhere else.
    expect(world.providers.requests.map((one) => one.url)).toEqual(["https://api.linear.app/graphql"]);
    const field = await world.field("linear-api-key");
    expect(field).toMatchObject({ state: "set", last4: value.slice(-4), changedBy: "octo-cat", checked: true, canPutBack: true });
    const history = (await world.config()).history;
    expect(history[0]).toMatchObject({ by: "octo-cat", field: "linear-api-key", action: "saved", checked: true });
    world.neverShown([value, before.LINEAR_API_KEY!]);
  });

  it.each([
    ["refused", "linear refused the key"],
    ["down", "linear could not be reached"],
  ] as const)("is not saved when Linear %s", async (linear, error) => {
    const world = ready();
    world.providers.state.linear = linear;
    const value = made.linearKey();
    expect(await world.save("linear-api-key", { value })).toEqual({ status: 409, body: { error } });
    expect(world.control.versions).toHaveLength(1);
    expect(world.bucket.saved.has(CONNECTORS_KEY)).toBe(false);
    world.neverShown([value]);
  });

  it("is not saved when its workspace has no such team", async () => {
    const world = ready();
    world.providers.state.teams = ["PLAT"];
    expect(await world.save("linear-api-key", { value: made.linearKey() })).toEqual({ status: 409, body: { error: "linear has no such team" } });
    expect(world.control.versions).toHaveLength(1);
  });
});

describe("what a save refuses before it asks anyone", () => {
  const long = () => made.linearKey() + "a".repeat(500);
  it.each([
    ["linear-api-key", { value: "" }],
    ["linear-api-key", { value: 42 }],
    ["linear-api-key", { value: long() }],
    ["linear-api-key", { value: `${made.linearKey()}\n${made.linearKey()}` }],
    ["linear-api-key", { value: `lin_oops ${alnum(30)}` }],
    ["linear-api-key", { value: made.linearKey(), extra: "x" }],
    ["linear-webhook-secret", { value: "short" }],
    ["linear-team", { value: "not a team" }],
    ["github-client-secret", { value: "has spaces in it, twenty characters" }],
    ["claude-token", { value: made.codexKey() }],
    ["codex-key", { value: `pk-${alnum(40)}` }],
    ["github-app", { appId: "12a", privateKey: APP_KEY }],
    ["github-app", { appId: APP_ID, privateKey: "-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----" }],
    ["github-app", { appId: APP_ID }],
  ] as const)("%s, case %#", async (field, body) => {
    const world = ready();
    expect(await world.save(field, body)).toEqual({ status: 400, body: { error: "not the right shape" } });
    expect(world.providers.requests).toHaveLength(0);
    expect(world.control.versions).toHaveLength(1);
    expect(world.worker.versions).toHaveLength(1);
  });

  it("refuses a body too large for the route, and a field there is none of", async () => {
    const world = ready();
    expect((await world.save("linear-api-key", { value: "x".repeat(9_000) })).status).toBe(413);
    expect((await world.save("github-app", { appId: APP_ID, privateKey: APP_KEY + "x".repeat(MAX_PRIVATE_KEY) })).status).toBe(413);
    expect((await world.call("POST", "/api/settings/connectors/run-token-key/save", { value: hex(20) })).status).toBe(404);
  });
});

describe("Secrets Manager", () => {
  it("never writes over a secret whose JSON cannot be read", async () => {
    const world = ready({ control: "not json at all" });
    world.deps.secrets = async () => parseSecrets(ORIGINAL());
    expect(await world.save("linear-api-key", { value: made.linearKey() })).toEqual({ status: 409, body: { error: "the secret cannot be read" } });
    expect(world.control.versions).toHaveLength(1);
    expect(world.control.text()).toBe("not json at all");
  });

  it("says Autopilot is not yet allowed when AWS refuses the write, and changes nothing", async () => {
    const world = ready();
    world.control.state.denyPut = true;
    world.worker.state.denyGet = true;
    expect(await world.save("linear-api-key", { value: made.linearKey() })).toEqual({ status: 409, body: { error: "not allowed yet" } });
    expect(await world.save("claude-token", { value: made.claudeToken() })).toEqual({ status: 409, body: { error: "not allowed yet" } });
    expect(world.control.versions).toHaveLength(1);
    expect(world.worker.versions).toHaveLength(1);
    expect(world.bucket.saved.has(CONNECTORS_KEY)).toBe(false);
    expect(noted(world.deps).join("\n")).toContain("AWS did not allow the change");
  });

  it("does not write a secret that would lack a key it must have", async () => {
    const original = ORIGINAL();
    const { RUN_TOKEN_KEY: _gone, ...lacking } = original;
    const world = ready({ control: JSON.stringify(lacking) });
    world.deps.secrets = async () => parseSecrets(original);
    expect(await world.save("linear-api-key", { value: made.linearKey() })).toEqual({ status: 409, body: { error: "the secret would be incomplete" } });
    expect(world.control.versions).toHaveLength(1);
    expect(noted(world.deps).join("\n")).toContain("lack RUN_TOKEN_KEY");
  });

  it("makes two saves at once one after the other, losing neither", async () => {
    const world = ready();
    const key = made.linearKey();
    const hook = made.webhookSecret();
    const [one, two] = await Promise.all([
      world.save("linear-api-key", { value: key }),
      world.save("linear-webhook-secret", { value: hook }),
    ]);
    const answered = [one, two].map((answer) => answer.status);
    expect(answered.every((status) => status === 200 || status === 409)).toBe(true);
    const value = world.control.value();
    if (one.status === 200) expect(value.LINEAR_API_KEY).toBe(key);
    else expect(one.body).toEqual({ error: "another change is being saved" });
    if (two.status === 200) expect(value.LINEAR_WEBHOOK_SECRET).toBe(hook);
    else expect(two.body).toEqual({ error: "another change is being saved" });
    for (const name of SECRET_KEYS) expect(value[name]).toBeTruthy();
  });

  it("reads the secret from the version the last save wrote", async () => {
    const world = ready();
    await world.save("linear-api-key", { value: made.linearKey() });
    const written = world.control.versions.at(-1)!.id;
    const record = world.bucket.saved.get(CONNECTORS_KEY) as { versions: { control: { id: string } } };
    expect(record.versions.control.id).toBe(written);
  });
});

describe("putting the previous one back", () => {
  it("restores only that key, and leaves one that changed since", async () => {
    const world = ready();
    const first = world.original.LINEAR_API_KEY;
    const key = made.linearKey();
    const hook = made.webhookSecret();
    expect((await world.save("linear-api-key", { value: key })).status).toBe(200);
    expect((await world.save("linear-webhook-secret", { value: hook })).status).toBe(200);
    expect(await world.putBack("linear-api-key")).toEqual({
      status: 200,
      body: { field: "linear-api-key", said: "The previous one is back. Autopilot uses it from now on." },
    });
    expect(world.control.value().LINEAR_API_KEY).toBe(first);
    expect(world.control.value().LINEAR_WEBHOOK_SECRET).toBe(hook);
    // Put back as a save is: Linear is asked about it first.
    expect(await world.field("linear-api-key")).toMatchObject({ last4: first.slice(-4), checked: true, canPutBack: true });
    expect(world.providers.requests.at(-1)?.url).toBe("https://api.linear.app/graphql");
    expect((await world.config()).history[0]).toMatchObject({ field: "linear-api-key", action: "put back" });
    world.neverShown([first, key, hook]);
  });

  it("has nothing to put back before a change here", async () => {
    const world = ready();
    expect(await world.putBack("claude-token")).toEqual({ status: 409, body: { error: "nothing to put back" } });
  });
});

describe("the GitHub App's id and key", () => {
  it("are saved together once GitHub takes the key and the App is installed everywhere", async () => {
    const world = ready();
    // As a file read in the browser, with Windows line ends.
    const pasted = APP_KEY.replace(/\n/g, "\r\n");
    world.control.versions[0]!.text = JSON.stringify({ ...world.original, GITHUB_APP_PRIVATE_KEY: OTHER_KEY });
    world.deps.secrets = async () => parseSecrets(world.control.value());
    expect((await world.save("github-app", { appId: APP_ID, privateKey: pasted })).status).toBe(200);
    expect(world.control.value().GITHUB_APP_PRIVATE_KEY).toBe(APP_KEY.trim());
    expect(await world.field("github-app")).toMatchObject({ state: "set", value: APP_ID, checked: true });
    world.neverShown([APP_KEY.split("\n")[5]!, OTHER_KEY.split("\n")[5]!]);
  });

  it("are not saved when GitHub refuses the key", async () => {
    const world = ready();
    expect(await world.save("github-app", { appId: APP_ID, privateKey: OTHER_KEY })).toEqual({ status: 409, body: { error: "github refused the key" } });
    expect(world.control.versions).toHaveLength(1);
  });

  it("are not saved when the App is not installed where Autopilot works", async () => {
    const world = ready();
    world.providers.state.installedEverywhere = false;
    expect(await world.save("github-app", { appId: APP_ID, privateKey: APP_KEY })).toEqual({
      status: 409,
      body: { error: "the app is not installed everywhere" },
    });
    expect(world.control.versions).toHaveLength(1);
  });
});

describe("the GitHub App's client secret", () => {
  it("is saved when GitHub's token exchange takes the client id with it", async () => {
    const world = ready();
    const value = made.clientSecret();
    expect((await world.save("github-client-secret", { value })).status).toBe(200);
    expect(world.control.value().GITHUB_APP_CLIENT_SECRET).toBe(value);
    const exchange = world.providers.requests.find((one) => one.url === "https://github.com/login/oauth/access_token")!;
    const sent = new URLSearchParams(String(exchange.init?.body));
    expect(sent.get("client_id")).toBe(CLIENT_ID);
    expect(sent.get("client_secret")).toBe(value);
    world.neverShown([value]);
  });

  it.each([
    ["incorrect_client_credentials", "github refused the client secret"],
    ["redirect_uri_mismatch", "github did not confirm the client secret"],
    ["", "github did not confirm the client secret"],
  ])("is not saved when GitHub answers %j", async (word, error) => {
    const world = ready();
    world.providers.state.exchange = word;
    expect(await world.save("github-client-secret", { value: made.clientSecret() })).toEqual({ status: 409, body: { error } });
    expect(world.control.versions).toHaveLength(1);
  });
});

describe("the worker's Claude token and Codex key", () => {
  it("saves Codex's key once OpenAI takes it, in the worker's secret alone", async () => {
    const world = ready();
    const value = made.codexKey();
    const claude = world.worker.value().CLAUDE_CODE_OAUTH_TOKEN!;
    const saved = await world.save("codex-key", { value });
    expect(saved.status).toBe(200);
    expect(saved.body.said).toContain("Used by runs that start from now on");
    expect(world.worker.value()).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: claude, CODEX_API_KEY: value });
    expect(world.control.versions).toHaveLength(1);
    const asked = world.providers.requests.at(-1)!;
    expect(asked.url).toBe("https://api.openai.com/v1/models");
    expect((asked.init?.headers as Record<string, string>).authorization).toBe(`Bearer ${value}`);
    expect(await world.field("codex-key")).toMatchObject({ state: "set", checked: true, proof: "unproven" });
    world.neverShown([value, claude]);
  });

  it("does not save Codex's key that OpenAI refuses", async () => {
    const world = ready();
    world.providers.state.openai = 401;
    expect(await world.save("codex-key", { value: made.codexKey() })).toEqual({ status: 409, body: { error: "openai refused the key" } });
    expect(world.worker.versions).toHaveLength(1);
  });

  it("saves Claude's token unproven, proves it in a worker, and offers the previous one after a failed test", async () => {
    const world = ready();
    const before = world.worker.value().CLAUDE_CODE_OAUTH_TOKEN!;
    const value = made.claudeToken();
    expect((await world.save("claude-token", { value })).status).toBe(200);
    expect(world.providers.requests).toHaveLength(0);
    expect(await world.field("claude-token")).toMatchObject({ state: "set", checked: false, proof: "unproven", canPutBack: true });

    world.advance(1000);
    const started = await world.call("POST", "/api/settings/connectors/test", {});
    expect(started.status).toBe(200);
    expect(world.launches.at(-1)!.environment.AUTOPILOT_TASK_KIND).toBe("connector-test");
    expect((await world.config()).test).toMatchObject({ state: "running" });
    expect((await world.call("POST", "/api/settings/connectors/test", {})).body).toEqual({ error: "a test is running already" });

    const token = world.launches.at(-1)!.environment.AUTOPILOT_RUN_TOKEN!;
    const report = async (body: unknown) =>
      (await http(httpEvent("POST", "/runs/result", JSON.stringify(body), { authorization: `Bearer ${token}` }), world.deps)).statusCode;
    expect((await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${token}` }), world.deps)).statusCode).toBe(200);
    expect(await report({ claude: { ok: false, detail: `Invalid bearer token ${value}` }, codex: { ok: true, detail: "Codex answered." } })).toBe(200);
    const data = await world.config();
    expect(data.test).toMatchObject({ state: "failed", claude: { ok: false }, codex: { ok: true } });
    expect(data.test?.claude?.detail).not.toContain(value.slice(8));
    expect(data.fields.find((one) => one.key === "claude-token")).toMatchObject({ proof: "failed", canPutBack: true });
    // A second report of the same test is refused.
    expect(await report({ claude: null, codex: null })).toBe(409);

    expect((await world.putBack("claude-token")).status).toBe(200);
    expect(world.worker.value().CLAUDE_CODE_OAUTH_TOKEN).toBe(before);
    world.neverShown([value, before]);
  });

  it("marks proven only what was saved before the test started", async () => {
    const world = ready();
    expect((await world.save("codex-key", { value: made.codexKey() })).status).toBe(200);
    world.advance(1000);
    expect((await world.call("POST", "/api/settings/connectors/test", {})).status).toBe(200);
    world.advance(1000);
    expect((await world.save("claude-token", { value: made.claudeToken() })).status).toBe(200);
    const token = world.launches.at(-1)!.environment.AUTOPILOT_RUN_TOKEN!;
    const ok = { ok: true, detail: "answered" };
    await http(httpEvent("POST", "/runs/result", JSON.stringify({ claude: ok, codex: ok }), { authorization: `Bearer ${token}` }), world.deps);
    const data = await world.config();
    expect(data.test?.state).toBe("passed");
    expect(data.fields.find((one) => one.key === "codex-key")?.proof).toBe("proven");
    expect(data.fields.find((one) => one.key === "claude-token")?.proof).toBe("unproven");
  });

  it("says when there is no worker secret to keep them in", async () => {
    const world = ready({ worker: false });
    expect(await world.save("claude-token", { value: made.claudeToken() })).toEqual({ status: 409, body: { error: "no secret to keep it in" } });
  });
});

describe("the Linear team key", () => {
  it("is kept in the bucket once Linear has the team, and the function goes by it", async () => {
    const world = ready();
    expect(await world.save("linear-team", { value: " plat " })).toEqual({
      status: 200,
      body: { field: "linear-team", said: "Saved. Autopilot works on team PLAT from now on." },
    });
    expect(world.deps.env.teamKey).toBe("PLAT");
    expect(world.control.versions).toHaveLength(1);
    expect(await world.field("linear-team")).toMatchObject({ value: "PLAT", changedBy: "octo-cat" });
  });

  it("is not kept when Linear has no such team", async () => {
    const world = ready();
    expect(await world.save("linear-team", { value: "OPS" })).toEqual({ status: 409, body: { error: "linear has no such team" } });
    expect(world.deps.env.teamKey).toBe("ENG");
  });

  it("is refused without a bucket", async () => {
    const world = ready({ bucket: false });
    expect((await world.save("linear-team", { value: "PLAT" })).status).toBe(409);
  });
});

describe("the webhook's signing secret, a day of two", () => {
  it("takes a webhook signed with the previous one for a day, and shows when the new one is proven", async () => {
    const world = ready();
    const old = world.original.LINEAR_WEBHOOK_SECRET;
    const next = made.webhookSecret();
    expect((await world.save("linear-webhook-secret", { value: next })).status).toBe(200);
    expect((await world.config()).webhook).toMatchObject({ proven: null });

    // Linear still signs with the old one: taken, by the secret it replaced.
    world.advance(HOUR);
    const first = await http(webhook(old, NOW + HOUR), world.deps);
    expect(first.statusCode).toBe(200);
    expect(noted(world.deps).join("\n")).toContain("signed with the previous signing secret");
    expect((await world.config()).webhook?.proven).toBeNull();
    // Another copy, that still holds the old one in memory and has not seen the change stamp
    // move: it looks at the stamp, sees the change, reads the secret again, and the new one proves it.
    world.deps.webMemory.stamp = "an older stamp";
    world.deps.webMemory.changedAt = undefined;
    world.deps.webMemory.webhookFreshAt = undefined;
    world.deps.secrets = async () =>
      parseSecrets(world.deps.webMemory.changedAt !== undefined ? world.control.value() : { ...world.control.value(), LINEAR_WEBHOOK_SECRET: old });
    world.advance(60_000);
    expect((await http(webhook(next, NOW + HOUR + 60_000), world.deps)).statusCode).toBe(200);
    expect((await world.config()).webhook).toMatchObject({ proven: new Date(NOW + HOUR + 60_000).toISOString(), oldTaken: false });
    world.deps.secrets = async () => parseSecrets(world.control.value());

    // Linear has switched: the old one is refused at once, though the day is not over.
    world.advance(60_000);
    expect((await http(webhook(old, NOW + HOUR + 120_000), world.deps)).statusCode).toBe(401);

    // And after the day too.
    world.advance(WEBHOOK_DAY_MS);
    const late = NOW + HOUR + 60_000 + WEBHOOK_DAY_MS;
    expect((await http(webhook(old, late), world.deps)).statusCode).toBe(401);
    expect((await http(webhook(next, late), world.deps)).statusCode).toBe(200);
    expect((await world.config()).webhook).toBeNull();
    world.neverShown([old, next]);
  });

  it("refuses a webhook that neither proves", async () => {
    const world = ready();
    expect((await world.save("linear-webhook-secret", { value: made.webhookSecret() })).status).toBe(200);
    expect((await http(webhook(made.webhookSecret(), NOW), world.deps)).statusCode).toBe(401);
  });
});

describe("what the infrastructure allows and ECS needs", () => {
  it("never writes a worker secret that lacks either key, or has one empty: no worker could start", async () => {
    const world = ready();
    world.worker.versions[0]!.text = JSON.stringify({ CLAUDE_CODE_OAUTH_TOKEN: made.claudeToken(), CODEX_API_KEY: "" });
    expect(await world.save("claude-token", { value: made.claudeToken() })).toEqual({
      status: 409,
      body: { error: "the secret would be incomplete" },
    });
    world.worker.versions[0]!.text = JSON.stringify({ CLAUDE_CODE_OAUTH_TOKEN: made.claudeToken() });
    expect((await world.save("claude-token", { value: made.claudeToken() })).status).toBe(409);
    expect(world.worker.versions).toHaveLength(1);
    expect(world.worker.state.puts).toBe(0);
  });

  it("puts back by the version id kept at the save, not by a label, after saves to other keys", async () => {
    const world = ready();
    const first = world.worker.value().CLAUDE_CODE_OAUTH_TOKEN!;
    const claude = made.claudeToken();
    const codex = made.codexKey();
    expect((await world.save("claude-token", { value: claude })).status).toBe(200);
    expect((await world.save("codex-key", { value: codex })).status).toBe(200);
    expect((await world.putBack("claude-token")).status).toBe(200);
    expect(world.worker.value()).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: first, CODEX_API_KEY: codex });
  });

  it("says plainly when AWS no longer keeps the previous version, and changes nothing", async () => {
    const world = ready();
    expect((await world.save("claude-token", { value: made.claudeToken() })).status).toBe(200);
    world.worker.versions.splice(0, 1);
    const puts = world.worker.state.puts;
    expect(await world.putBack("claude-token")).toEqual({ status: 409, body: { error: "the previous one is no longer kept" } });
    expect(world.worker.state.puts).toBe(puts);
  });
});

describe("the test in a worker, as the function sees it", () => {
  const post = (world: ReturnType<typeof ready>, route: string, token: string, body: unknown) =>
    http(httpEvent("POST", route, JSON.stringify(body), { authorization: `Bearer ${token}` }), world.deps);
  const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
  const ok = { ok: true, detail: "answered" };
  async function started(world: ReturnType<typeof ready>) {
    expect((await world.call("POST", "/api/settings/connectors/test", {})).status).toBe(200);
    return world.launches.at(-1)!.environment.AUTOPILOT_RUN_TOKEN!;
  }

  it("is started by a signed-in admin alone, one at a time", async () => {
    const world = ready();
    expect((await world.call("POST", "/api/settings/connectors/test", {}, 999)).status).toBe(403);
    const signedOut = await http(httpEvent("POST", "/api/settings/connectors/test", "{}", { origin: ORIGIN }), world.deps);
    expect(signedOut.statusCode).toBe(401);
    expect(world.launches).toHaveLength(0);
    await started(world);
    expect(await world.call("POST", "/api/settings/connectors/test", {})).toEqual({ status: 409, body: { error: "a test is running already" } });
    expect(world.launches).toHaveLength(1);
  });

  it("takes a report only with the running test's own token", async () => {
    const world = ready();
    expect((await world.save("claude-token", { value: made.claudeToken() })).status).toBe(200);
    world.advance(1000);
    const token = await started(world);
    const claims = claimsOf(token);
    const exp = claims.exp as number;
    // An ordinary ticket run's token, even for the same id, is not a task's: it never reaches the test.
    const ticketRun = signRunToken(
      { v: 1, runId: claims.runId as string, exp, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: BRANCH },
      RUN_KEY,
    );
    // Another kind of task with the same id, and another test.
    const otherKind = signTaskToken({ v: 1, runId: claims.runId as string, exp, kind: "mcp-test", server: "figma" } as never, RUN_KEY);
    const otherTest = signTaskToken({ v: 1, runId: "0123456789ab", exp, kind: "connector-test" }, RUN_KEY);
    const forged = `${token.split(".")[0]}.${"A".repeat(43)}`;
    for (const wrong of [ticketRun, otherKind, otherTest, forged, "not-a-token"]) {
      expect((await post(world, "/runs/result", wrong, { claude: ok, codex: ok })).statusCode).not.toBe(200);
    }
    expect((await world.field("claude-token")).proof).toBe("unproven");
    expect((await world.config()).test?.state).toBe("running");
    // The worker may ask for nothing it has no use for.
    expect((await post(world, "/runs/token", token, {})).statusCode).toBe(403);
    expect((await post(world, "/runs/upload", token, {})).statusCode).toBe(404);
    expect((await post(world, "/runs/result", token, { claude: ok, codex: ok })).statusCode).toBe(200);
    expect((await world.field("claude-token")).proof).toBe("proven");
  });

  it("refuses a report that is not worked-or-failed and a reason for each", async () => {
    const world = ready();
    const token = await started(world);
    for (const body of [{}, { claude: ok }, { claude: { ok: "yes", detail: "" }, codex: ok }, { claude: ok, codex: { ok: true } }, []]) {
      expect((await post(world, "/runs/result", token, body)).statusCode).toBe(400);
    }
    expect((await world.config()).test?.state).toBe("running");
  });

  it("does not let an older test's result mark a newer save proven", async () => {
    const world = ready();
    expect((await world.save("claude-token", { value: made.claudeToken() })).status).toBe(200);
    world.advance(1000);
    const older = await started(world);
    world.advance(13 * 60_000);
    // The older test never reported and is over; a newer token is saved and tested.
    expect((await world.config()).test?.state).toBe("lost");
    expect((await world.save("claude-token", { value: made.claudeToken() })).status).toBe(200);
    expect((await post(world, "/runs/result", older, { claude: ok, codex: ok })).statusCode).toBe(409);
    expect((await world.field("claude-token")).proof).toBe("unproven");
    world.advance(1000);
    const newer = await started(world);
    world.advance(1000);
    expect((await post(world, "/runs/result", older, { claude: ok, codex: ok })).statusCode).toBe(409);
    expect((await world.field("claude-token")).proof).toBe("unproven");
    expect((await post(world, "/runs/result", newer, { claude: ok, codex: ok })).statusCode).toBe(200);
    expect((await world.field("claude-token")).proof).toBe("proven");
  });

  it("settles a test that never reports as failed after 12 minutes, and refuses its late word", async () => {
    const world = ready();
    const token = await started(world);
    world.advance(TEST_LOST_MS - 1000);
    expect((await world.config()).test?.state).toBe("running");
    world.advance(2000);
    expect((await world.config()).test?.state).toBe("lost");
    expect((await post(world, "/runs/result", token, { claude: ok, codex: ok })).statusCode).toBe(409);
    expect((await world.config()).test?.state).toBe("lost");
    // Settled, it no longer blocks a new one.
    expect((await world.call("POST", "/api/settings/connectors/test", {})).status).toBe(200);
  });
});

describe("a value entered is never shown, for every field and every way a save ends", () => {
  type World = ReturnType<typeof ready>;
  type Outcome = "saved" | "refused by its provider" | "refused by AWS" | "refused for its shape" | "put back";
  interface Case {
    /** The values to look for: what was entered, and for a put-back the value it replaces. */
    entered: (world: World) => { body: Record<string, string>; secret: string };
    /** Where the one check of this value goes; null when nothing can be asked. */
    provider: string | null;
    home: "control" | "worker";
    refuse?: (world: World) => void;
    /** The world before: for the App's key, a key other than the one GitHub takes. */
    before?: (world: World) => void;
  }
  const single = (make: () => string) => (world: World) => {
    void world;
    const value = make();
    return { body: { value }, secret: value };
  };
  const CASES: Record<Exclude<ConnectorFieldKey, "linear-team">, Case> = {
    "linear-api-key": { entered: single(made.linearKey), provider: "https://api.linear.app/", home: "control", refuse: (w) => void (w.providers.state.linear = "refused") },
    "linear-webhook-secret": { entered: single(made.webhookSecret), provider: null, home: "control" },
    "github-app": {
      entered: () => ({ body: { appId: APP_ID, privateKey: APP_KEY }, secret: APP_KEY }),
      provider: "https://api.github.com/",
      home: "control",
      refuse: (w) => void (w.providers.state.installedEverywhere = false),
      before: (w) => {
        w.providers.state.alsoTaken = OTHER_KEY;
        w.control.versions[0]!.text = JSON.stringify({ ...w.original, GITHUB_APP_PRIVATE_KEY: OTHER_KEY });
        w.deps.secrets = async () => parseSecrets(w.control.value());
      },
    },
    "github-client-secret": {
      entered: single(made.clientSecret),
      provider: "https://github.com/login/oauth/",
      home: "control",
      refuse: (w) => void (w.providers.state.exchange = "incorrect_client_credentials"),
    },
    "claude-token": { entered: single(made.claudeToken), provider: null, home: "worker" },
    "codex-key": { entered: single(made.codexKey), provider: "https://api.openai.com/", home: "worker", refuse: (w) => void (w.providers.state.openai = 401) },
    // An admin key already kept, so that a put-back has one to put back; the save then finds Autopilot's key.
    "openai-admin-key": {
      entered: single(made.adminKey),
      provider: "https://api.openai.com/",
      home: "control",
      refuse: (w) => void (w.providers.state.openaiAdmin = false),
      before: (w) => {
        w.control.versions[0]!.text = JSON.stringify({ ...w.original, OPENAI_ADMIN_KEY: made.adminKey() });
        w.providers.admin.state.projects = [{ id: "proj_made_up", name: "Made-up project", keys: [{ id: "key_codex", name: "codex", value: w.worker.value().CODEX_API_KEY! }] }];
      },
    },
  };

  /** Every run of eight characters of a value; a private key's body, line by line. */
  const pieces = (value: string) =>
    value
      .split("\n")
      .filter((line) => !line.startsWith("-----"))
      .flatMap((line) => Array.from({ length: Math.max(0, line.length - 7) }, (_, i) => line.slice(i, i + 8)));

  /** All the function said, kept, wrote or sent, but the one check sent to the value's own provider. */
  function everything(world: World, provider: string | null) {
    const request = (one: { url: string; init: RequestInit | undefined }) =>
      JSON.stringify({ url: one.url, headers: one.init?.headers ?? null, body: String(one.init?.body ?? "") });
    return [
      ...world.answers,
      noted(world.deps).join("\n"),
      // Every key written to the bucket: the record, its history, the lease, the change stamp.
      JSON.stringify([...world.bucket.saved.entries()]),
      String(world.deps.webMemory.stamp ?? ""),
      ...world.launches.map((one) => JSON.stringify(one)),
      ...world.providers.requests.filter((one) => provider === null || !one.url.startsWith(provider)).map(request),
      // The own provider's address carries no value either: it goes in the body or a header.
      ...world.providers.requests.map((one) => one.url),
    ].join("\n");
  }

  function expectNowhere(world: World, provider: string | null, values: readonly string[]) {
    const text = everything(world, provider);
    for (const value of values) for (const piece of pieces(value)) expect(text.includes(piece), `a piece of a value: ${piece.length} characters`).toBe(false);
  }

  const outcomes: Outcome[] = ["saved", "refused by its provider", "refused by AWS", "refused for its shape", "put back"];
  const runs = Object.entries(CASES).flatMap(([field, spec]) =>
    outcomes.filter((outcome) => outcome !== "refused by its provider" || spec.refuse).map((outcome) => [field, outcome] as const),
  );

  it.each(runs)("%s, %s", async (field, outcome) => {
    const spec = CASES[field as keyof typeof CASES];
    const world = ready();
    spec.before?.(world);
    const home = spec.home === "control" ? world.control : world.worker;
    const old = spec.home === "control" ? (field === "github-app" ? OTHER_KEY : "") : "";
    const { body, secret } = spec.entered(world);
    const seen = [secret];
    if (field === "github-app") seen.push(OTHER_KEY);
    else if (spec.home === "worker") seen.push(home.value()[field === "claude-token" ? "CLAUDE_CODE_OAUTH_TOKEN" : "CODEX_API_KEY"]!);
    else seen.push(home.value()[{ "linear-api-key": "LINEAR_API_KEY", "linear-webhook-secret": "LINEAR_WEBHOOK_SECRET", "github-client-secret": "GITHUB_APP_CLIENT_SECRET", "openai-admin-key": "OPENAI_ADMIN_KEY" }[field as string]!]!);
    // The Codex key, read to find which of the account's keys is Autopilot's, is never sent or kept either.
    if (field === "openai-admin-key") seen.push(world.worker.value().CODEX_API_KEY!);
    void old;

    const writes = home.state.puts;
    if (outcome === "saved" || outcome === "put back") {
      expect((await world.save(field as ConnectorFieldKey, body)).status).toBe(200);
      if (outcome === "put back") {
        world.advance(1000);
        expect((await world.putBack(field as ConnectorFieldKey)).status).toBe(200);
      }
    } else {
      if (outcome === "refused by its provider") spec.refuse!(world);
      if (outcome === "refused by AWS") home.state.denyPut = true;
      const sent =
        outcome === "refused for its shape"
          ? Object.fromEntries(Object.entries(body).map(([key, value]) => [key, key === "appId" ? value : `${value.slice(0, 40)}\u0001${value.slice(40)}`]))
          : body;
      const answer = await world.save(field as ConnectorFieldKey, sent);
      expect(answer.status).not.toBe(200);
      expect(home.state.puts).toBe(writes);
      if (outcome === "refused for its shape") {
        expect(answer.body).toEqual({ error: "not the right shape" });
        expect(world.providers.requests).toHaveLength(0);
        seen.push(...Object.values(sent));
      }
      if (outcome === "refused by AWS") expect(answer.body).toEqual({ error: "not allowed yet" });
    }
    // Only the one check, to the value's own provider, ever carries the value.
    for (const one of world.providers.requests) expect(spec.provider !== null && one.url.startsWith(spec.provider)).toBe(true);
    expectNowhere(world, spec.provider, seen);
  });
});

describe("the team key, read on each call", () => {
  /** The bucket's config reads for the team: hanging, or failing, while all else works. */
  function bucketFor(world: ReturnType<typeof ready>, how: "slow" | "down") {
    const store = world.deps.ui.store!;
    world.deps.ui.store = {
      ...store,
      get: ((name: Parameters<typeof store.get>[0]) =>
        name !== "connectors" ? store.get(name) : how === "slow" ? new Promise(() => undefined) : Promise.reject(new Error("bucket down"))) as typeof store.get,
    };
  }
  const timed = async <T>(work: () => Promise<T>) => {
    const started = performance.now();
    const value = await work();
    return { value, ms: performance.now() - started };
  };
  async function teamSetThenStale() {
    const world = ready();
    expect((await world.save("linear-team", { value: "PLAT" })).status).toBe(200);
    world.advance(20_000);
    return world;
  }

  it.each(["slow", "down"] as const)("leaves the team as it was when the bucket is %s, delaying a call by 400 ms at most", async (how) => {
    const world = await teamSetThenStale();
    bucketFor(world, how);
    const first = await timed(() => world.call("GET", "/api/settings/connectors/config"));
    expect(first.value.status).toBe(200);
    expect(first.ms).toBeLessThan(400 + 250);
    expect(world.deps.env.teamKey).toBe("PLAT");
    // The next calls in the following 15 seconds do not wait for it again.
    world.advance(5_000);
    const next = await timed(() => world.call("GET", "/api/settings/connectors/config"));
    expect(next.ms).toBeLessThan(150);
    expect(world.deps.env.teamKey).toBe("PLAT");
  });

  it("does not refuse or hold up a Linear webhook while the bucket is slow", async () => {
    const world = await teamSetThenStale();
    bucketFor(world, "slow");
    const secret = world.control.value().LINEAR_WEBHOOK_SECRET!;
    const answered = await timed(() => http(webhook(secret, NOW + 20_000), world.deps));
    expect(answered.value.statusCode).toBe(200);
    expect(answered.ms).toBeLessThan(400 + 250);
  });

  it("goes by a team set on another copy within 15 seconds, or at once when the change stamp moved", async () => {
    const world = await teamSetThenStale();
    await world.call("GET", "/api/settings/connectors/config");
    // Another copy sets the team back: this one's own record of it is changed under it.
    const doc = world.bucket.saved.get(CONNECTORS_KEY) as { fields: Record<string, { shown: string }> };
    doc.fields["linear-team"]!.shown = "ENG";
    world.advance(5_000);
    await world.call("GET", "/api/settings/connectors/config");
    expect(world.deps.env.teamKey).toBe("PLAT");
    world.advance(11_000);
    await world.call("GET", "/api/settings/connectors/config");
    expect(world.deps.env.teamKey).toBe("ENG");
  });
});

describe("the review's findings", () => {
  describe("1. the old webhook secret, when it may have leaked", () => {
    it("is refused at once when the save says so: no day of two, the page says so, and it is never offered back", async () => {
      const world = ready();
      const old = world.original.LINEAR_WEBHOOK_SECRET;
      const next = made.webhookSecret();
      const saved = await world.save("linear-webhook-secret", { value: next, stopOld: true });
      expect(saved.status).toBe(200);
      expect(saved.body.said).toContain("The old one is no longer taken");
      expect((await http(webhook(old, NOW), world.deps)).statusCode).toBe(401);
      expect((await http(webhook(next, NOW), world.deps)).statusCode).toBe(200);
      expect((await world.config()).webhook).toMatchObject({ oldTaken: false, oldStopped: true });
      expect(await world.field("linear-webhook-secret")).toMatchObject({ canPutBack: false });
      expect(await world.putBack("linear-webhook-secret")).toEqual({ status: 409, body: { error: "nothing to put back" } });
      expect(world.control.value().LINEAR_WEBHOOK_SECRET).toBe(next);
      world.neverShown([old, next]);
    });

    it("refuses stopOld anywhere but the webhook secret, and one that is not true or false", async () => {
      const world = ready();
      expect((await world.save("linear-api-key", { value: made.linearKey(), stopOld: true })).status).toBe(400);
      expect((await world.save("linear-webhook-secret", { value: made.webhookSecret(), stopOld: "yes" })).status).toBe(400);
    });

    it("by default, takes the old one until the new one is proven, and says until when", async () => {
      const world = ready();
      expect((await world.save("linear-webhook-secret", { value: made.webhookSecret() })).status).toBe(200);
      expect((await world.config()).webhook).toMatchObject({ oldTaken: true, oldStopped: false, until: new Date(NOW + WEBHOOK_DAY_MS).toISOString() });
    });
  });

  describe("2. a copy that has never read the team set in Settings", () => {
    function cold(world: ReturnType<typeof ready>, how: "slow" | "down") {
      world.deps.webMemory.teamRead = false;
      world.deps.webMemory.team = undefined;
      world.deps.webMemory.bucketLateAt = undefined;
      const store = world.deps.ui.store!;
      world.deps.ui.store = {
        ...store,
        get: ((name: Parameters<typeof store.get>[0]) =>
          name !== "connectors" ? store.get(name) : how === "slow" ? new Promise(() => undefined) : Promise.reject(new Error("bucket down"))) as typeof store.get,
      };
      return () => void (world.deps.ui.store = store);
    }

    it("waits up to 3 seconds for it, then does no team-scoped work on a guess", async () => {
      const world = ready();
      expect((await world.save("linear-team", { value: "PLAT" })).status).toBe(200);
      world.deps.env.teamKey = "ENG"; // a fresh copy starts with the environment's team
      cold(world, "slow");
      const started = performance.now();
      const hook = await http(webhook(world.control.value().LINEAR_WEBHOOK_SECRET!, NOW), world.deps);
      const waited = performance.now() - started;
      expect(hook.statusCode).toBe(503);
      expect(waited).toBeGreaterThanOrEqual(2_900);
      expect(waited).toBeLessThan(3_600);
      expect(world.deps.env.teamKey).toBe("ENG");
    }, 10_000);

    it("answers a webhook 503, the web app's data as AWS down, fails a start job for Lambda to retry, and skips the tick's team part", async () => {
      const world = ready();
      cold(world, "down");
      expect((await http(webhook(world.control.value().LINEAR_WEBHOOK_SECRET!, NOW), world.deps)).statusCode).toBe(503);
      expect(await world.call("GET", "/api/settings/connectors/config")).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
      await expect(handle({ kind: "start", issueId: ISSUE_ID }, world.deps)).rejects.toThrow("could not be read yet");
      await expect(handle({ kind: "next", issueId: ISSUE_ID }, world.deps)).rejects.toThrow("could not be read yet");
      expect(await handle({ autopilot: "tick" }, world.deps)).toMatchObject({ outcome: expect.stringContaining("team not read yet") });
      expect(world.launches).toHaveLength(0);
      // A worker's calls and signing in do not depend on the team.
      expect((await http(httpEvent("GET", "/health", ""), world.deps)).statusCode).toBe(200);
    });

    it("once it has read it, keeps the value it has when a later refresh fails", async () => {
      const world = ready();
      expect((await world.save("linear-team", { value: "PLAT" })).status).toBe(200);
      const restore = cold(world, "down");
      restore();
      expect((await world.call("GET", "/api/settings/connectors/config")).status).toBe(200);
      expect(world.deps.webMemory.teamRead).toBe(true);
      expect(world.deps.env.teamKey).toBe("PLAT");
      world.advance(20_000);
      const store = world.deps.ui.store!;
      world.deps.ui.store = { ...store, get: (async () => Promise.reject(new Error("bucket down"))) as typeof store.get };
      expect((await world.call("GET", "/api/settings/connectors/config")).status).not.toBe(503);
      expect(world.deps.env.teamKey).toBe("PLAT");
    });
  });

  describe("3. putting the previous one back", () => {
    it("is checked with its provider: a client secret GitHub has revoked since is not put back", async () => {
      const world = ready();
      const before = world.control.value().GITHUB_APP_CLIENT_SECRET;
      expect((await world.save("github-client-secret", { value: made.clientSecret() })).status).toBe(200);
      const now = world.control.value().GITHUB_APP_CLIENT_SECRET;
      world.providers.state.exchange = "incorrect_client_credentials";
      expect(await world.putBack("github-client-secret")).toEqual({ status: 409, body: { error: "github refused the client secret" } });
      expect(world.control.value().GITHUB_APP_CLIENT_SECRET).toBe(now);
      world.neverShown([before!, now!]);
    });

    it("is refused when the version it would go back to lacks the key: it would take it out", async () => {
      const world = ready();
      const { GITHUB_APP_CLIENT_SECRET: _, ...without } = world.original;
      world.control.versions[0]!.text = JSON.stringify(without);
      world.deps.secrets = async () => parseSecrets(world.control.value());
      expect((await world.save("github-client-secret", { value: made.clientSecret() })).status).toBe(200);
      const puts = world.control.state.puts;
      expect(await world.putBack("github-client-secret")).toEqual({ status: 409, body: { error: "the previous one is incomplete" } });
      expect(world.control.state.puts).toBe(puts);
      expect(world.control.value().GITHUB_APP_CLIENT_SECRET).toBeTruthy();
    });
  });

  describe("4. a save that half happened, and facts that went stale", () => {
    it("records a save whose write AWS took though its answer was lost", async () => {
      const world = ready();
      const value = made.linearKey();
      world.control.state.lostAnswer = true;
      const saved = await world.save("linear-api-key", { value });
      expect(saved.status).toBe(200);
      expect(world.control.value().LINEAR_API_KEY).toBe(value);
      expect(await world.field("linear-api-key")).toMatchObject({ state: "set", last4: value.slice(-4), outsideAt: null, canPutBack: true });
      expect(noted(world.deps).join("\n")).toContain("AWS took it");
      world.neverShown([value]);
    });

    it("opens the webhook secret's day for a write AWS took though its answer was lost", async () => {
      const world = ready();
      const old = world.original.LINEAR_WEBHOOK_SECRET;
      world.control.state.lostAnswer = true;
      expect((await world.save("linear-webhook-secret", { value: made.webhookSecret() })).status).toBe(200);
      expect((await world.config()).webhook).toMatchObject({ oldTaken: true });
      expect((await http(webhook(old, NOW), world.deps)).statusCode).toBe(200);
    });

    it("says a value changed outside Autopilot, with AWS's date, and offers neither its last four nor a put-back", async () => {
      const world = ready();
      expect((await world.save("codex-key", { value: made.codexKey() })).status).toBe(200);
      // Someone changes it with the AWS console.
      world.advance(HOUR);
      const text = JSON.stringify({ ...world.worker.value(), CODEX_API_KEY: made.codexKey() });
      world.worker.versions.push({ id: "v-console", text, created: new Date(NOW + HOUR) });
      expect(await world.field("codex-key")).toMatchObject({
        state: "set",
        last4: null,
        outsideAt: new Date(NOW + HOUR).toISOString(),
        proof: null,
        canPutBack: false,
      });
      // A change outside to another key in the same secret leaves this field's facts as they are.
      expect(await world.field("claude-token")).toMatchObject({ outsideAt: null });
    });
  });

  describe("6. the team key read back from the bucket", () => {
    it("is ignored when it does not have a team key's shape", async () => {
      const world = ready();
      expect((await world.save("linear-team", { value: "PLAT" })).status).toBe(200);
      const doc = world.bucket.saved.get(CONNECTORS_KEY) as { fields: Record<string, { shown: string }> };
      doc.fields["linear-team"]!.shown = "plat; drop";
      world.advance(20_000);
      await world.call("GET", "/api/settings/connectors/config");
      expect(world.deps.env.teamKey).toBe("ENG");
    });
  });
});

describe("the install seed's Linear team", () => {
  /**
   * A copy of an install with no LINEAR_TEAM_KEY that has not read the team yet, as one is the
   * first time after it moved from a team written in Autopilot's code to the setting.
   */
  function fresh(seed?: unknown) {
    const world = ready();
    world.deps.env.teamKey = "";
    world.deps.webMemory.teamRead = false;
    world.deps.webMemory.team = undefined;
    if (seed !== undefined) world.bucket.saved.set("config/install-seed.json", seed);
    return world;
  }

  it("is saved once as the team set in Connectors, shows there as set, and team-scoped work goes on", async () => {
    const world = fresh({ linearTeam: "ENG" });
    expect(await world.field("linear-team")).toMatchObject({ state: "set", value: "ENG", changedBy: "autopilot", canSave: true });
    expect(world.deps.env.teamKey).toBe("ENG");
    expect(world.bucket.saved.get(CONNECTORS_KEY)).toMatchObject({
      fields: { "linear-team": { set: true, shown: "ENG", by: "autopilot", checked: false } },
      history: [{ by: "autopilot", field: "linear-team", action: "saved" }],
    });
    expect(noted(world.deps)).toContain("linear-team | set once from config/install-seed.json: ENG");
    // Not refused as a copy that has not read its team is.
    expect((await http(webhook(world.control.value().LINEAR_WEBHOOK_SECRET!, NOW), world.deps)).statusCode).not.toBe(503);

    // Read again later, it is the setting that is read: nothing more is written.
    world.advance(20_000);
    const kept = JSON.stringify(world.bucket.saved.get(CONNECTORS_KEY));
    expect((await world.field("linear-team")).value).toBe("ENG");
    expect(JSON.stringify(world.bucket.saved.get(CONNECTORS_KEY))).toBe(kept);
  });

  it("never writes over a team a person saved, and is not used while LINEAR_TEAM_KEY names one", async () => {
    const world = fresh();
    expect((await world.save("linear-team", { value: "PLAT" })).status).toBe(200);
    world.bucket.saved.set("config/install-seed.json", { linearTeam: "ENG" });
    world.deps.webMemory.teamRead = false;
    world.deps.webMemory.team = undefined;
    expect(await world.field("linear-team")).toMatchObject({ state: "set", value: "PLAT", changedBy: "octo-cat" });
    expect(noted(world.deps).some((line) => line.includes("install-seed"))).toBe(false);

    const named = ready();
    named.deps.webMemory.teamRead = false;
    named.deps.webMemory.team = undefined;
    named.bucket.saved.set("config/install-seed.json", { linearTeam: "PLAT" });
    expect(await named.field("linear-team")).toMatchObject({ state: "set", value: "ENG" });
    expect(named.bucket.saved.get(CONNECTORS_KEY)).toBeUndefined();
  });

  it("is not used when it is not a team key, and the field stays not set", async () => {
    const world = fresh({ linearTeam: "not a key" });
    expect(await world.field("linear-team")).toMatchObject({ state: "not-set", value: null });
    expect(world.bucket.saved.get(CONNECTORS_KEY)).toBeUndefined();
    expect(noted(world.deps)).toContain('linear-team | the team in config/install-seed.json was not used: "not a key" is not a team key');
  });

  it("with no seed and no team, the field says not set and nothing else breaks", async () => {
    const world = fresh();
    expect(await world.field("linear-team")).toMatchObject({ state: "not-set", value: null });
    expect(world.deps.webMemory.teamRead).toBe(true);
    expect((await http(webhook(world.control.value().LINEAR_WEBHOOK_SECRET!, NOW), world.deps)).statusCode).not.toBe(503);
    expect(noted(world.deps).some((line) => line.includes("install-seed"))).toBe(false);
  });
});
