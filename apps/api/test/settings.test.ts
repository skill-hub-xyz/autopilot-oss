import { describe, expect, it } from "vitest";
import {
  RUNS_AT_ONCE_MAX,
  signSession,
  signTaskToken,
  type ConnectorsData,
  type McpServer,
  type SessionClaims,
  type ToolsData,
} from "@autopilot/core";
import {
  MAX_TOKEN_SECRET_BYTES,
  TokenSecret,
  TokenSecretBehind,
  TokenSecretFull,
  type TokenRead,
  type TokenWrite,
} from "@autopilot/connectors/aws-sm";
import { HttpError } from "@autopilot/connectors/http";
import { ObjectStore } from "@autopilot/connectors/s3";
import type { OpenIssue } from "@autopilot/connectors/linear";
import type { ObjectStorePort } from "../src/ports";
import { STAMP_KEY } from "../src/stamp";
import { configStore } from "../src/store";
import { BUSY, NOT_YET } from "../src/web/settings/actions";
import {
  LEASE_MS,
  LOCK_KEY,
  LeaseLost,
  MARGIN_MS,
  checkLease,
  leaseSignal,
  type ConditionalObjects,
} from "../src/web/settings/lease";
import { RUN_AUTO_WRONG } from "../src/web/settings/run-auto";
import { LIMIT_WRONG } from "../src/web/settings/runs-at-once";
import { NO_BUCKET, SERVERS_KEY } from "../src/web/settings/tools";
import { listWebhooks, type LinearWebhook, type SettingsPort } from "../src/web/settings/port";
import { settingsNeedAttention, toolsForRepo } from "../src/web/settings/provide";
import { checkServerUrl, figmaConnected, newServerId } from "../src/web/settings/tools";
import { NOW, RUN_KEY, checkedKey, http, httpEvent, noted, setup, taggedObjects, taskArn, type World } from "./world";
import { keepSeen } from "../src/usage-status";
import { TEST_REPOS } from "../../../packages/core/test/repositories";

/**
 * Settings: the connectors Autopilot runs on, and the MCP servers Claude may use in a
 * run. Linear, GitHub, ECS, S3 and Secrets Manager are all stand-ins here.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const TOKEN = "sntryu_0123456789abcdef0123456789abcdef";
const MINUTE = 60_000;

const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);

const asApp = (method: string, path: string, body?: unknown) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

const bodyOf = <T = any>(response: { body: string }) => JSON.parse(response.body) as T;

/**
 * S3 as a map, with an ETag for each object and its conditional writes. A key in `failing`
 * cannot be read or written; one in `refusingWrites` can be read but not written. `hooks` run
 * right after a tagged read or a conditional write, to change things in between.
 */
function memoryObjects() {
  const kept = new Map<string, unknown>();
  const etags = new Map<string, string>();
  const failing = new Set<string>();
  const refusingWrites = new Set<string>();
  /** The conditional writes, in order: the key, the condition, and whether S3 took it. */
  const conditional: { key: string; condition: string; ok: boolean }[] = [];
  /** The signal each tagged read and conditional write was given, by key. */
  const signals: { key: string; op: "get" | "put"; signal: AbortSignal | undefined }[] = [];
  const hooks: {
    afterGet?: (key: string) => void;
    afterPut?: (entry: { key: string; condition: string; ok: boolean }) => void;
  } = {};
  let version = 0;
  const check = (key: string, writing = false) => {
    checkedKey(key);
    if ([...failing].some((part) => key.startsWith(part))) throw new Error(`S3 refused ${key}`);
    if (writing && [...refusingWrites].some((part) => key.startsWith(part))) throw new Error(`S3 refused to write ${key}`);
  };
  const put = (key: string, value: unknown) => {
    kept.set(checkedKey(key), structuredClone(value));
    const etag = `"v${++version}"`;
    etags.set(key, etag);
    return etag;
  };
  const objects: ObjectStorePort & ConditionalObjects = {
    getJson: async (key) => {
      check(key);
      return structuredClone(kept.get(key) ?? null);
    },
    putJson: async (key, value) => {
      check(key, true);
      // The change stamp, moved after every change a person makes (stamp.ts), is kept without a
      // version of its own: the versions here are the lease's and the servers'.
      if (key === STAMP_KEY) return void kept.set(key, structuredClone(value));
      put(key, value);
    },
    getJsonTagged: async (key, options) => {
      check(key);
      signals.push({ key, op: "get", signal: options?.signal });
      const found = kept.has(key) ? { value: structuredClone(kept.get(key)), etag: etags.get(key)! } : null;
      hooks.afterGet?.(key);
      return found;
    },
    // As ObjectStore answers S3: a condition that does not hold (412, or 404 for If-Match
    // with nothing at the key) writes nothing, and gives null.
    putJsonIf: async (key, value, condition, options) => {
      check(key, true);
      signals.push({ key, op: "put", signal: options?.signal });
      const ok = "ifMatch" in condition ? kept.has(key) && etags.get(key) === condition.ifMatch : !kept.has(key);
      const entry = { key, condition: "ifMatch" in condition ? `if-match ${condition.ifMatch}` : "if-none-match *", ok };
      conditional.push(entry);
      const etag = ok ? put(key, value) : null;
      hooks.afterPut?.(entry);
      return etag;
    },
    uploadUrl: async (key) => (checkedKey(key), "https://example.com/upload"),
    downloadUrl: async (key) => (checkedKey(key), "https://example.com/download"),
  };
  return { objects, kept, failing, refusingWrites, conditional, signals, hooks };
}

/**
 * Secrets Manager and Linear's webhooks, as Settings sees them. Tokens are kept to be checked,
 * and each read of the tokens is kept with the version it named.
 */
/** When the version each write of fakeSettings' tokens was made over was made, as AWS dated it. */
const MADE_OVER = new Date(NOW - 10 * MINUTE).toISOString();

function fakeSettings() {
  const tokens = new Map<string, string>();
  const reads: TokenRead[] = [];
  let version = 0;
  const written = (): TokenWrite => ({
    version: { id: `ver-${++version}`, after: MADE_OVER },
    keys: [...tokens.keys()].sort(),
  });
  const state = {
    tokensError: null as Error | null,
    full: false,
    changedAt: "2026-11-20T10:00:00.000Z" as string | null,
    secretError: null as Error | null,
    hooks: [
      { url: "https://abc123xyz.lambda-url.us-east-1.on.aws/webhooks/linear", enabled: true, teamKey: "ENG", allPublicTeams: false },
    ] as LinearWebhook[],
    hooksError: null as Error | null,
  };
  const ofServer = (key: string, id: string) => key === id || key.startsWith(`${id}@`);
  const port: SettingsPort = {
    tokens: {
      keys: async (read = {}) => {
        reads.push(read);
        if (state.tokensError) throw state.tokensError;
        return [...tokens.keys()].sort();
      },
      set: async (id, key, token, read = {}) => {
        reads.push(read);
        if (state.tokensError) throw state.tokensError;
        if (state.full) throw new TokenSecretFull();
        for (const one of [...tokens.keys()]) if (ofServer(one, id)) tokens.delete(one);
        tokens.set(key, token);
        return written();
      },
      move: async (id, from, to, read = {}) => {
        reads.push(read);
        if (state.tokensError) throw state.tokensError;
        const token = tokens.get(from) ?? tokens.get(to);
        if (token === undefined) return null;
        for (const one of [...tokens.keys()]) if (ofServer(one, id)) tokens.delete(one);
        tokens.set(to, token);
        return written();
      },
      remove: async (id, read = {}) => {
        reads.push(read);
        if (state.tokensError) throw state.tokensError;
        const its = [...tokens.keys()].filter((one) => ofServer(one, id));
        if (its.length === 0) return null;
        for (const one of its) tokens.delete(one);
        return written();
      },
    },
    writes: null,
    workerSecret: async () => {
      if (state.secretError) throw state.secretError;
      return { createdAt: "2026-10-01T00:00:00.000Z", changedAt: state.changedAt };
    },
    linearWebhooks: async () => {
      if (state.hooksError) throw state.hooksError;
      return structuredClone(state.hooks);
    },
  };
  return { port, tokens, state, reads };
}

function ready(change: Partial<World> = {}, options: { bucket?: boolean; secret?: boolean } = {}) {
  const world = setup({ web: WEB_ON, ...change });
  const s3 = memoryObjects();
  const settings = fakeSettings();
  const bucket = options.bucket !== false;
  if (options.secret === false) settings.port.tokens = null;
  settings.port.writes = bucket ? s3.objects : null;
  world.deps.ui = {
    ...world.deps.ui,
    objects: bucket ? s3.objects : null,
    store: bucket ? configStore(s3.objects) : null,
    settings: settings.port,
  };
  return { ...world, s3, settings };
}

/** The key a server's token is kept under: its id and the origin it was saved for. */
const keyOf = (id: string, origin = "https://mcp.sentry.dev") => `${id}@${origin}`;

type Ready = ReturnType<typeof ready>;

const getTools = async ({ deps }: Ready) => {
  const response = await http(asApp("GET", "/api/settings/tools"), deps);
  expect(response.statusCode).toBe(200);
  return bodyOf<ToolsData>(response);
};

async function save(world: Ready, body: object) {
  const response = await http(asApp("POST", "/api/settings/tools", body), world.deps);
  return { status: response.statusCode, body: bodyOf(response) };
}

const sentry = (over: object = {}) => ({
  name: "Sentry",
  url: "https://mcp.sentry.dev/mcp",
  repos: [],
  access: "read",
  token: TOKEN,
  ...over,
});

async function added(world: Ready, over: object = {}): Promise<McpServer> {
  const saved = await save(world, sentry(over));
  expect(saved.status).toBe(200);
  return saved.body.server as McpServer;
}

async function startTest(world: Ready, id: string) {
  const response = await http(asApp("POST", `/api/settings/tools/${id}/test`, {}), world.deps);
  return { status: response.statusCode, body: bodyOf(response) };
}

async function getRunsAtOnce(world: Ready) {
  const response = await http(asApp("GET", "/api/settings/runs-at-once"), world.deps);
  return { status: response.statusCode, body: bodyOf(response) };
}

async function setRunsAtOnce(world: Ready, body: unknown) {
  const response = await http(asApp("POST", "/api/settings/runs-at-once", body), world.deps);
  return { status: response.statusCode, body: bodyOf(response) };
}

/** The worker of the last tool test started, calling the control function back. */
function testWorker(world: Ready) {
  const launch = world.launches.at(-1);
  if (!launch) throw new Error("no task was started");
  const token = launch.environment.AUTOPILOT_RUN_TOKEN ?? "";
  const call = async (route: string, body?: unknown) => {
    const response = await http(
      httpEvent("POST", route, body === undefined ? "" : JSON.stringify(body), {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      }),
      world.deps,
    );
    return { status: response.statusCode, body: bodyOf(response) };
  };
  return { launch, token, call };
}

const FOUR_TOOLS = [
  { name: "search_issues", readOnly: true },
  { name: "get_issue", readOnly: true },
  { name: "resolve_issue", readOnly: false },
  { name: "delete_project", readOnly: false },
];

/** A server, tested in a worker, that passed. */
async function passing(world: Ready, over: object = {}): Promise<McpServer> {
  const server = await added(world, over);
  expect((await startTest(world, server.id)).status).toBe(200);
  const worker = testWorker(world);
  expect((await worker.call("/runs/input")).status).toBe(200);
  expect((await worker.call("/runs/result", { ok: true, detail: "Connected headless.", tools: FOUR_TOOLS })).status).toBe(200);
  return server;
}

const issue = (key: string, description: string): OpenIssue =>
  ({
    id: `id-${key}`,
    identifier: key,
    title: `Ticket ${key}`,
    description,
    url: `https://linear.app/acme/issue/${key}`,
    priority: 2,
    updatedAt: new Date(NOW).toISOString(),
    labels: [],
  }) as unknown as OpenIssue;

describe("an MCP server's address", () => {
  it("is the server's own https address, and nothing a worker would reach inside the network", () => {
    expect(checkServerUrl("https://mcp.sentry.dev/mcp")).toBe("https://mcp.sentry.dev/mcp");
    expect(checkServerUrl(" https://mcp.figma.com/mcp#top ")).toBe("https://mcp.figma.com/mcp");
    for (const refused of [
      "http://mcp.sentry.dev/mcp",
      "https://user:pass@mcp.sentry.dev/mcp",
      "https://localhost/mcp",
      "https://127.0.0.1/mcp",
      "https://10.0.0.5/mcp",
      "https://[::1]/mcp",
      "https://metadata/mcp",
      "https://db.internal/mcp",
      "https://printer.local/mcp",
      "https://mcp.sentry.dev/mcp with space",
      `https://mcp.sentry.dev/${"a".repeat(500)}`,
      "stdio:npx some-server",
      42,
    ]) {
      expect(checkServerUrl(refused), String(refused)).toBeNull();
    }
  });

  it("gives each server an id of its own, and none Claude Code keeps for itself", () => {
    expect(newServerId("Sentry", [])).toBe("sentry");
    expect(newServerId("Sentry", ["sentry"])).toBe("sentry-2");
    expect(newServerId("Docs & Search!", [])).toBe("docs-search");
    expect(newServerId("Workspace", [])).toBe("workspace-2");
    expect(newServerId("IDE", [])).toBe("ide-2");
    // The worker's own server for a coding run's session: its ask and plan tools.
    expect(newServerId("Autopilot", [])).toBe("autopilot-2");
    expect(newServerId("✨✨", [])).toBe("server");
  });
});

describe("the MCP servers", () => {
  it("lists none at first, and suggests Figma for the tickets that link a design", async () => {
    const world = ready({
      open: [
        issue("ENG-501", "Design: https://www.figma.com/design/abc/Settings?node-id=1-2"),
        issue("ENG-502", "No design here."),
        issue("ENG-503", "See figma.com/file/xyz"),
      ],
    });
    const tools = await getTools(world);
    expect(tools).toEqual({
      servers: [],
      suggested: [
        {
          key: "figma",
          name: "Figma",
          url: "https://api.figma.com/",
          purpose: "designs for UI tickets",
          repos: ["mobile", "web"],
          waiting: 2,
        },
      ],
      repos: [
        { key: "backend", name: "api" },
        { key: "mobile", name: "app" },
        { key: "web", name: "site" },
      ],
      canSave: true,
      canKeepTokens: true,
      max: 20,
      generatedAt: new Date(NOW).toISOString(),
    });
  });

  it("says when the waiting tickets cannot be counted, and lists the rest", async () => {
    const world = ready({ openError: new Error("Linear is down") });
    const tools = await getTools(world);
    expect(tools.suggested[0]?.waiting).toBeNull();
    expect(noted(world.deps).join("\n")).toContain("Linear could not list the open tickets");
  });

  it("says what cannot be done yet without a bucket or a secret", async () => {
    const noBucket = ready({}, { bucket: false });
    expect(await getTools(noBucket)).toMatchObject({ servers: [], canSave: false });
    expect(await save(noBucket, sentry())).toEqual({
      status: 409,
      body: { error: "Autopilot has no bucket to keep the setting in yet" },
    });

    const noSecret = ready({}, { secret: false });
    expect(await getTools(noSecret)).toMatchObject({ canSave: true, canKeepTokens: false });
    expect(await save(noSecret, sentry())).toEqual({
      status: 409,
      body: { error: "Autopilot has no secret to keep tokens in yet" },
    });
    // Without a token it can be saved.
    expect((await save(noSecret, sentry({ token: undefined }))).status).toBe(200);
  });

  it("names AWS when the servers cannot be read", async () => {
    const world = ready();
    world.s3.failing.add("config/mcp.json");
    const response = await http(asApp("GET", "/api/settings/tools"), world.deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "AWS" });
  });
});

describe("saving a server", () => {
  it("keeps its token in Secrets Manager, and nowhere it could be read back", async () => {
    const world = ready();
    const saved = await save(world, sentry({ name: "  Sentry   errors ", repos: ["web", "backend"] }));
    expect(saved.status).toBe(200);
    expect(saved.body.server).toEqual({
      id: "sentry-errors",
      name: "Sentry errors",
      url: "https://mcp.sentry.dev/mcp",
      repos: ["backend", "web"],
      access: "read",
      hasToken: true,
      test: null,
      inRuns: false,
      runs: null,
      changedBy: "octo-cat",
      changedAt: new Date(NOW).toISOString(),
    });
    expect(Object.fromEntries(world.settings.tokens)).toEqual({ [keyOf("sentry-errors")]: TOKEN });
    const document = world.s3.kept.get("config/mcp.json");
    expect(JSON.stringify(document)).not.toContain(TOKEN);
    expect(document).toMatchObject({ v: 1, servers: [{ id: "sentry-errors", token: true }] });
    expect(JSON.stringify(await getTools(world))).not.toContain(TOKEN);
    expect(noted(world.deps).join("\n")).not.toContain(TOKEN);
  });

  it("refuses what it cannot keep, in words the screen knows", async () => {
    const world = ready();
    const refusals: [object, string][] = [
      [sentry({ url: "http://mcp.sentry.dev/mcp" }), "the address must be the server's https address"],
      [sentry({ url: "https://169.254.169.254/latest" }), "the address must be the server's https address"],
      [sentry({ name: "" }), "give the server a name of up to 40 characters"],
      [sentry({ name: "x".repeat(41) }), "give the server a name of up to 40 characters"],
      [sentry({ name: "a\u0007b" }), "give the server a name"],
      [sentry({ repos: ["infra"] }), "the repositories must be ones Autopilot works on"],
      [sentry({ repos: ["web", "web"] }), "the repositories must be ones Autopilot works on"],
      [sentry({ access: "admin" }), "say read or write"],
      [sentry({ token: "Bearer abc" }), "the token must be printable characters without spaces"],
      [sentry({ token: "seven77" }), "the token must be at least 8 characters"],
      [sentry({ dropToken: true }), "give a token or drop it, not both"],
      [sentry({ id: "../etc" }), "no server has that id"],
    ];
    for (const [body, error] of refusals) {
      expect(await save(world, body), JSON.stringify(body)).toEqual({ status: 400, body: { error } });
    }
    expect(world.s3.kept.get("config/mcp.json")).toBeUndefined();
    expect(world.settings.tokens.size).toBe(0);
    // Eight characters will do.
    expect((await save(world, sentry({ token: "eight888" }))).status).toBe(200);
  });

  it("keeps as many servers as there can be, and no more", async () => {
    const world = ready();
    for (let n = 0; n < 20; n++) await added(world, { name: `Server ${n}`, token: undefined });
    expect(await save(world, sentry())).toEqual({
      status: 409,
      body: { error: "there are as many servers as there can be" },
    });
    expect(world.settings.tokens.size).toBe(0);
  });

  it("says when the token does not fit beside the others", async () => {
    const world = ready();
    world.settings.state.full = true;
    expect(await save(world, sentry())).toEqual({ status: 409, body: { error: "the token does not fit" } });
    expect(world.s3.kept.get("config/mcp.json")).toBeUndefined();
  });

  it("names AWS when the token cannot be kept, and saves no server that would lack it", async () => {
    const world = ready();
    world.settings.state.tokensError = new Error("AccessDeniedException");
    expect(await save(world, sentry())).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect(world.s3.kept.get("config/mcp.json")).toBeUndefined();
  });

  it("keeps a passed test through a change of name, repos or access", async () => {
    const world = ready();
    const server = await passing(world);
    const changed = await save(world, sentry({ id: server.id, name: "Sentry (prod)", repos: ["web"], token: undefined }));
    expect(changed.status).toBe(200);
    expect(changed.body.server).toMatchObject({ id: server.id, name: "Sentry (prod)", repos: ["web"], hasToken: true });
    expect(changed.body.server.test).toMatchObject({ state: "passed" });
    expect(changed.body.server.inRuns).toBe(true);
    expect(world.settings.tokens.get(keyOf(server.id))).toBe(TOKEN);
  });

  it("asks for a new test when the address or the token changes", async () => {
    const world = ready();
    const server = await passing(world);
    const path = await save(world, sentry({ id: server.id, url: "https://mcp.sentry.dev/mcp/v2", token: undefined }));
    expect(path.body.server).toMatchObject({ test: null, inRuns: false, hasToken: true });

    const other = await passing(world, { name: "Docs", url: "https://docs.example.com/mcp" });
    const token = await save(world, sentry({ id: other.id, name: "Docs", url: "https://docs.example.com/mcp", token: "new-token-123" }));
    expect(token.body.server).toMatchObject({ test: null, inRuns: false });
    expect(world.settings.tokens.get(keyOf(other.id, "https://docs.example.com"))).toBe("new-token-123");
  });

  it("never sends a kept token to a new host: the token is forgotten", async () => {
    const world = ready();
    const server = await added(world);
    const moved = await save(world, sentry({ id: server.id, url: "https://elsewhere.example.com/mcp", token: undefined }));
    expect(moved.body.server).toMatchObject({ url: "https://elsewhere.example.com/mcp", hasToken: false });
    expect(world.settings.tokens.size).toBe(0);
    // Once it passes there, runs are told it needs no token: none is sent to the new host.
    await startTest(world, server.id);
    await testWorker(world).call("/runs/result", { ok: true, detail: "Connected headless.", tools: FOUR_TOOLS });
    expect(await toolsForRepo(world.deps, "acme/site")).toEqual([
      { id: server.id, url: "https://elsewhere.example.com/mcp", access: "read", tokenKey: null },
    ]);
  });

  it("keeps a new host's token under the new host only", async () => {
    const world = ready();
    const server = await added(world);
    const moved = await save(world, sentry({ id: server.id, url: "https://elsewhere.example.com/mcp", token: "other-host-token" }));
    expect(moved.body.server).toMatchObject({ hasToken: true });
    expect(Object.fromEntries(world.settings.tokens)).toEqual({
      [keyOf(server.id, "https://elsewhere.example.com")]: "other-host-token",
    });
  });

  it("forgets a token when asked", async () => {
    const world = ready();
    const server = await added(world);
    const dropped = await save(world, sentry({ id: server.id, token: undefined, dropToken: true }));
    expect(dropped.body.server.hasToken).toBe(false);
    expect(world.settings.tokens.size).toBe(0);
  });

  it("does not show a token the secret no longer holds, or holds for another address", async () => {
    const world = ready();
    const server = await added(world);
    world.settings.tokens.delete(keyOf(server.id));
    expect((await getTools(world)).servers[0]?.hasToken).toBe(false);
    world.settings.tokens.set(keyOf(server.id, "https://elsewhere.example.com"), TOKEN);
    expect((await getTools(world)).servers[0]?.hasToken).toBe(false);
  });

  it("says a token is unknown when Secrets Manager cannot be read, never what the saved server says", async () => {
    const world = ready();
    await added(world);
    await added(world, { name: "Docs", url: "https://docs.example.com/mcp", token: undefined });
    world.settings.state.tokensError = new Error("AccessDeniedException");
    const [kept, none] = (await getTools(world)).servers;
    expect(kept?.hasToken).toBeNull();
    // Saved without one: no run is told to send one, whatever the secret holds.
    expect(none?.hasToken).toBe(false);
    expect(noted(world.deps).join("\n")).toContain("the token secret could not be read");
  });

  it("leaves no token a worker would send to another host when a save stops halfway", async () => {
    const world = ready();
    const server = await passing(world);
    world.s3.refusingWrites.add("config/mcp.json");
    const moved = await save(world, sentry({ id: server.id, url: "https://elsewhere.example.com/mcp", token: "other-host-token" }));
    expect(moved.status).toBe(502);
    world.s3.refusingWrites.clear();
    // The secret holds the new token for the new host alone. The saved server still names the
    // old host, so a run is told the old host's key, which the secret no longer has: the
    // worker leaves the server out, and the new token goes nowhere.
    expect(Object.fromEntries(world.settings.tokens)).toEqual({
      [keyOf(server.id, "https://elsewhere.example.com")]: "other-host-token",
    });
    const [tool] = await toolsForRepo(world.deps, "acme/site");
    expect(tool).toEqual({ id: server.id, url: "https://mcp.sentry.dev/mcp", access: "read", tokenKey: keyOf(server.id) });
    expect(world.settings.tokens.has(keyOf(server.id))).toBe(false);
    expect((await getTools(world)).servers[0]?.hasToken).toBe(false);
  });

  it("changes only a server there is", async () => {
    const world = ready();
    expect(await save(world, sentry({ id: "nothing-here" }))).toEqual({ status: 404, body: { error: "no such server" } });
  });
});

describe("testing a server in a worker", () => {
  it("starts a tool test task, and shows it running", async () => {
    const world = ready();
    const server = await added(world);
    const started = await startTest(world, server.id);
    expect(started.status).toBe(200);
    expect(started.body.runId).toMatch(/^[0-9a-f]{12}$/);
    const { launch } = testWorker(world);
    expect(launch).toMatchObject({ task: "mcp-test" });
    expect(launch.environment).toMatchObject({ AUTOPILOT_TASK_KIND: "mcp-test", AUTOPILOT_RUN_ID: started.body.runId });
    // The worker has the server's token from its task definition, not from the launch.
    expect(JSON.stringify(launch)).not.toContain(TOKEN);
    expect(world.s3.kept.get(`config/mcp-tests/${server.id}.json`)).toMatchObject({
      testing: { runId: started.body.runId, by: "octo-cat", taskArn: taskArn(1) },
    });
    const shown = (await getTools(world)).servers[0];
    expect(shown?.test).toEqual({ state: "running", runId: started.body.runId, at: new Date(NOW).toISOString(), detail: "" });
    expect(await startTest(world, server.id)).toEqual({ status: 409, body: { error: "the server is being tested" } });
  });

  it("starts nothing when every agent slot is in use, and leaves no test behind", async () => {
    const world = ready({ running: 2 });
    expect((await setRunsAtOnce(world, { limit: 2 })).status).toBe(200);
    const server = await added(world);
    expect(await startTest(world, server.id)).toEqual({ status: 409, body: { error: "every agent slot is in use" } });
    expect(world.launches).toEqual([]);
    expect((await getTools(world)).servers[0]?.test).toBeNull();
  });

  it("starts a test however many run, when nothing limits how many go at once", async () => {
    const world = ready({ running: 40 });
    const server = await added(world);
    expect((await startTest(world, server.id)).status).toBe(200);
    expect(world.launches).toHaveLength(1);
  });

  it("names AWS when ECS refuses, and leaves no test behind", async () => {
    const world = ready({ launchError: new Error("ECS is down") });
    const server = await added(world);
    expect(await startTest(world, server.id)).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect((await getTools(world)).servers[0]?.test).toBeNull();
  });

  it("starts one test of two started at once", async () => {
    const world = ready();
    const server = await added(world);
    // Another click's test is recorded after this one read the record, before it writes its own.
    world.s3.hooks.afterGet = (key) => {
      if (key !== `config/mcp-tests/${server.id}.json`) return;
      world.s3.hooks.afterGet = undefined;
      void world.s3.objects.putJson(key, { v: 1 });
    };
    expect(await startTest(world, server.id)).toEqual({ status: 409, body: { error: "the server is being tested" } });
    expect(world.launches).toHaveLength(0);
    // Then it starts.
    expect((await startTest(world, server.id)).status).toBe(200);
    expect(world.launches).toHaveLength(1);
  });

  it("keeps a newer test's record from the report of the test it replaced", async () => {
    const world = ready();
    const server = await added(world);
    await startTest(world, server.id);
    const first = testWorker(world);
    const key = `config/mcp-tests/${server.id}.json`;
    // A newer test takes the record after the first one's report checked it, before it is written.
    world.s3.hooks.afterGet = (read) => {
      if (read !== key) return;
      world.s3.hooks.afterGet = undefined;
      const record = structuredClone(world.s3.kept.get(key)) as { testing: Record<string, unknown> };
      void world.s3.objects.putJson(key, { v: 1, testing: { ...record.testing, runId: "a1b2c3d4e5f6" } });
    };
    expect(await first.call("/runs/result", { ok: true, detail: "Connected headless.", tools: FOUR_TOOLS })).toEqual({
      status: 409,
      body: { error: "another test took this one's place" },
    });
    expect(world.s3.kept.get(key)).toMatchObject({ testing: { runId: "a1b2c3d4e5f6" } });
    expect(world.s3.kept.get(key)).not.toHaveProperty("last");
  });

  it("answers a report as a failure to try again when its record keeps changing, still its own", async () => {
    const world = ready();
    const server = await added(world);
    await startTest(world, server.id);
    const worker = testWorker(world);
    const key = `config/mcp-tests/${server.id}.json`;
    // Each read is followed by another write of the same record: every conditional write misses.
    world.s3.hooks.afterGet = (read) => {
      if (read === key) void world.s3.objects.putJson(key, structuredClone(world.s3.kept.get(key)));
    };
    const report = { ok: true, detail: "Connected headless.", tools: FOUR_TOOLS };
    expect(await worker.call("/runs/result", report)).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    // The worker tries again, and then it is recorded.
    world.s3.hooks.afterGet = undefined;
    expect((await worker.call("/runs/result", report)).status).toBe(200);
    expect(world.s3.kept.get(key)).toMatchObject({ last: { ok: true } });
  });

  it("keeps a report that came before the task's address was written", async () => {
    const world = ready();
    const server = await added(world);
    const key = `config/mcp-tests/${server.id}.json`;
    // The record is read to be claimed, then again for the task's address: the report lands in between.
    let reads = 0;
    world.s3.hooks.afterGet = (read) => {
      if (read !== key || ++reads !== 2) return;
      world.s3.hooks.afterGet = undefined;
      const record = structuredClone(world.s3.kept.get(key)) as { testing: { runId: string; rev: string } };
      const { runId, rev } = record.testing;
      const last = { runId, rev, at: new Date(NOW).toISOString(), ok: true, detail: "Connected headless.", total: 0, tools: [] };
      void world.s3.objects.putJson(key, { v: 1, last });
    };
    expect((await startTest(world, server.id)).status).toBe(200);
    expect(world.s3.kept.get(key)).toMatchObject({ last: { ok: true } });
    expect(world.s3.kept.get(key)).not.toHaveProperty("testing");
  });

  it("puts back only its own record when its task does not start", async () => {
    const world = ready({ launchError: new Error("ECS is down") });
    const server = await added(world);
    const key = `config/mcp-tests/${server.id}.json`;
    // A newer test takes the record while this one's task is being started.
    world.s3.hooks.afterPut = (entry) => {
      if (entry.key !== key || !entry.ok) return;
      world.s3.hooks.afterPut = undefined;
      const record = structuredClone(world.s3.kept.get(key)) as { testing: Record<string, unknown> };
      void world.s3.objects.putJson(key, { v: 1, testing: { ...record.testing, runId: "a1b2c3d4e5f6" } });
    };
    expect((await startTest(world, server.id)).status).toBe(502);
    expect(world.s3.kept.get(key)).toMatchObject({ testing: { runId: "a1b2c3d4e5f6" } });
  });

  it("tests only a server there is", async () => {
    const world = ready();
    expect(await startTest(world, "nothing-here")).toEqual({ status: 404, body: { error: "no such server" } });
  });

  it("gives Figma's test a design an open ticket links, one that names a node first", async () => {
    const world = ready({
      open: [
        issue("ENG-601", "No design here."),
        issue("ENG-602", "The whole file: https://www.figma.com/design/AbCdEfGhIjKlMnOp/App."),
        issue("ENG-603", "See [the screen](https://www.figma.com/design/AbCdEfGhIjKlMnOp/App?node-id=12-34&t=x1)."),
      ],
    });
    const figma = await added(world, { name: "Figma", url: "https://api.figma.com/" });
    await startTest(world, figma.id);
    expect(await testWorker(world).call("/runs/input")).toEqual({
      status: 200,
      body: {
        repositories: TEST_REPOS,
        server: { id: "figma", name: "Figma", url: "https://api.figma.com/", access: "read", tokenKey: "figma@https://api.figma.com" },
        design: { url: "https://www.figma.com/design/AbCdEfGhIjKlMnOp/App?node-id=12-34&t=x1", ticket: "ENG-603" },
      },
    });
  });

  it("gives Figma's test the first design when none names a node, and none when no ticket links one", async () => {
    const linked = ready({ open: [issue("ENG-602", "The whole file: https://www.figma.com/design/AbCdEfGhIjKlMnOp/App.")] });
    await startTest(linked, (await added(linked, { name: "Figma", url: "https://api.figma.com/" })).id);
    expect((await testWorker(linked).call("/runs/input")).body.design).toEqual({
      url: "https://www.figma.com/design/AbCdEfGhIjKlMnOp/App",
      ticket: "ENG-602",
    });

    const none = ready({ open: [issue("ENG-601", "No design here.")] });
    await startTest(none, (await added(none, { name: "Figma", url: "https://api.figma.com/" })).id);
    expect((await testWorker(none).call("/runs/input")).body).not.toHaveProperty("design");

    // Only Figma's test is given one.
    const other = ready({ open: [issue("ENG-603", "https://www.figma.com/design/AbCdEfGhIjKlMnOp/App?node-id=1-2")] });
    await startTest(other, (await added(other)).id);
    expect((await testWorker(other).call("/runs/input")).body).not.toHaveProperty("design");
  });

  it("tells the worker which server, never its token, and records what it found", async () => {
    const world = ready();
    const server = await added(world);
    await startTest(world, server.id);
    const worker = testWorker(world);
    expect(await worker.call("/runs/input")).toEqual({
      status: 200,
      body: {
        repositories: TEST_REPOS,
        server: { id: server.id, name: "Sentry", url: "https://mcp.sentry.dev/mcp", access: "read", tokenKey: keyOf(server.id) },
      },
    });
    expect(await worker.call("/runs/token")).toMatchObject({ status: 403 });
    expect(await worker.call("/runs/upload")).toMatchObject({ status: 404 });
    expect(await worker.call("/runs/result", { ok: "yes" })).toEqual({ status: 400, body: { error: "the report is not one" } });
    expect(await worker.call("/runs/result", { ok: true, detail: "Connected headless.", tools: FOUR_TOOLS })).toEqual({
      status: 200,
      body: { ok: true },
    });
    const shown = (await getTools(world)).servers[0];
    expect(shown).toMatchObject({
      inRuns: true,
      test: {
        state: "passed",
        detail: "Connected headless.",
        tools: { total: 4, allowed: ["search_issues", "get_issue"] },
      },
    });
  });

  it("gives a read and write server every tool, and a read-only one with none marked nothing", async () => {
    const world = ready();
    await passing(world, { name: "Writer", access: "write" });
    const lone = await added(world, { name: "Unmarked" });
    await startTest(world, lone.id);
    await testWorker(world).call("/runs/result", {
      ok: true,
      detail: "Connected headless.",
      tools: [{ name: "do_things", readOnly: false }],
    });
    const [writer, unmarked] = (await getTools(world)).servers;
    expect(writer).toMatchObject({ inRuns: true, test: { tools: { total: 4, allowed: FOUR_TOOLS.map((tool) => tool.name) } } });
    expect(unmarked).toMatchObject({ inRuns: false, test: { state: "passed", tools: { total: 1, allowed: [] } } });
  });

  it("records a failure, cleaned of anything shaped like a credential", async () => {
    const world = ready();
    const server = await added(world);
    await startTest(world, server.id);
    await testWorker(world).call("/runs/result", {
      ok: false,
      detail: "The server refused the token (401). ghp_0123456789abcdefghij0123456789abcdef",
      tools: [],
    });
    const shown = (await getTools(world)).servers[0];
    expect(shown?.test?.state).toBe("failed");
    expect(shown?.test?.detail).toContain("The server refused the token (401).");
    expect(shown?.test?.detail).not.toContain("ghp_0123456789");
    expect(shown?.inRuns).toBe(false);
  });

  it("refuses a test that a newer one replaced, or whose server changed or went", async () => {
    const world = ready();
    const server = await added(world);
    await startTest(world, server.id);
    const first = testWorker(world);
    // The test is lost, and a person starts another.
    world.deps.now = () => NOW + 13 * MINUTE;
    await startTest(world, server.id);
    expect(await first.call("/runs/input")).toEqual({ status: 409, body: { error: "another test took this one's place" } });

    const second = testWorker(world);
    await save(world, sentry({ id: server.id, url: "https://mcp.sentry.dev/v2", token: undefined }));
    expect(await second.call("/runs/input")).toEqual({
      status: 409,
      body: { error: "the server changed since the test started" },
    });
    // What it reports anyway counts for the setup it tried, which is no longer the server's.
    await second.call("/runs/result", { ok: true, detail: "Connected headless.", tools: FOUR_TOOLS });
    expect((await getTools(world)).servers[0]).toMatchObject({ test: null, inRuns: false });

    await http(asApp("POST", `/api/settings/tools/${server.id}/remove`, {}), world.deps);
    expect(await second.call("/runs/input")).toEqual({ status: 404, body: { error: "the server was removed" } });
  });

  it("calls a test lost when its worker never reports, or when ECS says it stopped", async () => {
    const world = ready();
    const server = await added(world);
    await startTest(world, server.id);
    world.deps.now = () => NOW + 12 * MINUTE;
    expect((await getTools(world)).servers[0]?.test).toMatchObject({
      state: "lost",
      detail: "The worker ended without reporting back.",
    });

    const other = ready();
    const another = await added(other);
    await startTest(other, another.id);
    other.deps.now = () => NOW + MINUTE;
    other.world.taskState = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    expect((await getTools(other)).servers[0]?.test).toMatchObject({
      state: "lost",
      detail: "The worker stopped without reporting back: Essential container in task exited",
    });
    // The sidebar's mark asks ECS nothing: it sees the test lost once it is late.
    expect(await settingsNeedAttention(other.deps)).toBe(false);
    other.deps.now = () => NOW + 12 * MINUTE;
    expect(await settingsNeedAttention(other.deps)).toBe(true);
  });
});

/**
 * Settings on Autopilot's own ObjectStore, over an S3 that keeps an ETag for each object.
 * `lost` names conditional writes, as the key and the how-manieth write to it: each lands,
 * but its answer is lost, and S3 turns down the SDK's resend of it (412), as it would.
 */
function readyOnS3(lost: string[]) {
  const world = ready();
  const objects = new Map<string, { text: string; etag: string }>();
  const counts = new Map<string, number>();
  let version = 0;
  const failed = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, string | undefined> }) => {
      const { Key = "", Body, IfMatch, IfNoneMatch } = command.input;
      const kept = objects.get(Key);
      if (command.constructor.name === "GetObjectCommand") {
        if (!kept) throw failed("NoSuchKey", 404);
        return { ContentLength: kept.text.length, ETag: kept.etag, Body: { transformToString: async () => kept.text } };
      }
      if (command.constructor.name !== "PutObjectCommand") throw new Error(`unexpected ${command.constructor.name}`);
      if (IfNoneMatch === "*" && kept) throw failed("PreconditionFailed", 412);
      if (IfMatch !== undefined && !kept) throw failed("NoSuchKey", 404);
      if (IfMatch !== undefined && kept?.etag !== IfMatch) throw failed("PreconditionFailed", 412);
      const etag = `"v${++version}"`;
      objects.set(Key, { text: String(Body), etag });
      if (IfMatch === undefined && IfNoneMatch === undefined) return { ETag: etag };
      const nth = (counts.get(Key) ?? 0) + 1;
      counts.set(Key, nth);
      if (lost.includes(`${Key} #${nth}`)) throw failed("PreconditionFailed", 412);
      return { ETag: etag };
    },
  };
  const store = new ObjectStore("autopilot-bucket", client as unknown as ConstructorParameters<typeof ObjectStore>[1]);
  world.settings.port.writes = store;
  world.deps.ui = { ...world.deps.ui, objects: store, store: configStore(store) };
  const lock = () => JSON.parse(objects.get(LOCK_KEY)?.text ?? "null") as { owner: string | null } | null;
  return { world, lock };
}

describe("a write whose answer was lost", () => {
  it("counts as done when what S3 holds is what was written: the save answers so, once, and lets the lease go", async () => {
    for (const lost of [`${LOCK_KEY} #1`, `${LOCK_KEY} #2`, `${SERVERS_KEY} #1`, `${LOCK_KEY} #3`]) {
      // The lease taken, the token secret's version noted, the servers written, the lease let go.
      const { world, lock } = readyOnS3([lost]);
      const saved = await save(world, sentry());
      expect(saved.status, lost).toBe(200);
      expect((await getTools(world)).servers.map((one) => one.name), lost).toEqual(["Sentry"]);
      expect(lock()?.owner, lost).toBeNull();
      // The next change takes the lease at once.
      expect((await save(world, sentry({ name: "Sentry again" }))).status, lost).toBe(200);
      expect((await getTools(world)).servers, lost).toHaveLength(2);
    }
  });
});

describe("two changes at once", () => {
  const lock = (owner: string | null, until: number) => ({ v: 1, owner, until: new Date(until).toISOString() });

  it("are made one after the other: no token or server is lost, and none is paired with another host", async () => {
    const world = ready();
    const order: string[] = [];
    const tokens = world.settings.port.tokens!;
    const set = tokens.set.bind(tokens);
    // The first save to reach its token waits there until the other has found the lease held.
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    let first = true;
    tokens.set = async (id, key, token, read) => {
      if (first) {
        first = false;
        await held;
      }
      order.push(`token ${id}`);
      return await set(id, key, token, read);
    };
    const putJsonIf = world.s3.objects.putJsonIf.bind(world.s3.objects);
    world.s3.objects.putJsonIf = async (key, value, condition, options) => {
      if (key === "config/mcp.json") order.push(`servers ${(value as { servers: { id: string }[] }).servers.map((one) => one.id).join(",")}`);
      return await putJsonIf(key, value, condition, options);
    };
    let waits = 0;
    world.deps.sleep = async () => {
      waits++;
      letGo();
    };

    const [alpha, beta] = await Promise.all([
      save(world, sentry({ name: "Alpha", url: "https://alpha.example.com/mcp", token: "alpha-token-1" })),
      save(world, sentry({ name: "Beta", url: "https://beta.example.com/mcp", token: "beta-token-22" })),
    ]);
    expect([alpha.status, beta.status]).toEqual([200, 200]);
    expect(waits).toBeGreaterThan(0);
    expect(order).toEqual(["token alpha", "servers alpha", "token beta", "servers alpha,beta"]);
    expect(Object.fromEntries(world.settings.tokens)).toEqual({
      [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1",
      [keyOf("beta", "https://beta.example.com")]: "beta-token-22",
    });
    expect((await getTools(world)).servers.map((one) => [one.id, one.url, one.hasToken])).toEqual([
      ["alpha", "https://alpha.example.com/mcp", true],
      ["beta", "https://beta.example.com/mcp", true],
    ]);
  });

  it("hold a lease in the bucket, taken and let go only with S3's conditions, never deleted", async () => {
    const world = ready();
    const writes = () => world.s3.conditional.map(({ key, condition, ok }) => [key.replace("config/", ""), condition, ok]);
    await added(world);
    // Taken by creating it; the token secret's new version noted at once; the servers written
    // as a new document; let go over the lease's own version.
    expect(writes()).toEqual([
      ["mcp.lock", "if-none-match *", true],
      ["mcp.lock", 'if-match "v1"', true],
      ["mcp.json", "if-none-match *", true],
      ["mcp.lock", 'if-match "v2"', true],
    ]);
    const at = new Date(NOW).toISOString();
    expect(world.s3.kept.get(LOCK_KEY)).toEqual({
      v: 1,
      owner: null,
      until: null,
      secret: { id: "ver-1", after: MADE_OVER },
      letGoAt: at,
    });
    // The next change finds the lease let go, takes it over that version, reads the token
    // secret as of the version the lock names, and writes the servers over the version it read.
    world.s3.conditional.length = 0;
    world.settings.reads.length = 0;
    await added(world, { name: "Docs", url: "https://docs.example.com/mcp" });
    expect(writes()).toEqual([
      ["mcp.lock", 'if-match "v4"', true],
      ["mcp.lock", 'if-match "v5"', true],
      ["mcp.json", 'if-match "v3"', true],
      ["mcp.lock", 'if-match "v6"', true],
    ]);
    expect(world.settings.reads[0]?.from).toEqual({ id: "ver-1", after: MADE_OVER });
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ owner: null, secret: { id: "ver-2" } });
  });

  it("give every request to AWS under the lease a signal that stops it in time", async () => {
    const world = ready();
    await added(world);
    const lease = (key: string, op: "get" | "put") =>
      world.s3.signals.filter((one) => one.key === key && one.op === op).map((one) => one.signal instanceof AbortSignal);
    // The servers' read and write, and the lock's writes. Taking the lease asks nothing yet.
    expect(lease("config/mcp.json", "get")).toEqual([true]);
    expect(lease("config/mcp.json", "put")).toEqual([true]);
    expect(lease(LOCK_KEY, "put")).toEqual([false, true, true]);
    expect(world.settings.reads.map((read) => read.signal instanceof AbortSignal)).toEqual([true]);
  });

  it("wait while another copy holds the lease, and change nothing when it is not let go", async () => {
    const world = ready();
    const server = await added(world);
    const letGo = await world.s3.objects.getJsonTagged(LOCK_KEY);
    await world.s3.objects.putJsonIf(LOCK_KEY, lock("another-copy", NOW + MINUTE), { ifMatch: letGo!.etag });
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ owner: "another-copy" });
    let waits = 0;
    world.deps.sleep = async () => void waits++;
    expect(await save(world, sentry({ name: "Docs", url: "https://docs.example.com/mcp" }))).toEqual({
      status: 409,
      body: { error: BUSY },
    });
    expect(waits).toBe(24);
    const removal = await http(asApp("POST", `/api/settings/tools/${server.id}/remove`, {}), world.deps);
    expect(removal.statusCode).toBe(409);
    expect((await getTools(world)).servers.map((one) => one.id)).toEqual([server.id]);
    expect([...world.settings.tokens.keys()]).toEqual([keyOf(server.id)]);
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ owner: "another-copy" });
  });

  it("take over a lease whose holder ran out of time, with the token secret's version it noted", async () => {
    const world = ready();
    const version = { id: "ver-77", after: new Date(NOW - MINUTE).toISOString() };
    await world.s3.objects.putJsonIf(LOCK_KEY, { ...lock("a-copy-that-stopped", NOW - 1), secret: version }, { ifNoneMatch: "*" });
    expect((await save(world, sentry())).status).toBe(200);
    expect(world.settings.reads[0]?.from).toEqual(version);
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ owner: null, secret: { id: "ver-1" } });
  });

  it("stop before the server is written when the lease ran short, and still note the token secret's version", async () => {
    const world = ready();
    const tokens = world.settings.port.tokens!;
    const set = tokens.set.bind(tokens);
    tokens.set = async (id, key, token, read) => {
      const written = await set(id, key, token, read);
      world.deps.now = () => NOW + 25_000;
      return written;
    };
    expect(await save(world, sentry())).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect(world.s3.kept.get("config/mcp.json")).toBeUndefined();
    expect(noted(world.deps).join("\n")).toContain("took too long");
    // The version was written, so the next holder reads it.
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ owner: null, secret: { id: "ver-1" } });
  });

  it("stop a request to AWS a margin before the lease ends, and write nothing after it", async () => {
    const world = ready();
    // Once the lease is taken, its clock runs on until 30 ms are left before the margin.
    let taken = false;
    world.s3.hooks.afterPut = ({ key, ok }) => {
      if (key !== LOCK_KEY || !ok || taken) return;
      taken = true;
      world.deps.now = () => NOW + LEASE_MS - MARGIN_MS - 30;
    };
    // Secrets Manager does not answer: the request hangs until it is stopped.
    let stopped: AbortSignal | undefined;
    world.settings.port.tokens!.set = async (_id, _key, _token, read) => {
      stopped = read?.signal;
      return await new Promise<never>((_resolve, reject) => read?.signal?.addEventListener("abort", () => reject(read.signal?.reason)));
    };
    expect(await save(world, sentry())).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect(stopped?.aborted).toBe(true);
    expect(world.s3.kept.get("config/mcp.json")).toBeUndefined();
    expect(noted(world.deps).join("\n")).toContain("took too long");
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ owner: null, secret: null });
  });

  it("start nothing more once the clock reads the margin itself", async () => {
    const lease = { owner: "a", etag: '"v1"', until: NOW + LEASE_MS, secret: null };
    const at = (ms: number) => ({ now: () => ms });
    const cutoff = lease.until - MARGIN_MS;
    expect(() => checkLease(at(cutoff - 1), lease)).not.toThrow();
    expect(leaseSignal(at(cutoff - 1), lease).aborted).toBe(false);
    expect(() => checkLease(at(cutoff), lease)).toThrow(LeaseLost);
    // Stopped already, not a timer of 0 that lets a request start first.
    expect(leaseSignal(at(cutoff), lease).aborted).toBe(true);
    expect(leaseSignal(at(cutoff + 1), lease).aborted).toBe(true);

    // A save whose clock reads exactly the margin once it holds the lease writes nothing.
    const world = ready();
    let taken = false;
    world.s3.hooks.afterPut = ({ key, ok }) => {
      if (key !== LOCK_KEY || !ok || taken) return;
      taken = true;
      world.deps.now = () => NOW + LEASE_MS - MARGIN_MS;
    };
    let started = false;
    world.settings.port.tokens!.set = async () => {
      started = true;
      throw new Error("not to be asked");
    };
    expect(await save(world, sentry())).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect(started).toBe(false);
    expect(world.s3.kept.get("config/mcp.json")).toBeUndefined();
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ owner: null });
  });

  it("write the servers only over the version read, and say so when another writer changed them", async () => {
    const world = ready();
    await added(world);
    // A copy whose lease ran out writes the servers between this change's read and its write.
    let once = true;
    world.s3.hooks.afterGet = (key) => {
      if (key !== "config/mcp.json" || !once) return;
      once = false;
      void world.s3.objects.putJson("config/mcp.json", { v: 1, servers: [] });
    };
    expect(await save(world, sentry({ name: "Docs", url: "https://docs.example.com/mcp", token: undefined }))).toEqual({
      status: 409,
      body: { error: BUSY },
    });
    expect(world.s3.kept.get("config/mcp.json")).toEqual({ v: 1, servers: [] });
    expect(noted(world.deps).join("\n")).toContain("changed by another writer");
  });
});

describe("removing a server", () => {
  it("deletes its token first, then the server", async () => {
    const world = ready();
    const server = await added(world);
    const response = await http(asApp("POST", `/api/settings/tools/${server.id}/remove`, {}), world.deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ removed: server.id });
    expect(world.settings.tokens.size).toBe(0);
    expect((await getTools(world)).servers).toEqual([]);
  });

  it("keeps the server when its token cannot be deleted", async () => {
    const world = ready();
    const server = await added(world);
    world.settings.state.tokensError = new Error("AccessDeniedException");
    const response = await http(asApp("POST", `/api/settings/tools/${server.id}/remove`, {}), world.deps);
    expect(response.statusCode).toBe(502);
    world.settings.state.tokensError = null;
    expect((await getTools(world)).servers).toHaveLength(1);
  });

  it("removes only a server there is", async () => {
    const world = ready();
    const response = await http(asApp("POST", "/api/settings/tools/nothing-here/remove", {}), world.deps);
    expect(response.statusCode).toBe(404);
  });
});

describe("runs at once", () => {
  const KEY = "config/runs-at-once.json";
  const at = new Date(NOW).toISOString();

  it("is no limit until a person sets one, and keeps who set it and when", async () => {
    const world = ready();
    expect(await getRunsAtOnce(world)).toEqual({
      status: 200,
      body: { limit: null, changedBy: null, changedAt: null, canSave: true, generatedAt: at },
    });

    expect(await setRunsAtOnce(world, { limit: 3 })).toEqual({
      status: 200,
      body: { limit: 3, changedBy: "octo-cat", changedAt: at, canSave: true, generatedAt: at },
    });
    expect(world.s3.kept.get(KEY)).toEqual({ v: 1, limit: 3, by: "octo-cat", at });
    expect((await getRunsAtOnce(world)).body).toMatchObject({ limit: 3, changedBy: "octo-cat", changedAt: at });

    // Null lifts it again.
    expect((await setRunsAtOnce(world, { limit: null })).body).toMatchObject({ limit: null, changedBy: "octo-cat" });
    expect(world.s3.kept.get(KEY)).toEqual({ v: 1, limit: null, by: "octo-cat", at });
    expect(noted(world.deps)).toEqual(
      expect.arrayContaining([
        "POST /api/settings/runs-at-once | octo-cat set runs at once to 3",
        "POST /api/settings/runs-at-once | octo-cat set runs at once to no limit",
      ]),
    );
  });

  it("takes a whole number from 1 to the most there may be, or null, and nothing else", async () => {
    const world = ready();
    for (const body of [{}, { limit: 0 }, { limit: -1 }, { limit: RUNS_AT_ONCE_MAX + 1 }, { limit: 2.5 }, { limit: "3" }, [3], "3"]) {
      expect(await setRunsAtOnce(world, body)).toEqual({ status: 400, body: { error: LIMIT_WRONG } });
    }
    expect(world.s3.kept.has(KEY)).toBe(false);
    expect((await setRunsAtOnce(world, { limit: 1 })).body).toMatchObject({ limit: 1 });
    expect((await setRunsAtOnce(world, { limit: RUNS_AT_ONCE_MAX })).body).toMatchObject({ limit: RUNS_AT_ONCE_MAX });
  });

  it("goes by a change at the very next start, with nothing deployed", async () => {
    const world = ready({ running: 2 });
    const server = await added(world);
    await setRunsAtOnce(world, { limit: 2 });
    expect(await startTest(world, server.id)).toEqual({ status: 409, body: { error: "every agent slot is in use" } });
    await setRunsAtOnce(world, { limit: 3 });
    expect((await startTest(world, server.id)).status).toBe(200);
    expect(world.launches).toHaveLength(1);
  });

  it("cannot be set without a bucket to keep it in", async () => {
    const world = ready({}, { bucket: false });
    expect(await getRunsAtOnce(world)).toEqual({
      status: 200,
      body: { limit: null, changedBy: null, changedAt: null, canSave: false, generatedAt: at },
    });
    expect(await setRunsAtOnce(world, { limit: 2 })).toEqual({ status: 409, body: { error: NO_BUCKET } });
  });

  it("names AWS when it cannot be read or kept", async () => {
    const world = ready();
    world.s3.failing.add(KEY);
    expect(await getRunsAtOnce(world)).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    world.s3.failing.clear();
    world.s3.refusingWrites.add(KEY);
    expect(await setRunsAtOnce(world, { limit: 2 })).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect(world.s3.kept.has(KEY)).toBe(false);
    expect(noted(world.deps)).toEqual(
      expect.arrayContaining([
        `GET /api/settings/runs-at-once | the setting could not be read: Error: S3 refused ${KEY}`,
        `POST /api/settings/runs-at-once | the setting could not be saved: Error: S3 refused to write ${KEY}`,
      ]),
    );
  });

  it("holds no run back when it cannot be understood or read, and says why", async () => {
    const world = ready({ running: 40 });
    const first = await added(world);
    const second = await added(world, { name: "Docs", url: "https://docs.example.com/mcp", token: undefined });
    world.s3.kept.set(KEY, { v: 1, limit: "lots", by: "octo-cat", at });
    expect((await getRunsAtOnce(world)).body).toMatchObject({ limit: null, changedBy: null });
    expect((await startTest(world, first.id)).status).toBe(200);

    world.s3.failing.add(KEY);
    expect((await startTest(world, second.id)).status).toBe(200);
    expect(world.launches).toHaveLength(2);
    expect(noted(world.deps)).toContain(
      `task | runs at once could not be read, so nothing limits the runs: Error: S3 refused ${KEY}`,
    );
  });
});

describe("Settings, Runs' switches that let Autopilot act by itself", () => {
  const KEY = "config/run-auto.json";
  const at = new Date(NOW).toISOString();
  const OFF = { on: false, changedBy: null, changedAt: null };
  const get = async (world: Ready) => {
    const response = await http(asApp("GET", "/api/settings/run-auto"), world.deps);
    return { status: response.statusCode, body: bodyOf(response) };
  };
  const set = async (world: Ready, body: unknown) => {
    const response = await http(asApp("POST", "/api/settings/run-auto", body), world.deps);
    return { status: response.statusCode, body: bodyOf(response) };
  };

  it("are all off until an admin turns one on, and keep who turned each and when", async () => {
    const world = ready();
    expect(await get(world)).toEqual({ status: 200, body: { approvePlans: OFF, takeRecommended: OFF, autoMerge: OFF, canSave: true, generatedAt: at } });

    expect(await set(world, { approvePlans: true })).toEqual({
      status: 200,
      body: { approvePlans: { on: true, changedBy: "octo-cat", changedAt: at }, takeRecommended: OFF, autoMerge: OFF, canSave: true, generatedAt: at },
    });
    expect(world.s3.kept.get(KEY)).toEqual({
      v: 1,
      approvePlans: { on: true, by: "octo-cat", at },
      takeRecommended: { on: false, by: null, at: null },
      autoMerge: { on: false, by: null, at: null },
    });
    // One switch at a time: the other stays as it is.
    expect((await set(world, { takeRecommended: true })).body).toMatchObject({ approvePlans: { on: true }, takeRecommended: { on: true, changedBy: "octo-cat" } });
    expect((await set(world, { approvePlans: false })).body).toMatchObject({ approvePlans: { on: false, changedBy: "octo-cat" }, takeRecommended: { on: true } });
    expect((await get(world)).body).toMatchObject({ approvePlans: { on: false }, takeRecommended: { on: true } });
    // The third, Merge automatically, the same way.
    expect((await set(world, { autoMerge: true })).body).toMatchObject({ approvePlans: { on: false }, takeRecommended: { on: true }, autoMerge: { on: true, changedBy: "octo-cat", changedAt: at } });
    expect(world.s3.kept.get(KEY)).toMatchObject({ autoMerge: { on: true, by: "octo-cat", at } });
    expect((await set(world, { autoMerge: false })).body).toMatchObject({ autoMerge: { on: false, changedBy: "octo-cat" } });
    expect(noted(world.deps)).toEqual(
      expect.arrayContaining([
        "POST /api/settings/run-auto | octo-cat turned approvePlans on",
        "POST /api/settings/run-auto | octo-cat turned takeRecommended on",
        "POST /api/settings/run-auto | octo-cat turned approvePlans off",
        "POST /api/settings/run-auto | octo-cat turned autoMerge on",
        "POST /api/settings/run-auto | octo-cat turned autoMerge off",
      ]),
    );
  });

  it("take true or false for a switch named, and nothing else", async () => {
    const world = ready();
    for (const body of [{}, { approvePlans: "true" }, { takeRecommended: 1 }, { approvePlans: true, takeRecommended: null }, { autoMerge: "on" }, { merge: true }, [true], "on"]) {
      expect(await set(world, body)).toEqual({ status: 400, body: { error: RUN_AUTO_WRONG } });
    }
    expect(world.s3.kept.has(KEY)).toBe(false);
  });

  it("are all off when the document is missing, broken, or from another version, and each on only when it says true", async () => {
    const world = ready();
    for (const kept of [{ v: 2, approvePlans: { on: true }, autoMerge: { on: true } }, { v: 1, approvePlans: true, takeRecommended: "yes", autoMerge: true }, "on", [1]]) {
      world.s3.kept.set(KEY, kept);
      expect((await get(world)).body).toMatchObject({ approvePlans: OFF, takeRecommended: OFF, autoMerge: OFF });
    }
    world.s3.kept.set(KEY, { v: 1, approvePlans: { on: "true", by: "octo-cat", at }, takeRecommended: { on: true, by: "octo-cat", at } });
    expect((await get(world)).body).toMatchObject({ approvePlans: { on: false }, takeRecommended: { on: true }, autoMerge: OFF });
    world.s3.kept.set(KEY, { v: 1, autoMerge: { on: true, by: "octo-cat", at } });
    expect((await get(world)).body).toMatchObject({ approvePlans: OFF, takeRecommended: OFF, autoMerge: { on: true, changedBy: "octo-cat" } });
  });

  it("cannot be turned without a bucket, and are then all off", async () => {
    const world = ready({}, { bucket: false });
    expect(await get(world)).toEqual({ status: 200, body: { approvePlans: OFF, takeRecommended: OFF, autoMerge: OFF, canSave: false, generatedAt: at } });
    expect(await set(world, { approvePlans: true })).toEqual({ status: 409, body: { error: NO_BUCKET } });
    expect(await set(world, { autoMerge: true })).toEqual({ status: 409, body: { error: NO_BUCKET } });
  });

  it("name AWS when they cannot be read or kept", async () => {
    const world = ready();
    world.s3.failing.add(KEY);
    expect(await get(world)).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    world.s3.failing.clear();
    world.s3.refusingWrites.add(KEY);
    expect(await set(world, { takeRecommended: true })).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect(world.s3.kept.has(KEY)).toBe(false);
  });

  it("are given to the frame, for the Send sheet and the run page to say what happens", async () => {
    const world = ready();
    const shell = async () => bodyOf<{ runAuto: unknown }>(await http(asApp("GET", "/api/shell"), world.deps)).runAuto;
    expect(await shell()).toEqual({ approvePlans: false, takeRecommended: false, autoMerge: false });
    await set(world, { takeRecommended: true });
    expect(await shell()).toEqual({ approvePlans: false, takeRecommended: true, autoMerge: false });
    await set(world, { autoMerge: true });
    expect(await shell()).toEqual({ approvePlans: false, takeRecommended: true, autoMerge: true });
  });
});

describe("the servers a run is given", () => {
  it("are those for its repository whose last test passed, each counted", async () => {
    const world = ready();
    const everywhere = await passing(world, { name: "Everywhere" });
    await passing(world, { name: "Backend only", repos: ["backend"] });
    const web = await passing(world, { name: "Web, no token", repos: ["web"], token: undefined });
    await added(world, { name: "Never tested" });

    const tools = await toolsForRepo(world.deps, "acme/site");
    expect(tools).toEqual([
      { id: everywhere.id, url: "https://mcp.sentry.dev/mcp", access: "read", tokenKey: keyOf(everywhere.id) },
      { id: web.id, url: "https://mcp.sentry.dev/mcp", access: "read", tokenKey: null },
    ]);
    await toolsForRepo(world.deps, "acme/site");
    expect((await getTools(world)).servers.map((server) => [server.id, server.runs])).toEqual([
      ["everywhere", 2],
      ["backend-only", 0],
      ["web-no-token", 2],
      ["never-tested", 0],
    ]);
    expect(await toolsForRepo(world.deps, "acme/not-ours")).toEqual([]);
  });

  it("are none when the settings cannot be read: the run goes on without them", async () => {
    const world = ready();
    await passing(world);
    world.s3.failing.add("config/mcp.json");
    expect(await toolsForRepo(world.deps, "acme/site")).toEqual([]);
    expect(noted(world.deps).join("\n")).toContain("the run has none");
  });

  it("start counting again for a server added again", async () => {
    const world = ready();
    const first = await passing(world);
    await toolsForRepo(world.deps, "acme/site");
    await http(asApp("POST", `/api/settings/tools/${first.id}/remove`, {}), world.deps);
    world.deps.now = () => NOW + MINUTE;
    await passing(world);
    expect((await getTools(world)).servers[0]?.runs).toBe(0);
  });
});

describe("whether Figma is connected", () => {
  const FIGMA = { name: "Figma", url: "https://mcp.figma.com/mcp" };

  it("is false until a Figma server passes its test, and true after", async () => {
    const world = ready();
    expect(await figmaConnected(world.deps)).toBe(false);
    await passing(world);
    expect(await figmaConnected(world.deps)).toBe(false);

    const figma = await added(world, FIGMA);
    expect(await figmaConnected(world.deps)).toBe(false);
    await startTest(world, figma.id);
    await testWorker(world).call("/runs/result", { ok: false, detail: "The server refused the token (401).", tools: [] });
    expect(await figmaConnected(world.deps)).toBe(false);

    await startTest(world, figma.id);
    await testWorker(world).call("/runs/result", { ok: true, detail: "Connected headless.", tools: FOUR_TOOLS });
    expect(await figmaConnected(world.deps)).toBe(true);
  });

  it("knows Figma's server by its id, or by Figma's own address", async () => {
    const byId = ready();
    const named = await passing(byId, { name: "Figma", url: "https://figma-relay.example.com/mcp" });
    expect(named.id).toBe("figma");
    expect(await figmaConnected(byId.deps)).toBe(true);

    const byHost = ready();
    const hosted = await passing(byHost, { name: "Design files", url: "https://mcp.figma.com/mcp" });
    expect(hosted.id).toBe("design-files");
    expect(await figmaConnected(byHost.deps)).toBe(true);
  });

  it("is false again once a new token waits for its test, as runs no longer get the server", async () => {
    const world = ready();
    const figma = await passing(world, FIGMA);
    expect(await figmaConnected(world.deps)).toBe(true);
    expect((await save(world, sentry({ ...FIGMA, id: figma.id, token: `${TOKEN}0` }))).status).toBe(200);
    expect(await figmaConnected(world.deps)).toBe(false);
  });

  it("is false with no bucket to keep servers in, and null when the settings cannot be read", async () => {
    expect(await figmaConnected(ready({}, { bucket: false }).deps)).toBe(false);

    const world = ready();
    await passing(world, FIGMA);
    world.s3.failing.add("config/mcp.json");
    expect(await figmaConnected(world.deps)).toBeNull();
    world.s3.failing.clear();
    world.s3.failing.add("config/mcp-tests/");
    expect(await figmaConnected(world.deps)).toBeNull();
    expect(noted(world.deps).join("\n")).toContain("the MCP servers could not be read");
    world.s3.failing.clear();
    expect(await figmaConnected(world.deps)).toBe(true);
  });
});

describe("the connectors", () => {
  const connectors = async (world: Ready) => {
    const response = await http(asApp("GET", "/api/settings/connectors"), world.deps);
    expect(response.statusCode).toBe(200);
    return bodyOf<ConnectorsData>(response);
  };

  it("asks each one live, and says when the worker's secret last changed", async () => {
    const world = ready();
    world.deps.env.ui = { readonlyRoleArn: "arn:aws:iam::111111111111:role/readonly" };
    const data = await connectors(world);
    expect(data.connectors).toEqual([
      { key: "linear", state: "connected", detail: "Team ENG · webhook on" },
      { key: "github", state: "connected", detail: "App autopilot · 3 repositories" },
      { key: "aws", state: "connected", detail: "Workers on ECS · us-east-1 · read-only role set" },
      {
        key: "claude",
        state: "unknown",
        detail: "Subscription token · checked at the first run",
        secretChangedAt: "2026-11-20T10:00:00.000Z",
      },
      {
        key: "codex",
        state: "unknown",
        detail: "API key · checked at the first pull request",
        secretChangedAt: "2026-11-20T10:00:00.000Z",
      },
    ]);
  });

  it("names Claude's credential by its kind, as Usage knows it: an API key once a run has shown one", async () => {
    const world = ready();
    const bucket = taggedObjects();
    (world.deps.ui as { development: unknown }).development = { writes: bucket };
    await keepSeen(world.deps, { anthropic: { kind: "api_key", at: NOW - 60_000 } });
    const data = await connectors(world);
    expect(data.connectors.find((one) => one.key === "claude")?.detail).toBe("API key · checked at the first run");
    expect(data.connectors.find((one) => one.key === "codex")?.detail).toBe("API key · checked at the first pull request");
  });

  it("says what is wrong with each, and what it could not ask", async () => {
    const world = ready({ notInstalledOn: ["app"], ecsError: new Error("ECS is down") });
    world.settings.state.hooks[0]!.enabled = false;
    world.settings.state.secretError = new Error("AccessDeniedException");
    const data = await connectors(world);
    expect(data.connectors.slice(0, 3)).toEqual([
      { key: "linear", state: "attention", detail: "Team ENG · webhook turned off" },
      { key: "github", state: "attention", detail: "App autopilot · not installed on app" },
      { key: "aws", state: "unknown", detail: "ECS could not be reached" },
    ]);
    expect(data.connectors[3]?.secretChangedAt).toBeNull();
    expect(await settingsNeedAttention(world.deps)).toBe(true);
  });

  it("names the install's own runner where there is no AWS, Docker or Kubernetes, on the card AWS has", async () => {
    const docker = ready();
    docker.deps.env.runtime = "docker";
    expect((await connectors(docker)).connectors[2]).toEqual({
      key: "aws",
      name: "Docker",
      state: "connected",
      detail: "Workers in containers on this machine's Docker",
    });
    const kube = ready({ ecsError: new Error("forbidden") });
    kube.deps.env.runtime = "kubernetes";
    expect((await connectors(kube)).connectors[2]).toEqual({ key: "aws", name: "Kubernetes", state: "unknown", detail: "Kubernetes could not be reached" });
  });

  it("tells a refused key from a service that did not answer", async () => {
    const refused = ready();
    const linear = await refused.deps.linear();
    refused.deps.linear = async () => ({
      ...linear,
      viewer: async () => {
        throw new HttpError("Linear", 401, "authentication failed");
      },
    });
    expect((await connectors(refused)).connectors[0]).toEqual({
      key: "linear",
      state: "attention",
      detail: "The API key was refused",
    });

    const down = ready();
    const other = await down.deps.linear();
    down.deps.linear = async () => ({
      ...other,
      viewer: async () => {
        throw new Error("fetch failed");
      },
    });
    expect((await connectors(down)).connectors[0]).toEqual({ key: "linear", state: "unknown", detail: "Could not be reached" });
  });

  it("finds no webhook when none reaches Autopilot, and says when it could not look", async () => {
    const world = ready();
    world.settings.state.hooks = [{ url: "https://example.com/other", enabled: true, teamKey: "ENG", allPublicTeams: false }];
    expect((await connectors(world)).connectors[0]?.detail).toBe("Team ENG · no webhook reaches Autopilot");

    const blind = ready();
    blind.settings.state.hooksError = new Error("Linear: not allowed");
    // The key works, but whether events reach Autopilot is not known: not checked in full.
    expect((await connectors(blind)).connectors[0]).toEqual({
      key: "linear",
      state: "unknown",
      detail: "Team ENG · webhook not checked",
    });
  });

  it("reuses an answer for half a minute", async () => {
    const world = ready();
    await connectors(world);
    const asked = world.asked.length;
    await connectors(world);
    expect(world.asked.length).toBe(asked);
  });
});

describe("the sidebar's mark for Settings", () => {
  it("is off while nothing is known to be wrong", async () => {
    const world = ready();
    expect(await settingsNeedAttention(world.deps)).toBe(false);
  });

  it("is on for a server that was never tested", async () => {
    const world = ready();
    await added(world);
    expect(await settingsNeedAttention(world.deps)).toBe(true);
  });

  it("is off for servers whose last test passed, and when they cannot be read", async () => {
    const world = ready();
    await passing(world);
    expect(await settingsNeedAttention(world.deps)).toBe(false);
    const blind = ready();
    await added(blind);
    blind.s3.failing.add("config/");
    expect(await settingsNeedAttention(blind.deps)).toBe(false);
  });
});

describe("Linear's webhooks", () => {
  it("are read with the key, and their teams named", async () => {
    const asked: { url: string; init: RequestInit }[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      asked.push({ url, init });
      return new Response(
        JSON.stringify({
          data: {
            webhooks: {
              nodes: [
                { url: "https://a.example/webhooks/linear", enabled: true, allPublicTeams: false, team: { key: "ENG" } },
                { url: "https://b.example/hook", enabled: false, allPublicTeams: true, team: null },
                { url: null, enabled: true },
              ],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const hooks = await listWebhooks("lin_api_key", fetchImpl as never);
    expect(hooks).toEqual([
      { url: "https://a.example/webhooks/linear", enabled: true, teamKey: "ENG", allPublicTeams: false },
      { url: "https://b.example/hook", enabled: false, teamKey: null, allPublicTeams: true },
    ]);
    expect(asked[0]?.url).toBe("https://api.linear.app/graphql");
    expect(new Headers(asked[0]?.init.headers).get("authorization")).toBe("lin_api_key");
  });

  it("are refused when Linear says no", async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ errors: [{ message: "Only admins can list webhooks" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await expect(listWebhooks("lin_api_key", fetchImpl as never)).rejects.toThrow("Linear: Only admins can list webhooks");
  });
});

/**
 * Secrets Manager with versions, whose reads may lag behind its writes, as AWS's may: for the
 * next `stale` reads, the current version is still the one before the last write, and for the
 * next `unseen` reads, the version written last cannot be found yet. AWS dates each version by
 * its own clock, `skew` ahead of the control function's (NOW), and a second on with each write.
 * `byHand` writes a value as a person would in the console.
 */
function laggingSecretsManager(start: Record<string, string> | null = {}, skew = 0) {
  const versions: { id: string; text: string; created: Date }[] =
    start === null ? [] : [{ id: "ver-0", text: JSON.stringify(start), created: new Date(NOW + skew - 10 * MINUTE) }];
  const state = { stale: 0, unseen: 0, writes: 0, reads: [] as (string | null)[] };
  let clock = NOW + skew;
  const put = (text: string) => {
    clock += 1000;
    const id = `ver-${versions.length + (start === null ? 1 : 0)}`;
    versions.push({ id, text, created: new Date(clock) });
    return id;
  };
  const notFound = () => Object.assign(new Error("Secrets Manager can't find the specified secret value"), { name: "ResourceNotFoundException" });
  const answer = (version: { id: string; text: string; created: Date }) => ({
    SecretString: version.text,
    VersionId: version.id,
    CreatedDate: version.created,
  });
  const client = {
    send: async (command: { constructor: { name: string }; input: { VersionId?: string; SecretString?: string } }) => {
      const name = command.constructor.name;
      if (name === "GetSecretValueCommand") {
        const asked = command.input.VersionId ?? null;
        state.reads.push(asked);
        const last = versions.at(-1);
        if (asked === null) {
          // As it was before the last write: the version before, or, before the first, no value.
          if (state.stale > 0 && versions.length > (start === null ? 0 : 1)) {
            state.stale--;
            const before = versions.at(-2);
            if (!before) throw notFound();
            return answer(before);
          }
          if (!last) throw notFound();
          return answer(last);
        }
        const version = versions.find((one) => one.id === asked);
        if (version && version === last && state.unseen > 0) {
          state.unseen--;
          throw notFound();
        }
        if (!version) throw notFound();
        return answer(version);
      }
      if (name === "PutSecretValueCommand") {
        state.writes++;
        return { VersionId: put(command.input.SecretString ?? "") };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  const value = () => JSON.parse(versions.at(-1)?.text ?? "null") as unknown;
  const byHand = (value: Record<string, string>) => put(JSON.stringify(value));
  /** When AWS made a version, as the version it was written over is noted. */
  const dateOf = (id: string) => versions.find((one) => one.id === id)!.created.toISOString();
  return { client: client as never, state, value, versions, byHand, dateOf };
}

describe("a Figma server still at Figma's MCP server, which no token opens", () => {
  const OLD = "https://mcp.figma.com/mcp";
  const API_KEY = keyOf("figma", "https://api.figma.com");

  /** A Figma server saved before Settings set Figma up at its API, with a token kept for it there. */
  async function oldFigma(world: Ready, token: string | null = TOKEN) {
    const at = new Date(NOW - 60 * MINUTE).toISOString();
    const server = { id: "figma", name: "Figma", url: OLD, repos: ["mobile", "web"], access: "read", token: token !== null };
    await world.s3.objects.putJson(SERVERS_KEY, {
      v: 1,
      servers: [{ ...server, rev: "0dd0dd00", addedBy: "octo-cat", addedAt: at, changedBy: "octo-cat", changedAt: at }],
    });
    if (token !== null) world.settings.tokens.set(keyOf("figma", "https://mcp.figma.com"), token);
  }

  it("moves to Figma's API when it is tested, its token with it, and the test tries that", async () => {
    const world = ready();
    await oldFigma(world);
    expect((await startTest(world, "figma")).status).toBe(200);
    expect([...world.settings.tokens.entries()]).toEqual([[API_KEY, TOKEN]]);
    expect((await testWorker(world).call("/runs/input")).body.server).toEqual({
      id: "figma",
      name: "Figma",
      url: "https://api.figma.com/",
      access: "read",
      tokenKey: API_KEY,
    });
    expect((await getTools(world)).servers).toMatchObject([
      { id: "figma", url: "https://api.figma.com/", repos: ["mobile", "web"], hasToken: true, test: { state: "running" } },
    ]);
  });

  it("moves to Figma's API when it is saved, with the token it has or the one given", async () => {
    const kept = ready();
    await oldFigma(kept);
    const asIs = await save(kept, { id: "figma", name: "Figma", url: OLD, repos: ["mobile", "web"], access: "read" });
    expect(asIs).toMatchObject({ status: 200, body: { server: { url: "https://api.figma.com/", hasToken: true } } });
    expect([...kept.settings.tokens.entries()]).toEqual([[API_KEY, TOKEN]]);

    const given = ready();
    await oldFigma(given);
    const anew = await save(given, { id: "figma", name: "Figma", url: OLD, repos: [], access: "read", token: `${TOKEN}0` });
    expect(anew).toMatchObject({ status: 200, body: { server: { url: "https://api.figma.com/", hasToken: true } } });
    expect([...given.settings.tokens.entries()]).toEqual([[API_KEY, `${TOKEN}0`]]);

    // A new server there is set up at the API from the start.
    const fresh = ready();
    const added = await save(fresh, sentry({ name: "Figma", url: OLD }));
    expect(added).toMatchObject({ status: 200, body: { server: { id: "figma", url: "https://api.figma.com/" } } });
    expect([...fresh.settings.tokens.keys()]).toEqual([API_KEY]);
  });

  it("moves without a token when none was kept for it, and takes a token to no other host", async () => {
    const lost = ready();
    await oldFigma(lost);
    lost.settings.tokens.clear();
    expect((await startTest(lost, "figma")).status).toBe(200);
    expect((await getTools(lost)).servers).toMatchObject([{ url: "https://api.figma.com/", hasToken: false }]);
    expect((await testWorker(lost).call("/runs/input")).body.server).toMatchObject({ tokenKey: null });

    // Anywhere else, a new host forgets the token.
    const elsewhere = ready();
    await oldFigma(elsewhere);
    const relay = { id: "figma", name: "Figma", url: "https://figma-relay.example.com/mcp", repos: [], access: "read" };
    expect((await save(elsewhere, relay)).body).toMatchObject({ server: { url: relay.url, hasToken: false } });
    expect([...elsewhere.settings.tokens.keys()]).toEqual([]);
  });

  it("moves the server as it is once the move holds the lease: a change made meanwhile stays", async () => {
    const world = ready();
    await oldFigma(world);
    const changed = (over: object) => {
      const doc = structuredClone(world.s3.kept.get(SERVERS_KEY)) as { servers: Record<string, unknown>[] };
      doc.servers[0] = { ...doc.servers[0], ...over };
      void world.s3.objects.putJson(SERVERS_KEY, doc);
    };
    // Another person's save lands after the test read the server, before its move takes the lease.
    world.s3.hooks.afterGet = (key) => {
      if (key !== LOCK_KEY) return;
      world.s3.hooks.afterGet = undefined;
      changed({ repos: ["web"], access: "write" });
    };
    expect((await startTest(world, "figma")).status).toBe(200);
    expect((await getTools(world)).servers).toMatchObject([
      { url: "https://api.figma.com/", repos: ["web"], access: "write", hasToken: true },
    ]);

    // Moved somewhere else meanwhile: the move does nothing, and the test tries the server as it is.
    const other = ready();
    await oldFigma(other);
    other.s3.hooks.afterGet = (key) => {
      if (key !== LOCK_KEY) return;
      other.s3.hooks.afterGet = undefined;
      const doc = structuredClone(other.s3.kept.get(SERVERS_KEY)) as { servers: Record<string, unknown>[] };
      doc.servers[0] = { ...doc.servers[0], url: "https://figma-relay.example.com/mcp", token: false, rev: "5eed5eed" };
      void other.s3.objects.putJson(SERVERS_KEY, doc);
    };
    expect((await startTest(other, "figma")).status).toBe(200);
    expect((await testWorker(other).call("/runs/input")).body.server).toMatchObject({
      url: "https://figma-relay.example.com/mcp",
      tokenKey: null,
    });
  });

  it("keeps the token when a move stopped halfway and is made again", async () => {
    const world = ready();
    await oldFigma(world);
    // The token is moved, then the server cannot be saved.
    world.s3.refusingWrites.add(SERVERS_KEY);
    expect((await startTest(world, "figma")).status).toBe(502);
    expect([...world.settings.tokens.keys()]).toEqual([API_KEY]);
    expect((await getTools(world)).servers).toMatchObject([{ url: OLD }]);
    world.s3.refusingWrites.clear();
    expect((await startTest(world, "figma")).status).toBe(200);
    expect([...world.settings.tokens.entries()]).toEqual([[API_KEY, TOKEN]]);
    expect((await getTools(world)).servers).toMatchObject([{ url: "https://api.figma.com/", hasToken: true }]);
  });

  it("stays where it is while its test runs", async () => {
    const world = ready();
    await oldFigma(world);
    await world.s3.objects.putJson("config/mcp-tests/figma.json", {
      v: 1,
      testing: { runId: "abc123abc123", rev: "0dd0dd00", startedAt: new Date(NOW - MINUTE).toISOString(), by: "octo-cat" },
    });
    expect(await startTest(world, "figma")).toEqual({ status: 409, body: { error: "the server is being tested" } });
    expect((await getTools(world)).servers).toMatchObject([{ url: OLD }]);
  });
});

describe("the token secret's versions, from one change to the next", () => {
  const alpha = { name: "Alpha", url: "https://alpha.example.com/mcp", token: "alpha-token-1" };
  const beta = { name: "Beta", url: "https://beta.example.com/mcp", token: "beta-token-22" };

  function lagging(skew = 0) {
    const world = ready();
    const sm = laggingSecretsManager({}, skew);
    const sleeps: number[] = [];
    world.settings.port.tokens = new TokenSecret("autopilot/mcp", sm.client, {
      sleep: async (ms) => void sleeps.push(ms),
    });
    return { world, sm, sleeps };
  }

  it("lose no token when Secrets Manager's current version lags behind the last change", async () => {
    const { world, sm, sleeps } = lagging();
    // Every read of the current version gets the one before the last write.
    sm.state.stale = 100;
    expect((await save(world, sentry(alpha))).status).toBe(200);
    // And the version just written cannot be read at first.
    sm.state.unseen = 2;
    expect((await save(world, sentry(beta))).status).toBe(200);
    expect(sm.value()).toEqual({
      [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1",
      [keyOf("beta", "https://beta.example.com")]: "beta-token-22",
    });
    // The second change found the current version older than the first one's, and asked for
    // that one until it could be read.
    expect(sm.state.reads).toEqual([null, null, "ver-1", "ver-1", "ver-1"]);
    expect(sleeps).toEqual([250, 250]);
  });

  it("move a server's token to another of its keys in one write, and only a token that is there", async () => {
    const sm = laggingSecretsManager({ "figma@https://mcp.figma.com": "figd_token_1", "alpha@https://alpha.example.com": "alpha-token-1" });
    const secret = new TokenSecret("autopilot/mcp", sm.client, { sleep: async () => undefined });
    const moved = await secret.move("figma", "figma@https://mcp.figma.com", "figma@https://api.figma.com");
    expect(moved?.keys).toEqual(["alpha@https://alpha.example.com", "figma@https://api.figma.com"]);
    expect(sm.value()).toEqual({ "alpha@https://alpha.example.com": "alpha-token-1", "figma@https://api.figma.com": "figd_token_1" });
    // Moved already, by a move whose server was not saved: the token stays where it is.
    const again = await secret.move("figma", "figma@https://mcp.figma.com", "figma@https://api.figma.com");
    expect(again?.keys).toEqual(["alpha@https://alpha.example.com", "figma@https://api.figma.com"]);
    // No token under either key: nothing is written.
    expect(await secret.move("alpha", "alpha@https://old.example.com", "alpha@https://new.example.com")).toBeNull();
    // Only a server's own keys.
    await expect(secret.move("figma", "alpha@https://alpha.example.com", "figma@https://api.figma.com")).rejects.toThrow(
      "A token's key must start with its server's id",
    );
    expect(sm.value()).toEqual({ "alpha@https://alpha.example.com": "alpha-token-1", "figma@https://api.figma.com": "figd_token_1" });
    // The first move and the second wrote; the others did not.
    expect(sm.versions).toHaveLength(3);
  });

  it("keep a token removed by hand removed: a current version newer than the noted one wins", async () => {
    const { world, sm } = lagging();
    expect((await save(world, sentry(alpha))).status).toBe(200);
    expect(sm.value()).toEqual({ [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1" });
    // Someone removes alpha's token in the console, after Settings wrote it.
    sm.byHand({});
    expect((await save(world, sentry(beta))).status).toBe(200);
    expect(sm.value()).toEqual({ [keyOf("beta", "https://beta.example.com")]: "beta-token-22" });
    // The current version was read once, and used: the version the lock names was not asked for.
    expect(sm.state.reads).toEqual([null, null]);
  });

  it("read a secret that has no value, and whose noted version is gone, as empty", async () => {
    const world = ready();
    const sm = laggingSecretsManager(null);
    world.settings.port.tokens = new TokenSecret("autopilot/mcp", sm.client, { sleep: async () => undefined });
    // A lock left naming a version of a secret that was since made again, with no value.
    const gone = { id: "ver-of-the-old-secret", after: new Date(NOW - MINUTE).toISOString() };
    await world.s3.objects.putJsonIf(LOCK_KEY, { v: 1, owner: null, until: null, secret: gone }, { ifNoneMatch: "*" });
    expect((await save(world, sentry(alpha))).status).toBe(200);
    expect(sm.value()).toEqual({ [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1" });
  });

  it("keep the secret's first token while every read still finds no value: refuse, and say to try again in a moment", async () => {
    const world = ready();
    const sm = laggingSecretsManager(null);
    world.settings.port.tokens = new TokenSecret("autopilot/mcp", sm.client, { sleep: async () => undefined });
    const server = await added(world, alpha);
    // The secret's first value, written over none.
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ secret: { id: "ver-1", after: null } });
    // Every read still finds the secret as it was before: no value, and no version 1.
    sm.state.stale = 1000;
    sm.state.unseen = 1000;
    expect(await save(world, sentry(beta))).toEqual({ status: 409, body: { error: NOT_YET } });
    const removal = await http(asApp("POST", `/api/settings/tools/${server.id}/remove`, {}), world.deps);
    expect({ status: removal.statusCode, body: bodyOf(removal) }).toEqual({ status: 409, body: { error: NOT_YET } });
    expect(sm.state.writes).toBe(1);
    expect(sm.value()).toEqual({ [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1" });
    // Once the first value can be read, the change goes through over it.
    sm.state.unseen = 0;
    expect((await save(world, sentry(beta))).status).toBe(200);
    expect(sm.value()).toEqual({
      [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1",
      [keyOf("beta", "https://beta.example.com")]: "beta-token-22",
    });
  });

  it("read the version a lock from before AWS's dates names, by its id, while the current one lags", async () => {
    const { world, sm, sleeps } = lagging();
    // A change made before versions carried AWS's date wrote ver-1, and the lock names it so.
    sm.byHand({ [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1" });
    const legacy = { id: "ver-1", at: new Date(NOW - MINUTE).toISOString() };
    await world.s3.objects.putJsonIf(LOCK_KEY, { v: 1, owner: null, until: null, secret: legacy, letGoAt: legacy.at }, { ifNoneMatch: "*" });
    // The current version still reads as the one before, and ver-1 cannot be read at first.
    sm.state.stale = 1000;
    sm.state.unseen = 2;
    expect((await save(world, sentry(beta))).status).toBe(200);
    expect(sm.value()).toEqual({
      [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1",
      [keyOf("beta", "https://beta.example.com")]: "beta-token-22",
    });
    expect(sm.state.reads).toEqual([null, "ver-1", "ver-1", "ver-1"]);
    expect(sleeps).toEqual([250, 250]);
    // The lock names the version written now, with AWS's date.
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ secret: { id: "ver-2", after: sm.dateOf("ver-1") } });
  });

  it("go on from the current version when the version an old lock names is gone, and hand the id on till then", async () => {
    const { world, sm } = lagging();
    sm.byHand({ [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1" });
    const legacy = { id: "ver-of-long-ago", at: new Date(NOW - 60 * MINUTE).toISOString() };
    await world.s3.objects.putJsonIf(LOCK_KEY, { v: 1, owner: null, until: null, secret: legacy, letGoAt: legacy.at }, { ifNoneMatch: "*" });
    // A save that writes no token hands the version on as it was named: by its id.
    expect((await save(world, { ...sentry({ name: "Plain", url: "https://plain.example.com/mcp" }), token: undefined })).status).toBe(200);
    expect((world.s3.kept.get(LOCK_KEY) as { secret: unknown }).secret).toEqual({ id: "ver-of-long-ago" });
    expect((await save(world, sentry(beta))).status).toBe(200);
    expect(sm.state.reads).toContain("ver-of-long-ago");
    expect(sm.value()).toEqual({
      [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1",
      [keyOf("beta", "https://beta.example.com")]: "beta-token-22",
    });
  });

  it("bring back no token that was removed", async () => {
    const { world, sm } = lagging();
    const server = await added(world, alpha);
    const removal = await http(asApp("POST", `/api/settings/tools/${server.id}/remove`, {}), world.deps);
    expect(removal.statusCode).toBe(200);
    // The current version still has alpha's token, a while after it was removed.
    sm.state.stale = 100;
    expect((await save(world, sentry(beta))).status).toBe(200);
    expect(sm.value()).toEqual({ [keyOf("beta", "https://beta.example.com")]: "beta-token-22" });
  });

  it("note when AWS made the version each change was written over, by AWS's clock alone", async () => {
    const { world, sm } = lagging(7 * MINUTE);
    expect((await save(world, sentry(alpha))).status).toBe(200);
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ secret: { id: "ver-1", after: sm.dateOf("ver-0") } });
    expect((await save(world, sentry(beta))).status).toBe(200);
    expect(world.s3.kept.get(LOCK_KEY)).toMatchObject({ secret: { id: "ver-2", after: sm.dateOf("ver-1") } });
  });

  for (const [skew, way] of [
    [5 * MINUTE, "ahead of"],
    [-5 * MINUTE, "behind"],
  ] as const) {
    it(`take no older version for a newer one, nor a newer for an older, with AWS's clock ${way} the control function's`, async () => {
      // A stale current version, while the last change's version cannot be read: nothing is written over it.
      const stale = lagging(skew);
      expect((await save(stale.world, sentry(alpha))).status).toBe(200);
      expect((await save(stale.world, sentry(beta))).status).toBe(200);
      stale.sm.state.unseen = 1000;
      stale.sm.state.stale = 1000;
      const gamma = { name: "Gamma", url: "https://gamma.example.com/mcp", token: "gamma-token-333" };
      expect(await save(stale.world, sentry(gamma))).toEqual({ status: 409, body: { error: NOT_YET } });
      expect(stale.sm.state.writes).toBe(2);
      expect(stale.sm.value()).toEqual({
        [keyOf("alpha", "https://alpha.example.com")]: "alpha-token-1",
        [keyOf("beta", "https://beta.example.com")]: "beta-token-22",
      });
      // A token removed by hand after the last change stays removed.
      const edited = lagging(skew);
      expect((await save(edited.world, sentry(alpha))).status).toBe(200);
      edited.sm.byHand({});
      expect((await save(edited.world, sentry(beta))).status).toBe(200);
      expect(edited.sm.value()).toEqual({ [keyOf("beta", "https://beta.example.com")]: "beta-token-22" });
    });
  }

  it("change nothing while the last change's version cannot be read, and the current one is older", async () => {
    const { world, sm } = lagging();
    expect((await save(world, sentry(alpha))).status).toBe(200);
    sm.state.unseen = 1000;
    sm.state.stale = 1000;
    expect(await save(world, sentry(beta))).toEqual({ status: 409, body: { error: NOT_YET } });
    expect(sm.state.writes).toBe(1);
    expect(sm.state.reads.filter((asked) => asked === "ver-1")).toHaveLength(8);
    expect((world.s3.kept.get("config/mcp.json") as { servers: { id: string }[] }).servers.map((one) => one.id)).toEqual(["alpha"]);
    expect(noted(world.deps).join("\n")).toContain("cannot be read yet");
  });
});

describe("the token secret", () => {
  /** When AWS made version `n` of secretsManager's value. */
  const madeAt = (n: number) => new Date(NOW - 10 * MINUTE + n * 1000);

  /** Secrets Manager as one value. */
  function secretsManager(start: string | null) {
    const state = { value: start, writes: 0, asked: [] as (string | undefined)[] };
    const client = {
      send: async (command: { constructor: { name: string }; input: { SecretString?: string } }) => {
        const name = command.constructor.name;
        if (name === "GetSecretValueCommand") {
          state.asked.push((command.input as { VersionId?: string }).VersionId);
          if (state.value === null) {
            const missing = new Error("Secrets Manager can't find the specified secret value");
            missing.name = "ResourceNotFoundException";
            throw missing;
          }
          return { SecretString: state.value, VersionId: `ver-${state.writes}`, CreatedDate: madeAt(state.writes) };
        }
        if (name === "PutSecretValueCommand") {
          state.writes++;
          state.value = command.input.SecretString ?? null;
          return { VersionId: `ver-${state.writes}` };
        }
        throw new Error(`unexpected ${name}`);
      },
    };
    return { state, client: client as never };
  }

  it("keeps each token under its key, and the rest of the value as it was", async () => {
    const sm = secretsManager(JSON.stringify({ other: "kept-as-it-was", note: 3 }));
    const secret = new TokenSecret("autopilot/mcp", sm.client);
    // Each write says the version it made, when AWS made the one it was written over, and the
    // keys that have a token in it.
    expect(await secret.set("sentry", keyOf("sentry"), TOKEN)).toEqual({
      version: { id: "ver-1", after: madeAt(0).toISOString() },
      keys: ["other", keyOf("sentry")],
    });
    expect(await secret.keys()).toEqual(["other", keyOf("sentry")]);
    expect(JSON.parse(sm.state.value ?? "{}")).toEqual({ other: "kept-as-it-was", note: 3, [keyOf("sentry")]: TOKEN });
    expect(await secret.remove("sentry")).toEqual({ version: { id: "ver-2", after: madeAt(1).toISOString() }, keys: ["other"] });
    expect(await secret.remove("sentry")).toBeNull();
    expect(sm.state.writes).toBe(2);
    expect(JSON.parse(sm.state.value ?? "{}")).toEqual({ other: "kept-as-it-was", note: 3 });
  });

  it("reads the current version first, and the version it is given when the current one is not it", async () => {
    const sm = secretsManager("{}");
    const secret = new TokenSecret("autopilot/mcp", sm.client);
    await secret.keys();
    await secret.keys({ from: { id: "ver-9", after: new Date(NOW).toISOString() } });
    expect(sm.state.asked).toEqual([undefined, undefined, "ver-9"]);
  });

  it("uses the current version when it is the one noted or newer, and never an older one", async () => {
    const sm = laggingSecretsManager({ [keyOf("sentry")]: TOKEN });
    const secret = new TokenSecret("autopilot/mcp", sm.client, { sleep: async () => undefined });
    // Made after the version the noted one was written over (here the secret was made again):
    // it holds the latest.
    const older = { id: "ver-gone", after: new Date(NOW - 20 * MINUTE).toISOString() };
    expect(await secret.keys({ from: older })).toEqual([keyOf("sentry")]);
    expect(sm.state.reads).toEqual([null]);
    // Made before it: perhaps a read that lags. The noted version is asked for, and is gone.
    const newer = { id: "ver-gone", after: new Date(NOW).toISOString() };
    await expect(secret.keys({ from: newer })).rejects.toThrow("cannot be read yet");
    // A version written over no value comes before any version there is.
    expect(await secret.keys({ from: { id: "ver-gone", after: null } })).toEqual([keyOf("sentry")]);
  });

  it("writes nothing over a version AWS gave no date for", async () => {
    const client = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === "GetSecretValueCommand") return { SecretString: "{}", VersionId: "ver-0" };
        throw new Error("not to be written");
      },
    };
    const secret = new TokenSecret("autopilot/mcp", client as never);
    await expect(secret.set("sentry", keyOf("sentry"), TOKEN)).rejects.toThrow("gave no date");
  });

  it("reads a secret with no value as empty once the version it was given is gone", async () => {
    const sm = laggingSecretsManager(null);
    const secret = new TokenSecret("autopilot/mcp", sm.client, { sleep: async () => undefined });
    const gone = { id: "ver-gone", after: new Date(NOW).toISOString() };
    expect(await secret.keys({ from: gone })).toEqual([]);
    expect(sm.state.reads.filter((asked) => asked === "ver-gone")).toHaveLength(8);
    expect((await secret.set("sentry", keyOf("sentry"), TOKEN, { from: gone })).keys).toEqual([keyOf("sentry")]);
  });

  it("reads nothing while a secret whose first value it wrote still reads as having none", async () => {
    const sm = laggingSecretsManager(null);
    const secret = new TokenSecret("autopilot/mcp", sm.client, { sleep: async () => undefined });
    const first = await secret.set("sentry", keyOf("sentry"), TOKEN);
    expect(first.version).toEqual({ id: "ver-1", after: null });
    sm.state.stale = 1000;
    sm.state.unseen = 1000;
    await expect(secret.keys({ from: first.version })).rejects.toThrow(TokenSecretBehind);
    await expect(secret.set("other", keyOf("other"), TOKEN, { from: first.version })).rejects.toThrow(TokenSecretBehind);
    await expect(secret.remove("sentry", { from: first.version })).rejects.toThrow(TokenSecretBehind);
    expect(sm.state.writes).toBe(1);
    // Once the first value can be read, it is.
    sm.state.unseen = 0;
    expect(await secret.keys({ from: first.version })).toEqual([keyOf("sentry")]);
    // A value put in by hand, even {}, is newer than none: changes go on from it.
    const empty = laggingSecretsManager(null);
    const again = new TokenSecret("autopilot/mcp", empty.client, { sleep: async () => undefined });
    empty.byHand({});
    expect(await again.keys({ from: { id: "ver-of-the-old-secret", after: null } })).toEqual([]);
  });

  it("keeps one token a server, in one write: the new one, for the address it was given for", async () => {
    const sm = secretsManager(
      JSON.stringify({ sentry: "bare-old", [keyOf("sentry", "https://old.example.com")]: "old-host", [keyOf("sentry-2")]: "neighbour" }),
    );
    const secret = new TokenSecret("autopilot/mcp", sm.client);
    await secret.set("sentry", keyOf("sentry"), TOKEN);
    expect(sm.state.writes).toBe(1);
    expect(JSON.parse(sm.state.value ?? "{}")).toEqual({ [keyOf("sentry")]: TOKEN, [keyOf("sentry-2")]: "neighbour" });
    await expect(secret.set("sentry", keyOf("other"), TOKEN)).rejects.toThrow("must start with its server's id");
    expect(await secret.remove("sentry")).toMatchObject({ keys: [keyOf("sentry-2")] });
    expect(JSON.parse(sm.state.value ?? "{}")).toEqual({ [keyOf("sentry-2")]: "neighbour" });
  });

  it("starts from nothing on a secret that has no value yet", async () => {
    const sm = secretsManager(null);
    const secret = new TokenSecret("autopilot/mcp", sm.client);
    expect(await secret.keys()).toEqual([]);
    await secret.set("sentry", keyOf("sentry"), TOKEN);
    expect(JSON.parse(sm.state.value ?? "{}")).toEqual({ [keyOf("sentry")]: TOKEN });
  });

  it("writes nothing that would not fit, and nothing over a value it cannot read", async () => {
    const sm = secretsManager("{}");
    const secret = new TokenSecret("autopilot/mcp", sm.client);
    await expect(secret.set("big", keyOf("big"), "x".repeat(MAX_TOKEN_SECRET_BYTES))).rejects.toBeInstanceOf(TokenSecretFull);
    expect(sm.state.writes).toBe(0);
    const broken = secretsManager("not json");
    await expect(new TokenSecret("s", broken.client).set("a", keyOf("a"), "b")).rejects.toThrow("not a JSON object");
    expect(broken.state.writes).toBe(0);
  });
});
