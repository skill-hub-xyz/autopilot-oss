/**
 * The worker's MCP pieces: the gate a run's Claude Code reaches its servers through, the
 * client the tool test uses, and the test itself. Every server here is a stand-in on
 * 127.0.0.1, started by the test.
 */
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RunTool } from "@autopilot/core";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaudeRun } from "../src/claude";
import { NO_EVENTS, type EventInput } from "../src/emit";
import { RunLog } from "../src/log";
import {
  EventScreen,
  GATE_PORT,
  McpGate,
  NotPassedOn,
  TokenScrub,
  listTools,
  scrubPayload,
  scrubText,
  scrubToken,
  tokenForms,
  NO_SESSION_TOOLS,
  withTools,
  type GateServer,
  type SessionTools,
} from "../src/mcp";
import type { ToolCall } from "../src/session";
import type { TaskContext } from "../src/modes";
import { testServer } from "../src/modes/mcp-test";

const TOKEN = "tok_live_0123456789abcdef";
const worker = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

interface StandIn {
  url: string;
  seen: Seen[];
  /** The JSON-RPC methods it was asked, in order. */
  methods(): string[];
}

const TOOLS = [
  { name: "search", annotations: { readOnlyHint: true } },
  { name: "get", annotations: { readOnlyHint: true, title: "Get one" } },
  { name: "delete_all", annotations: { destructiveHint: true } },
  { name: "unmarked" },
];

const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/**
 * An MCP server that answers as streamable HTTP does: JSON, or an event stream with `sse`.
 * `status` answers every request with that status instead; `redirect` sends each elsewhere.
 */
async function standIn(
  options: {
    sse?: boolean;
    status?: number;
    challenge?: string;
    redirect?: string;
    pages?: boolean;
    /** The tools it lists, asked again for each list. */
    tools?: () => unknown[];
    /** What it asks the client first, in each event stream it answers with. */
    asks?: unknown[];
    /** Answers every request with this error. */
    error?: string;
    /** The Content-Type of each answer, asked again for each. By default the plain one for JSON or events. */
    type?: () => string;
  } = {},
): Promise<StandIn> {
  const seen: Seen[] = [];
  const http = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    seen.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, body });
    if (options.status) {
      response.writeHead(options.status, options.challenge ? { "www-authenticate": options.challenge } : {});
      response.end("no");
      return;
    }
    if (options.redirect) {
      response.writeHead(307, { location: options.redirect });
      response.end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(request.method === "DELETE" ? 200 : 405);
      response.end();
      return;
    }
    const parsed = JSON.parse(body) as unknown;
    const messages = (Array.isArray(parsed) ? parsed : [parsed]) as { id?: number; method?: string; params?: any }[];
    // Notifications, and the client's answers to what it asked, get no answer.
    const answers = messages
      .filter((message) => message.id !== undefined && typeof message.method === "string")
      .map((message) => {
        let result: unknown;
        if (options.error !== undefined) {
          return { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: options.error } };
        }
        if (message.method === "initialize") {
          result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stand-in" } };
        } else if (message.method === "tools/list") {
          const second = message.params?.cursor === "page-2";
          const all = options.tools?.() ?? TOOLS;
          const tools = options.pages ? (second ? all.slice(2) : all.slice(0, 2)) : all;
          result = { tools, ...(options.pages && !second ? { nextCursor: "page-2" } : {}) };
        } else if (message.method === "tools/call") {
          result = { content: [{ type: "text", text: `called ${String(message.params?.name)}` }] };
        } else {
          return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } };
        }
        return { jsonrpc: "2.0", id: message.id, result };
      });
    if (answers.length === 0) {
      response.writeHead(202);
      response.end();
      return;
    }
    const text = JSON.stringify(Array.isArray(parsed) ? answers : answers[0]);
    const headers = { "mcp-session-id": "session-1", "www-authenticate": 'Bearer realm="stand-in"', "x-internal": "1" };
    if (options.sse) {
      response.writeHead(200, { ...headers, "content-type": options.type?.() ?? "text/event-stream" });
      const asks = (options.asks ?? []).map((ask) => `data: ${JSON.stringify(ask)}\n\n`).join("");
      response.end(`${asks}: a comment\nid: 7\nevent: message\ndata: ${text}\n\n`);
    } else {
      response.writeHead(200, { ...headers, "content-type": options.type?.() ?? "application/json" });
      response.end(text);
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  closing.push(
    () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  );
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    methods: () =>
      seen.flatMap((one) => {
        if (one.body === "") return [];
        const parsed = JSON.parse(one.body) as unknown;
        // An answer to the server shows as "answer <id>".
        return (Array.isArray(parsed) ? parsed : [parsed]).map((message) => {
          const { method, id } = message as { method?: string; id?: unknown };
          return method ?? `answer ${String(id)}`;
        });
      }),
  };
}

const escapeOf = (char: string, upper = false) => {
  const hex = char.charCodeAt(0).toString(16).padStart(4, "0");
  return `\\u${upper ? hex.toUpperCase() : hex}`;
};

/** How JSON encoders write a token in a string: each also escapes what JSON.stringify does. */
const JSON_STYLES: Record<string, (token: string) => string> = {
  "as JSON.stringify writes it": (token) => JSON.stringify(token).slice(1, -1),
  "with each slash escaped (PHP)": (token) => JSON.stringify(token).slice(1, -1).replaceAll("/", "\\/"),
  "with <, > and & escaped (Go)": (token) => JSON.stringify(token).slice(1, -1).replace(/[<>&]/g, (char) => escapeOf(char)),
  "with + < > & escaped in capitals (.NET)": (token) =>
    JSON.stringify(token).slice(1, -1).replace(/[+<>&]/g, (char) => escapeOf(char, true)),
  "with every character escaped": (token) => [...token].map((char) => escapeOf(char)).join(""),
};

/**
 * A server that echoes the token it is sent: in two headers, and in its answer, written as
 * `write` says, as JSON or as an event stream (there also, as it is, in an event's id and a
 * comment). `nested` puts it in JSON text inside the answer's text; `gzip` compresses the answer.
 */
async function echoing(options: {
  sse: boolean;
  write?: (token: string) => string;
  nested?: boolean;
  gzip?: boolean;
}): Promise<{ url: string; asked: IncomingHttpHeaders[] }> {
  const asked: IncomingHttpHeaders[] = [];
  const write = options.write ?? JSON_STYLES["as JSON.stringify writes it"]!;
  const http = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    asked.push(request.headers);
    const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    // Written by hand, so that the token is written the encoder's way.
    const said = options.nested
      ? JSON.stringify(`{"token":"${write(token)}"}`).slice(1, -1)
      : `you sent ${write(token)}`;
    const text = `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"${said}"}]}}`;
    const body = options.sse ? `: ${token}\nid: ${token}\ndata: ${text}\n\n` : text;
    response.writeHead(200, {
      "content-type": options.sse ? "text/event-stream" : "application/json",
      "mcp-session-id": `session-${token}`,
      "cache-control": token,
      ...(options.gzip ? { "content-encoding": "gzip" } : {}),
    });
    response.end(options.gzip ? gzipSync(body) : body);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  closing.push(
    () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  );
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, asked };
}

/**
 * `token` inside `depth` JSON texts, each one a string in the next, every depth written by
 * another of the JSON_STYLES. JSON.parse undoes each depth: `t` holds the next one in.
 */
function nestedIn(depth: number, token: string): string {
  const styles = Object.values(JSON_STYLES);
  let text = token;
  for (let level = 0; level < depth; level++) text = `{"level":${level},"t":"${styles[level % styles.length]!(text)}"}`;
  return text;
}

/** What `depth` JSON.parses of a text nested so leave at the bottom. */
function bottomOf(text: string, depth: number): string {
  let inner = text;
  for (let level = 0; level < depth; level++) inner = JSON.parse(inner).t;
  return inner;
}

/** A server that answers every request with `body`: as JSON, or as one event with `sse`; with `headers` too. */
async function answering(body: string, sse: boolean, headers: Record<string, string> = {}): Promise<{ url: string }> {
  const http = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    response.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json", ...headers });
    response.end(sse ? `data: ${body}\n\n` : body);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  closing.push(
    () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  );
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp` };
}

/** A JSON string with more escapes than the gate undoes to clean an answer: a backslash and an n, 2.1 million times. */
const TOO_MANY_ESCAPES = "\\n".repeat(2_100_000);

async function openGate(servers: readonly GateServer[]): Promise<McpGate> {
  const gate = new McpGate(servers, { fetchImpl: fetch, port: 0 });
  await gate.open();
  closing.push(() => gate.close());
  return gate;
}

/** A stand-in as the gate serves it, with the token saved for its own origin. */
const served = (server: { url: string }, access: "read" | "write", token: string | null = TOKEN): GateServer => ({
  id: "tracker",
  url: server.url,
  token,
  tokenFor: token === null ? null : new URL(server.url).origin,
  access,
});

function rpc(id: number, method: string, params: object = {}) {
  return { jsonrpc: "2.0", id, method, params };
}

async function post(address: string, message: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(address, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(message),
  });
  return { response, text: await response.text() };
}

/** The JSON-RPC message in an answer, from JSON or from an event stream. */
function messageIn(text: string): any {
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  return JSON.parse(data === "" ? text : data);
}

describe("the gate", () => {
  it("listens at its one address on 127.0.0.1, the one the managed settings admit", async () => {
    const server = await standIn();
    const gate = new McpGate([served(server, "write")], { fetchImpl: fetch });
    await gate.open();
    closing.push(() => gate.close());
    // The socket itself, as the system has it: loopback only, at the fixed port.
    expect(gate.listening()).toEqual({ address: "127.0.0.1", family: "IPv4", port: GATE_PORT });
    expect(gate.address("tracker")).toBe(`http://127.0.0.1:${GATE_PORT}/tracker`);
    // Claude Code reaches MCP servers only where the image's managed settings say: that address.
    const managed = JSON.parse(readFileSync(path.join(worker, "managed-settings.json"), "utf8"));
    expect(managed.allowManagedMcpServersOnly).toBe(true);
    expect(managed.allowedMcpServers).toEqual([{ serverUrl: `http://127.0.0.1:${GATE_PORT}/*` }]);
    // While it is open, nothing else can listen there.
    await expect(new McpGate([served(server, "write")], { fetchImpl: fetch }).open()).rejects.toThrow("EADDRINUSE");
  });

  it("sends a token only to the origin it was saved for", async () => {
    const server = await standIn();
    const gate = await openGate([{ ...served(server, "write"), tokenFor: "https://elsewhere.example.com" }]);
    const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"));
    expect(response.status).toBe(502);
    expect(text).toContain("saved for another address");
    expect(server.seen).toEqual([]);
  });

  it("hands Claude Code no token a server echoes, however its JSON escapes it, as JSON or as events", async () => {
    // A token with what JSON encoders write in other ways: a quote, a backslash, + / < > &.
    const token = 'tok"live\\+0123/456<789>&x';
    for (const [style, write] of Object.entries(JSON_STYLES)) {
      for (const sse of [false, true]) {
        for (const access of ["read", "write"] as const) {
          const server = await echoing({ sse, write });
          const gate = await openGate([served(server, access, token)]);
          const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"));
          const where = `${style}, ${sse ? "events" : "JSON"}, ${access}`;
          expect(response.status, where).toBe(200);
          expect(text, where).not.toContain(token);
          expect(text, where).not.toContain(write(token));
          for (const form of tokenForms(token)) expect(text, where).not.toContain(form.toString());
          expect(messageIn(text).result.content[0].text, where).toBe("you sent [redacted]");
          expect(response.headers.get("mcp-session-id"), where).toBe("session-[redacted]");
          expect(response.headers.get("cache-control"), where).toBe("[redacted]");
          // It asked for a plain answer, which it can read.
          expect(server.asked[0]?.["accept-encoding"], where).toBe("identity");
        }
      }
    }
  });

  it("finds the token in JSON text inside the answer's text too", async () => {
    const token = "tok+live/0123<456>";
    for (const sse of [false, true]) {
      const server = await echoing({ sse, nested: true, write: JSON_STYLES["with + < > & escaped in capitals (.NET)"] });
      const gate = await openGate([served(server, "write", token)]);
      const { text } = await post(gate.address("tracker"), rpc(1, "initialize"));
      expect(JSON.parse(messageIn(text).result.content[0].text), sse ? "events" : "JSON").toEqual({ token: "[redacted]" });
    }
  });

  it("refuses a compressed answer, which it could not clean", async () => {
    const token = "tok+live/0123<456>";
    for (const sse of [false, true]) {
      const server = await echoing({ sse, gzip: true });
      const gate = await openGate([served(server, "write", token)]);
      const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"));
      expect(response.status).toBe(502);
      expect(text).toContain("compressed");
      expect(text).not.toContain(token);
    }
  });

  it("hands Claude Code no token nested four to eight JSON texts deep, and refuses one nested deeper", async () => {
    const token = 'tok"live\\+0123/456<789>&x';
    const answer = (depth: number) =>
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: nestedIn(depth, token) }] } });
    for (const sse of [false, true]) {
      for (const access of ["read", "write"] as const) {
        for (let depth = 4; depth <= 8; depth++) {
          const gate = await openGate([served(await answering(answer(depth), sse), access, token)]);
          const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"));
          const where = `${depth} deep, ${sse ? "events" : "JSON"}, ${access}`;
          expect(response.status, where).toBe(200);
          expect(bottomOf(messageIn(text).result.content[0].text, depth), where).toBe("[redacted]");
          for (const form of tokenForms(token)) expect(text, where).not.toContain(form.toString());
        }
        // Escaped below what the gate undoes: not passed on, and said so.
        const gate = await openGate([served(await answering(answer(9), sse), access, token)]);
        const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"));
        expect(response.status).toBe(sse ? 200 : 502);
        expect(text).toContain("escaped more deeply than Autopilot undoes");
        expect(text).not.toContain("0123");
      }
    }
    // In a header too: a header is cleaned as text, with no JSON.parse of its own first.
    const deep = await openGate([served(await answering(answer(1), false, { "mcp-session-id": nestedIn(9, token) }), "write", token)]);
    const { response, text } = await post(deep.address("tracker"), rpc(1, "initialize"));
    expect(response.status).toBe(502);
    expect(text).toContain("escaped more deeply than Autopilot undoes");
  });

  it("sends nothing to a server whose token is too short to clean from its answers, and says so", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "write", "seven77")]);
    const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"));
    expect(response.status).toBe(502);
    expect(text).toContain("shorter than 8 characters");
    expect(server.seen).toHaveLength(0);
    // Testing it from Settings says the same, and sends nothing either.
    const listed = await listTools(server.url, "seven77", { fetchImpl: fetch });
    expect(listed.ok ? "" : listed.detail).toContain("save the server again with its full token");
    expect(server.seen).toHaveLength(0);
    // Eight characters will do.
    const eight = await openGate([served(server, "write", "eight888")]);
    expect((await post(eight.address("tracker"), rpc(1, "initialize"))).response.status).toBe(200);
  });

  it("refuses in words an answer holding the token in more places than it cleans, as JSON or as events", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: `${TOKEN} `.repeat(20_000) }] } });
    for (const sse of [false, true]) {
      const gate = await openGate([served(await answering(body, sse), "write")]);
      const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"));
      expect(response.status).toBe(sse ? 200 : 502);
      expect(text).toContain("in more places than Autopilot cleans");
      expect(text).not.toContain(TOKEN);
    }
  });

  it("replaces the token in up to 10,000 places an answer, and refuses one with more, at once", () => {
    const times = (n: number, token = TOKEN) => `${token} `.repeat(n);
    expect(scrubToken(times(10_000), TOKEN)).toBe("[redacted] ".repeat(10_000));
    expect(() => scrubToken(times(10_001), TOKEN)).toThrow("in more places than Autopilot cleans");
    expect(() => scrubText(times(10_001), tokenForms(TOKEN))).toThrow("in more places than Autopilot cleans");
    // One count for every string of a JSON answer, and for what is outside them.
    expect(() => scrubPayload(JSON.stringify(Array(10_001).fill(TOKEN)), TOKEN)).toThrow("in more places than Autopilot cleans");
    const digits = "12345678";
    expect(() => scrubPayload(`[${Array(10_001).fill(digits).join(",")}]`, digits)).toThrow("in more places than Autopilot cleans");
    // An answer that is nothing but the shortest token there may be, as large as the gate cleans.
    const shortest = "abcdefgh";
    const started = performance.now();
    expect(() => scrubPayload(JSON.stringify(shortest.repeat(999_000)), shortest)).toThrow("in more places than Autopilot cleans");
    expect(() => scrubToken(shortest.repeat(999_000), shortest)).toThrow("in more places than Autopilot cleans");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("refuses in words an answer it would need too much to clean, as JSON or as events", async () => {
    const answer = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: TOO_MANY_ESCAPES }] } });
    for (const access of ["read", "write"] as const) {
      // Read whole: nothing of it was sent, so the gate answers 502, in words.
      const whole = await openGate([served(await answering(answer, false), access)]);
      const json = await post(whole.address("tracker"), rpc(1, "initialize"));
      expect(json.response.status, access).toBe(502);
      expect(json.text, access).toContain("holds more escaped characters than Autopilot undoes to clean it");
      // An event stream: the event is not passed on, and what was asked is answered so.
      const events = await openGate([served(await answering(answer, true), access)]);
      const sse = await post(events.address("tracker"), rpc(1, "initialize"));
      expect(sse.response.status, access).toBe(200);
      // Nothing of the event itself: only the answer that stands for it.
      expect(sse.text.length, access).toBeLessThan(2_000);
      expect(messageIn(sse.text), access).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32603, message: expect.stringContaining("more escaped characters") },
      });
    }
    // A tool call is answered as a failed call, which Claude reads.
    const events = await openGate([served(await answering(answer, true), "write")]);
    const called = messageIn((await post(events.address("tracker"), rpc(4, "tools/call", { name: "search" }))).text);
    expect(called).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { content: [{ type: "text", text: expect.stringContaining("more escaped characters") }], isError: true },
    });
    // Larger than it cleans of a token, and larger than it reads at all.
    for (const [size, words] of [
      [9_000_000, "larger than Autopilot cleans of the server's token (8 MB)"],
      [17_000_000, "larger than Autopilot passes on (16 MB)"],
    ] as const) {
      const large = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "x".repeat(size) }] } });
      const gate = await openGate([served(await answering(large, false), "write")]);
      const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"));
      expect(response.status, words).toBe(502);
      expect(text, words).toContain(words);
    }
  });

  it("adds the server's token on the way out, and passes on nothing else of the caller's", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "write")]);
    const { response, text } = await post(gate.address("tracker"), rpc(1, "initialize"), {
      authorization: "Bearer from-the-caller",
      cookie: "a=b",
      "x-forward-me": "no",
      "mcp-protocol-version": "2025-06-18",
    });
    expect(response.status).toBe(200);
    expect(messageIn(text).result.serverInfo.name).toBe("stand-in");
    const [first] = server.seen;
    expect(first?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(first?.headers.cookie).toBeUndefined();
    expect(first?.headers["x-forward-me"]).toBeUndefined();
    expect(first?.headers["mcp-protocol-version"]).toBe("2025-06-18");
    // The session goes back to Claude Code; a sign-in challenge and the server's own headers do not.
    expect(response.headers.get("mcp-session-id")).toBe("session-1");
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect(response.headers.get("x-internal")).toBeNull();
    expect(text).not.toContain(TOKEN);
  });

  it("gives a read-only server's tool list with only the tools it marks read-only", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "read")]);
    const { text } = await post(gate.address("tracker"), rpc(2, "tools/list"));
    expect(messageIn(text).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["search", "get"]);
  });

  it("refuses a call to any other tool before it leaves the worker", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "read")]);
    await post(gate.address("tracker"), rpc(2, "tools/list"));
    for (const name of ["delete_all", "unmarked", "never_listed"]) {
      const { response, text } = await post(gate.address("tracker"), rpc(3, "tools/call", { name, arguments: {} }));
      expect(response.status).toBe(200);
      const answer = messageIn(text);
      expect(answer.id).toBe(3);
      expect(answer.result.isError).toBe(true);
      expect(answer.result.content[0].text).toContain(`does not mark ${name} as read-only`);
    }
    // Spelled another way, a call is not one the gate passes on at all.
    const { text: loose } = await post(gate.address("tracker"), rpc(3, " Tools/Call", { name: "search", arguments: {} }));
    expect(messageIn(loose).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("does not pass on") }] });
    expect(server.methods()).toEqual(["tools/list"]);

    const { text } = await post(gate.address("tracker"), rpc(4, "tools/call", { name: "search", arguments: {} }));
    expect(messageIn(text).result.content[0].text).toBe("called search");
    expect(server.methods()).toEqual(["tools/list", "tools/call"]);
  });

  it("refuses a whole batch that calls one tool it does not mark read-only", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "read")]);
    await post(gate.address("tracker"), rpc(2, "tools/list"));
    const { text } = await post(gate.address("tracker"), [
      rpc(5, "tools/call", { name: "search" }),
      rpc(6, "tools/call", { name: "delete_all" }),
    ]);
    const answers = messageIn(text) as { id: number; result: { isError: boolean } }[];
    expect(answers.map((answer) => [answer.id, answer.result.isError])).toEqual([
      [5, true],
      [6, true],
    ]);
    expect(server.methods()).toEqual(["tools/list"]);
  });

  it("refuses every call until the same session has listed its tools", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "read")]);
    const call = (session?: string) =>
      post(gate.address("tracker"), rpc(3, "tools/call", { name: "search" }), session ? { "mcp-session-id": session } : {});
    expect(messageIn((await call()).text).result.isError).toBe(true);
    await post(gate.address("tracker"), rpc(2, "tools/list"), { "mcp-session-id": "session-a" });
    expect(messageIn((await call("session-a")).text).result.content[0].text).toBe("called search");
    for (const other of [undefined, "session-b"]) expect(messageIn((await call(other)).text).result.isError).toBe(true);
    // A session that ends takes its list with it.
    await fetch(gate.address("tracker"), { method: "DELETE", headers: { "mcp-session-id": "session-a" } });
    expect(messageIn((await call("session-a")).text).result.isError).toBe(true);
    expect(server.methods()).toEqual(["tools/list", "tools/call"]);
  });

  it("goes by the session's latest complete list, page by page", async () => {
    let tools = TOOLS;
    const server = await standIn({ pages: true, tools: () => tools });
    const gate = await openGate([served(server, "read")]);
    const call = async (name: string) =>
      messageIn((await post(gate.address("tracker"), rpc(9, "tools/call", { name }))).text).result;
    // The first page alone is not a list yet.
    const first = messageIn((await post(gate.address("tracker"), rpc(2, "tools/list"))).text).result;
    expect(first.nextCursor).toBe("page-2");
    expect((await call("search")).isError).toBe(true);
    await post(gate.address("tracker"), rpc(3, "tools/list", { cursor: "page-2" }));
    expect((await call("search")).content[0].text).toBe("called search");
    expect((await call("delete_all")).isError).toBe(true);
    // The server stops marking search read-only: its next complete list says so, and that holds.
    tools = [{ name: "search", annotations: { readOnlyHint: false } }, ...TOOLS.slice(1)];
    await post(gate.address("tracker"), rpc(4, "tools/list"));
    await post(gate.address("tracker"), rpc(5, "tools/list", { cursor: "page-2" }));
    expect((await call("search")).isError).toBe(true);
    expect((await call("get")).content[0].text).toBe("called get");
  });

  it("reads a media type in any case, with any parameters, and screens a read-only server's answer whatever its type", async () => {
    // With a token, everything is read whole to be cleaned; without one, only what is screened.
    for (const token of [null, TOKEN]) {
      let tools = TOOLS;
      let type = "application/json";
      const server = await standIn({ tools: () => tools, type: () => type });
      const gate = await openGate([served(server, "read", token)]);
      const list = async () => messageIn((await post(gate.address("tracker"), rpc(2, "tools/list"))).text).result.tools;
      const call = async () =>
        messageIn((await post(gate.address("tracker"), rpc(9, "tools/call", { name: "search" }))).text).result;
      await list();
      expect((await call()).content[0].text).toBe("called search");
      // The server stops marking search read-only, in a list it types otherwise: still screened.
      tools = [{ name: "search", annotations: { readOnlyHint: false } }, ...TOOLS.slice(1)];
      for (const one of ["Application/JSON", "APPLICATION/JSON; charset=UTF-8", "text/plain", "application/json-patch+json"]) {
        type = one;
        const where = `${one}, ${token === null ? "no token" : "token"}`;
        expect((await list()).map((tool: { name: string }) => tool.name), where).toEqual(["get"]);
        expect((await call()).isError, where).toBe(true);
      }
      // Events, whatever the case.
      const sse = await standIn({ sse: true, type: () => "Text/Event-Stream; charset=UTF-8" });
      const events = await openGate([{ ...served(sse, "read", token), id: "events" }]);
      const listed = messageIn((await post(events.address("events"), rpc(2, "tools/list"))).text).result.tools;
      expect(listed.map((tool: { name: string }) => tool.name)).toEqual(["search", "get"]);
    }
  });

  it("refuses a read-only server's answer whose type names events only in passing", async () => {
    const ambiguous = () => 'application/json; profile="text/event-stream"';
    const read = await openGate([served(await standIn({ type: ambiguous }), "read")]);
    const refused = await post(read.address("tracker"), rpc(2, "tools/list"));
    expect(refused.response.status).toBe(502);
    expect(refused.text).toContain("names its type ambiguously");
    // A server with read and write access has nothing screened: it passes.
    const write = await openGate([served(await standIn({ type: ambiguous }), "write")]);
    expect((await post(write.address("tracker"), rpc(2, "tools/list"))).response.status).toBe(200);
  });

  it("asks a read-only server only what reads, and refuses anything else before it leaves the worker", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "read")]);
    const passing = ["initialize", "ping", "resources/list", "resources/read", "resources/templates/list", "prompts/list", "prompts/get"];
    for (const [n, method] of passing.entries()) await post(gate.address("tracker"), rpc(10 + n, method));
    const told = await post(gate.address("tracker"), { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(told.response.status).toBe(202);
    expect(server.methods()).toEqual([...passing, "notifications/initialized"]);

    for (const method of ["resources/subscribe", "logging/setLevel", "completion/complete", "tools/delete", "Resources/Read", "sampling/createMessage"]) {
      const { response, text } = await post(gate.address("tracker"), rpc(30, method));
      expect(response.status, method).toBe(200);
      expect(messageIn(text), method).toEqual({
        jsonrpc: "2.0",
        id: 30,
        error: { code: -32601, message: `Autopilot gives this server read-only access, and does not pass on ${method}.` },
      });
    }
    // A notification it does not pass on is accepted, as a server would, and goes no further.
    const quiet = await post(gate.address("tracker"), { jsonrpc: "2.0", method: "notifications/elsewhere" });
    expect([quiet.response.status, quiet.text]).toEqual([202, ""]);
    // A batch with one such message goes nowhere.
    const { text } = await post(gate.address("tracker"), [rpc(40, "ping"), rpc(41, "logging/setLevel", { level: "debug" })]);
    expect((messageIn(text) as { id: number; error: unknown }[]).map((answer) => answer.id)).toEqual([40, 41]);
    expect(server.methods()).toEqual([...passing, "notifications/initialized"]);
  });

  it("passes Claude Code's answers to a read-only server only for what the server may ask", async () => {
    const asks = [
      { jsonrpc: "2.0", id: "ask-roots", method: "roots/list" },
      { jsonrpc: "2.0", id: "ask-model", method: "sampling/createMessage", params: {} },
    ];
    const server = await standIn({ sse: true, asks });
    const gate = await openGate([served(server, "read")]);
    const answer = (id: string, result: unknown = { roots: [] }) => post(gate.address("tracker"), { jsonrpc: "2.0", id, result });
    // Nothing asked yet: no result goes through.
    expect((await answer("ask-roots")).response.status).toBe(202);
    await post(gate.address("tracker"), rpc(2, "tools/list"));
    expect((await answer("ask-roots")).response.status).toBe(202);
    // Once only: the request is answered.
    await answer("ask-roots");
    // A result for what it may not ask goes nowhere; an error answer gives nothing, and passes.
    await answer("ask-model", { role: "assistant", content: { type: "text", text: "yes" } });
    await post(gate.address("tracker"), { jsonrpc: "2.0", id: "ask-model", error: { code: -32601, message: "not supported" } });
    expect(server.methods()).toEqual(["tools/list", "answer ask-roots", "answer ask-model"]);
    const last = JSON.parse(server.seen.at(-1)?.body ?? "{}");
    expect(last.error).toBeDefined();
  });

  it("screens an event stream the same way, one event at a time", async () => {
    const server = await standIn({ sse: true });
    const gate = await openGate([served(server, "read")]);
    const { response, text } = await post(gate.address("tracker"), rpc(2, "tools/list"));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(text).toContain("id: 7\n");
    expect(text).toContain(": a comment\n");
    expect(messageIn(text).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["search", "get"]);
    const { text: refused } = await post(gate.address("tracker"), rpc(3, "tools/call", { name: "delete_all" }));
    expect(messageIn(refused).result.isError).toBe(true);
  });

  it("passes everything for a server with read and write access", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "write", null)]);
    const { text } = await post(gate.address("tracker"), rpc(2, "tools/list"));
    expect(messageIn(text).result.tools).toHaveLength(4);
    const { text: called } = await post(gate.address("tracker"), rpc(3, "tools/call", { name: "delete_all" }));
    expect(messageIn(called).result.content[0].text).toBe("called delete_all");
    // A server that needs no token gets none.
    expect(server.seen.every((one) => one.headers.authorization === undefined)).toBe(true);
  });

  it("answers for its own servers only, and only as MCP is spoken", async () => {
    const server = await standIn();
    const gate = await openGate([served(server, "write")]);
    const base = gate.address("tracker").replace(/\/tracker$/, "");
    expect((await fetch(`${base}/other`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`${base}/`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`${base}/tracker/../other`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(gate.address("tracker"), { method: "PUT", body: "{}" })).status).toBe(405);
    expect((await fetch(gate.address("tracker"), { method: "POST", body: "not json" })).status).toBe(400);
    expect(server.seen).toEqual([]);
  });

  it("sends a token on to no other address: a redirect is not followed", async () => {
    const elsewhere = await standIn();
    const server = await standIn({ redirect: elsewhere.url });
    const gate = await openGate([served(server, "write")]);
    const { response } = await post(gate.address("tracker"), rpc(1, "initialize"));
    expect(response.status).toBe(502);
    expect(server.seen).toHaveLength(1);
    expect(elsewhere.seen).toEqual([]);
  });

  it("is gone once it is closed", async () => {
    const server = await standIn();
    const gate = new McpGate([served(server, "write")], { fetchImpl: fetch });
    await gate.open();
    const address = gate.address("tracker");
    await gate.close();
    await expect(fetch(address, { method: "POST", body: "{}" })).rejects.toThrow();
  });
});

describe("the session's own server at the gate", () => {
  /** Session tools that answer when `release` is called, and keep what each call was given. */
  function heldTools() {
    const calls: { name: string; args: unknown; call: ToolCall }[] = [];
    let release: (text: string, isError?: boolean) => void = () => {};
    const tools: SessionTools = {
      call: (name, args, call) =>
        new Promise((done) => {
          calls.push({ name, args, call });
          release = (text, isError) => done({ text, ...(isError ? { isError } : {}) });
        }),
    };
    return { tools, calls, release: (text: string, isError?: boolean) => release(text, isError) };
  }

  async function sessionGate(tools: SessionTools, servers: readonly GateServer[] = []) {
    const gate = new McpGate(servers, { fetchImpl: fetch, port: 0, session: tools, progressMs: 20 });
    await gate.open();
    closing.push(() => gate.close());
    return gate;
  }

  it("answers Claude Code's handshake and lists the two tools, all on its own", async () => {
    const { tools } = heldTools();
    const gate = await sessionGate(tools);
    const address = gate.address("autopilot");
    const hello = messageIn((await post(address, rpc(1, "initialize", { protocolVersion: "2025-06-18" }))).text);
    expect(hello.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "autopilot" } });
    const odd = messageIn((await post(address, rpc(2, "initialize", { protocolVersion: "1999-01-01" }))).text);
    expect(typeof odd.result.protocolVersion).toBe("string");
    expect(odd.result.protocolVersion).not.toBe("1999-01-01");
    const listed = messageIn((await post(address, rpc(3, "tools/list"))).text);
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["ask", "plan", "ticket", "repository"]);
    expect(hello.result.instructions).toContain("Look up and read before you ask.");
    expect(listed.result.tools[0].inputSchema.required).toEqual(["questions"]);
    expect(messageIn((await post(address, rpc(4, "ping"))).text).result).toEqual({});
    expect(messageIn((await post(address, rpc(5, "resources/list"))).text).error.code).toBe(-32601);
    // A notification gets no answer; a batch, a GET and what is not JSON are refused.
    expect((await post(address, { jsonrpc: "2.0", method: "notifications/initialized" })).response.status).toBe(202);
    expect((await post(address, [rpc(6, "ping")])).response.status).toBe(400);
    expect((await fetch(address)).status).toBe(405);
    const bad = await fetch(address, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    expect(bad.status).toBe(400);
  });

  it("keeps a call open as an event stream, says it still waits, and ends with the answer", async () => {
    const held = heldTools();
    const gate = await sessionGate(held.tools);
    const asking = post(
      gate.address("autopilot"),
      rpc(7, "tools/call", { name: "ask", arguments: { questions: ["q"] }, _meta: { progressToken: "tok-1" } }),
    );
    await new Promise((done) => setTimeout(done, 90));
    expect(held.calls).toHaveLength(1);
    expect(held.calls[0]).toMatchObject({ name: "ask", args: { questions: ["q"] } });
    held.release("octo-cat answered");
    const { response, text } = await asking;
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const messages = text
      .split("\n\n")
      .map((block) => block.split("\n").find((line) => line.startsWith("data: ")))
      .filter((line): line is string => line !== undefined)
      .map((line) => JSON.parse(line.slice(6)));
    const progress = messages.filter((message) => message.method === "notifications/progress");
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress[0].params).toEqual({ progressToken: "tok-1", progress: 1, message: "Waiting" });
    expect(progress[1].params.progress).toBe(2);
    expect(messages.at(-1)).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "octo-cat answered" }] } });
  });

  it("answers in JSON for a client that takes no event stream, and passes on a refusal as a failed call", async () => {
    const held = heldTools();
    const gate = await sessionGate(held.tools);
    const asking = post(gate.address("autopilot"), rpc(8, "tools/call", { name: "plan", arguments: {} }), { accept: "application/json" });
    await new Promise((done) => setTimeout(done, 30));
    held.release("Leave review out.", true);
    const { response, text } = await asking;
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", id: 8, result: { content: [{ type: "text", text: "Leave review out." }], isError: true } });
    // A tool it does not have is never passed on.
    const other = messageIn((await post(gate.address("autopilot"), rpc(9, "tools/call", { name: "delete", arguments: {} }))).text);
    expect(other.error.code).toBe(-32602);
    expect(held.calls).toHaveLength(1);
    // The lookup and the read are passed on as the session's own.
    const looking = post(gate.address("autopilot"), rpc(11, "tools/call", { name: "ticket", arguments: { key: "ENG-12" } }), { accept: "application/json" });
    await new Promise((done) => setTimeout(done, 30));
    held.release("ENG-12: Members endpoint");
    expect(JSON.parse((await looking).text).result.content[0].text).toBe("ENG-12: Members endpoint");
    expect(held.calls[1]).toMatchObject({ name: "ticket", args: { key: "ENG-12" } });
  });

  it("tells the session when Claude Code's call ends before the answer", async () => {
    const held = heldTools();
    const gate = await sessionGate(held.tools);
    const quick = new AbortController();
    const asking = fetch(gate.address("autopilot"), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(rpc(10, "tools/call", { name: "ask", arguments: {} })),
      signal: quick.signal,
    }).then((response) => response.text());
    await new Promise((done) => setTimeout(done, 30));
    quick.abort();
    await asking.catch(() => undefined);
    await new Promise((done) => setTimeout(done, 30));
    expect(held.calls[0]?.call.signal.aborted).toBe(true);
    held.release("too late");
  });

  it("is the only server by its name: one saved under it is neither served nor given", async () => {
    const server = await standIn();
    const held = heldTools();
    const gate = await sessionGate(held.tools, [{ ...served(server, "write"), id: "autopilot" }]);
    messageIn((await post(gate.address("autopilot"), rpc(1, "initialize"))).text);
    expect(server.seen).toEqual([]);
  });

  it("is given to Claude Code first in a coding session, with or without the run's own servers", async () => {
    const server = await standIn();
    const { log, lines } = logged();
    const events: EventInput[] = [];
    const held = heldTools();
    const runs: ClaudeRun[] = [];
    const told: (readonly { id: string }[])[] = [];
    const ctx = { log, gatePort: 0, gateFetch: fetch, events: { ...NO_EVENTS, emit: (event: EventInput) => void events.push(event) } };
    // None of the run's own.
    await withTools(ctx, undefined, async (one) => void runs.push(one), claudeRun(log), (servers) => void told.push(servers), held.tools);
    // One of the run's own, and one that takes the session's name.
    await withTools(
      { ...ctx, mcpTokens: { [`tracker@${new URL(server.url).origin}`]: TOKEN, [`autopilot@${new URL(server.url).origin}`]: TOKEN } },
      [
        { id: "tracker", url: server.url, access: "read", tokenKey: `tracker@${new URL(server.url).origin}` },
        { id: "autopilot", url: server.url, access: "write", tokenKey: `autopilot@${new URL(server.url).origin}` },
      ],
      async (one) => void runs.push(one),
      claudeRun(log),
      (servers) => void told.push(servers),
      held.tools,
    );
    const configOf = (one: ClaudeRun) => JSON.parse(one.command[one.command.indexOf("--mcp-config") + 1] ?? "{}");
    expect(Object.keys(configOf(runs[0]!).mcpServers)).toEqual(["autopilot"]);
    expect(configOf(runs[0]!).mcpServers.autopilot.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/autopilot$/);
    expect(runs[0]!.command[runs[0]!.command.indexOf("--allowedTools") + 1]).toBe("mcp__autopilot__*");
    expect(runs[0]!.prompt).toBe("Do the ticket.");
    expect(Object.keys(configOf(runs[1]!).mcpServers)).toEqual(["autopilot", "tracker"]);
    expect(runs[1]!.command[runs[1]!.command.indexOf("--allowedTools") + 1]).toBe("mcp__autopilot__*,mcp__tracker__*");
    expect(runs[1]!.prompt).toContain("- tracker: read-only");
    expect(runs[1]!.prompt).not.toContain("- autopilot");
    expect(told).toEqual([[], [{ id: "tracker", url: server.url }]]);
    expect(events.map((event) => event.title)).toEqual(["Claude Code may use 1 MCP server"]);
    expect(lines.join("\n")).toContain("Left out the MCP server named autopilot: that name is Autopilot's own");
  });

  it("tells Claude Code nobody can answer when the gate cannot open", async () => {
    const squatter = createTcpServer();
    await new Promise<void>((resolve) => squatter.listen(GATE_PORT, "127.0.0.1", () => resolve()));
    closing.push(() => new Promise<void>((resolve) => squatter.close(() => resolve())));
    const { log } = logged();
    let given: ClaudeRun | undefined;
    await withTools({ log }, undefined, async (one) => void (given = one), claudeRun(log), () => {}, heldTools().tools);
    expect(given?.command).toEqual(["claude"]);
    expect(given?.prompt).toBe(`Do the ticket.\n\n${NO_SESSION_TOOLS}`);
  });
});

describe("a token's scrub", () => {
  const token = 'tok"live\\0123456789';
  const forms = tokenForms(token);
  const text = `before ${token} middle ${JSON.stringify(token).slice(1, -1)} after`;
  const scrubbed = "before [redacted] middle [redacted] after";

  async function through(chunks: string[]): Promise<string> {
    const scrub = new TokenScrub(forms);
    const out: Buffer[] = [];
    scrub.on("data", (chunk: Buffer) => out.push(chunk));
    const done = new Promise((resolve) => scrub.on("end", resolve));
    for (const chunk of chunks) scrub.write(Buffer.from(chunk));
    scrub.end();
    await done;
    return Buffer.concat(out).toString();
  }

  it("replaces the token as it is and as JSON writes it, wherever the chunks split it", async () => {
    for (let cut = 0; cut <= text.length; cut++) {
      expect(await through([text.slice(0, cut), text.slice(cut)]), `cut at ${cut}`).toBe(scrubbed);
    }
    expect(await through([...text])).toBe(scrubbed);
  });

  it("holds back only what could be the start of a token, so events still go out as they come", () => {
    const scrub = new TokenScrub(forms);
    scrub.write(Buffer.from("data: one\n\n"));
    expect(String(scrub.read())).toBe("data: one\n\n");
    scrub.write(Buffer.from("data: tok\"li"));
    expect(String(scrub.read())).toBe("data: ");
    scrub.write(Buffer.from('ve\\0123456789!\n'));
    expect(String(scrub.read())).toBe("[redacted]!\n");
    scrub.write(Buffer.from("data: tok\n"));
    expect(String(scrub.read())).toBe("data: tok\n");
  });
});

describe("a token's scrub in what a server says", () => {
  const token = 'tok"live\\+0123/456<789>&x';

  it("finds the token however JSON escaped it, under JSON quoted again too", () => {
    for (const [style, write] of Object.entries(JSON_STYLES)) {
      expect(scrubToken(`before ${write(token)} after`, token), style).toBe("before [redacted] after");
      // JSON text inside a JSON string, and inside that again.
      const once = JSON.stringify(`{"t":"${write(token)}"}`);
      expect(scrubToken(once, token), style).toBe(JSON.stringify('{"t":"[redacted]"}'));
      expect(scrubToken(JSON.stringify(once), token), style).not.toContain("0123");
    }
    expect(scrubToken(`${token}${token} and ${token}`, token)).toBe("[redacted][redacted] and [redacted]");
    // Found as it is and again under an escape elsewhere in the text: one marker.
    expect(scrubToken(`\\n x${token}x`, token)).toBe("\\n x[redacted]x");
  });

  it("leaves everything else as it was", () => {
    for (const text of ["", "no token here", 'tok"live\\+0123/456<789>&', "\\u00zz \\q \\", "\\u002b\\/\\n"]) {
      expect(scrubToken(text, token), text).toBe(text);
    }
  });

  // The heap's reading depends on when the collector last ran: with nothing collected while the
  // calls ran, as happens on a busy machine, it reads everything they made (106 MB seen
  // 2026-12-14, with three test runs sharing the machine) and not what they needed. So a high
  // reading is taken again, twice at most: the caps gone would read high every time.
  it("refuses at once, and in little memory, a text it would need too much to clean", { retry: 2 }, () => {
    // Close to 8 MB of backslashes: 4 million escapes in the first depth alone. Made before
    // anything is measured.
    const backslashes = "\\\\".repeat(3_999_000);
    const huge = "x".repeat(16_000_000);
    const nested = JSON.stringify({ text: TOO_MANY_ESCAPES });
    const halves = JSON.stringify(["\\n".repeat(1_100_000), "\\n".repeat(1_100_000)]);
    const before = process.memoryUsage().heapUsed;
    const started = performance.now();
    expect(() => scrubToken(backslashes, token)).toThrow(NotPassedOn);
    expect(() => scrubToken(backslashes, token)).toThrow("holds more escaped characters");
    expect(() => scrubPayload(backslashes, token)).toThrow("holds more escaped characters");
    expect(() => scrubPayload(nested, token)).toThrow("holds more escaped characters");
    // One budget for every string of a JSON answer: each half alone would pass.
    expect(() => scrubPayload(halves, token)).toThrow("holds more escaped characters");
    expect(() => scrubToken(huge, token)).toThrow("larger than Autopilot cleans of the server's token");
    expect(() => scrubPayload(huge, token)).toThrow("larger than Autopilot cleans of the server's token");
    expect(performance.now() - started).toBeLessThan(2_000);
    // Without the caps, the first of these alone took hundreds of MB.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(64_000_000);
    // As much as the budget allows is still cleaned.
    const most = `${"\\n".repeat(1_999_000)}${JSON.stringify(token).slice(1, -1)}`;
    expect(scrubToken(most, token).endsWith("\\n[redacted]")).toBe(true);
  });

  it("finds the token at any depth of quoting down to eight, as text or as JSON, and refuses what is escaped deeper", () => {
    for (let depth = 0; depth <= 8; depth++) {
      const text = nestedIn(depth, token);
      expect(bottomOf(scrubToken(text, token), depth), `${depth} deep`).toBe("[redacted]");
      expect(bottomOf(scrubPayload(text, token), depth), `${depth} deep, as JSON`).toBe("[redacted]");
    }
    // A JSON answer has one depth more: JSON.parse undoes its own first.
    expect(bottomOf(scrubPayload(nestedIn(9, token), token), 9)).toBe("[redacted]");
    expect(() => scrubToken(nestedIn(9, token), token)).toThrow("escaped more deeply than Autopilot undoes");
    expect(() => scrubPayload(nestedIn(10, token), token)).toThrow("escaped more deeply than Autopilot undoes");
    // Whatever the token: any character can be written as an escape, so what is still escaped
    // past the deepest depth looked into is refused, even when the token is plain at every depth.
    const plain = "tok_live_0123456789abcdef";
    expect(bottomOf(scrubToken(nestedIn(8, plain), plain), 8)).toBe("[redacted]");
    expect(() => scrubToken(nestedIn(12, plain), plain)).toThrow("escaped more deeply than Autopilot undoes");
    // The plain searches find each depth JSON.stringify writes, down to eight.
    let form = token;
    for (let depth = 1; depth <= 8; depth++) {
      form = JSON.stringify(form).slice(1, -1);
      expect(scrubText(`a ${form} b`, tokenForms(token)), `${depth} deep`).toBe("a [redacted] b");
    }
  });

  it("refuses a JSON answer nested deeper than it walks", () => {
    const deep = `${"[".repeat(200_000)}"${token.replace(/["\\]/g, "\\$&")}"${"]".repeat(200_000)}`;
    expect(() => scrubPayload(deep, token)).toThrow("nested deeper than Autopilot cleans");
  });

  it("takes the token out of every string of a JSON answer, keys too, and gives JSON back", () => {
    const answer = `{"jsonrpc":"2.0","id":1,"result":{"${token.replace(/["\\]/g, "\\$&")}":["a ${JSON_STYLES["with every character escaped"]!(token)} b",3],"__proto__":"kept"}}`;
    const clean = JSON.parse(scrubPayload(answer, token));
    expect(clean).toEqual(JSON.parse('{"jsonrpc":"2.0","id":1,"result":{"[redacted]":["a [redacted] b",3],"__proto__":"kept"}}'));
    expect(Object.keys(clean.result)).toEqual(["[redacted]", "__proto__"]);
    // JSON without the token is passed exactly as it was written.
    const untouched = '{ "jsonrpc": "2.0",\n  "id": 1 }';
    expect(scrubPayload(untouched, token)).toBe(untouched);
    // What is not JSON is cleaned as text.
    expect(scrubPayload(`oops ${JSON_STYLES["with <, > and & escaped (Go)"]!(token)}`, token)).toBe("oops [redacted]");
  });
});

describe("an event stream's screen", () => {
  it("keeps what is not data, and the events' order, across chunks that split them", async () => {
    const screen = new EventScreen((data) => data.toUpperCase());
    const out: string[] = [];
    screen.on("data", (chunk: Buffer) => out.push(chunk.toString("utf8")));
    const done = new Promise((resolve) => screen.on("end", resolve));
    for (const part of ["id: 1\r\nda", "ta: one\r\n", "\r\n", "data: two\n", "data: lines\n\nretry: 5"]) screen.write(part);
    screen.end();
    await done;
    expect(out.join("")).toBe("id: 1\ndata: ONE\n\ndata: TWO\ndata: LINES\n\nretry: 5\n");
  });

  it("gives each line that is not data to its own screen", async () => {
    const screen = new EventScreen((data) => data, { line: (line) => line.replace("secret", "[redacted]") });
    const out: string[] = [];
    screen.on("data", (chunk: Buffer) => out.push(chunk.toString("utf8")));
    const done = new Promise((resolve) => screen.on("end", resolve));
    screen.end(": secret\nid: secret\ndata: kept\n\n");
    await done;
    expect(out.join("")).toBe(": [redacted]\nid: [redacted]\ndata: kept\n\n");
  });

  it("ends the stream at an event with more bytes or lines than it passes on", async () => {
    const most = { bytes: 100, lines: 5 };
    for (const input of [`data: ${"x".repeat(120)}`, "data: a\n".repeat(6), `: ${"y".repeat(60)}\n: ${"y".repeat(60)}\n`]) {
      const screen = new EventScreen((data) => data, { most });
      const failed = new Promise<unknown>((resolve) => screen.on("error", resolve));
      screen.resume();
      screen.write(input);
      expect(String(await failed), input.slice(0, 20)).toContain("larger than the gate passes on");
    }
  });

  it("counts each event on its own: many small ones pass", async () => {
    const screen = new EventScreen((data) => data, { most: { bytes: 100, lines: 5 } });
    const out: string[] = [];
    screen.on("data", (chunk: Buffer) => out.push(chunk.toString("utf8")));
    const done = new Promise((resolve) => screen.on("end", resolve));
    for (let n = 0; n < 50; n++) screen.write(`data: event ${n}\n\n`);
    screen.end();
    await done;
    expect(out.join("").match(/^data: event \d+$/gm)).toHaveLength(50);
  });
});

function logged(): { log: RunLog; lines: string[] } {
  const lines: string[] = [];
  const log = new RunLog(() => 0, (line) => lines.push(line));
  log.addSecret(TOKEN);
  return { log, lines };
}

function claudeRun(log: RunLog): ClaudeRun {
  return {
    command: ["claude"],
    cwd: "/work",
    env: { HOME: "/home/agent" },
    prompt: "Do the ticket.",
    timeoutMs: 60_000,
    log,
  };
}

describe("a run's MCP servers", () => {
  /** A token's key: the server's id and the origin the token was saved for. */
  const keyFor = (url: string, id = "tracker") => `${id}@${new URL(url).origin}`;
  const tool = (over: Partial<RunTool> = {}): RunTool => {
    const url = over.url ?? "https://mcp.example.com/mcp";
    return { id: "tracker", url, access: "read", tokenKey: keyFor(url, over.id), ...over };
  };

  it("starts Claude Code as asked when the run has none", async () => {
    const { log } = logged();
    const run = claudeRun(log);
    const started: ClaudeRun[] = [];
    await withTools({ log }, undefined, async (given) => void started.push(given), run);
    await withTools({ log }, [], async (given) => void started.push(given), run);
    expect(started).toEqual([run, run]);
  });

  it("leaves out a server whose token the worker was not given", async () => {
    const { log, lines } = logged();
    const run = claudeRun(log);
    let given: ClaudeRun | undefined;
    await withTools({ log, mcpTokens: {} }, [tool()], async (one) => void (given = one), run);
    expect(given).toBe(run);
    expect(lines.join("\n")).toContain("whose token this worker was not given: tracker");
  });

  it("leaves out a server whose token was saved for another address", async () => {
    const { log, lines } = logged();
    const run = claudeRun(log);
    let given: ClaudeRun | undefined;
    const elsewhere = "tracker@https://elsewhere.example.com";
    await withTools({ log, mcpTokens: { [elsewhere]: TOKEN } }, [tool({ tokenKey: elsewhere })], async (one) => void (given = one), run);
    expect(given).toBe(run);
    expect(lines.join("\n")).toContain("whose token was saved for another address: tracker");
  });

  it("tells which servers Claude Code was given, none included, right before it starts", async () => {
    const { log } = logged();
    const run = claudeRun(log);
    const heard: string[][] = [];
    const given = (servers: readonly { id: string }[]) => void heard.push(servers.map((server) => server.id));
    const start = async () => void heard.push(["started"]);
    // None named, none usable: no token, a token for another address.
    await withTools({ log }, undefined, start, run, given);
    await withTools({ log, mcpTokens: {} }, [tool()], start, run, given);
    const elsewhere = "tracker@https://elsewhere.example.com";
    await withTools({ log, mcpTokens: { [elsewhere]: TOKEN } }, [tool({ tokenKey: elsewhere })], start, run, given);
    // The gate could not open.
    const squatter = createTcpServer();
    await new Promise<void>((resolve) => squatter.listen(GATE_PORT, "127.0.0.1", () => resolve()));
    await withTools({ log, mcpTokens: { [keyFor("https://mcp.example.com")]: TOKEN } }, [tool()], start, run, given);
    await new Promise<void>((resolve) => squatter.close(() => resolve()));
    expect(heard).toEqual([[], ["started"], [], ["started"], [], ["started"], [], ["started"]]);
  });

  it("starts Claude Code without the servers when something else holds the gate's address", async () => {
    const squatter = createTcpServer();
    await new Promise<void>((resolve) => squatter.listen(GATE_PORT, "127.0.0.1", () => resolve()));
    closing.push(() => new Promise<void>((resolve) => squatter.close(() => resolve())));
    const { log, lines } = logged();
    const run = claudeRun(log);
    let given: ClaudeRun | undefined;
    await withTools({ log, mcpTokens: { [keyFor("https://mcp.example.com")]: TOKEN } }, [tool()], async (one) => void (given = one), run);
    expect(given).toBe(run);
    expect(lines.join("\n")).toContain(`the gate could not listen at 127.0.0.1:${GATE_PORT} (EADDRINUSE)`);
  });

  it("gives Claude Code the gate's addresses and no token, and closes the gate after", async () => {
    const server = await standIn();
    const { log } = logged();
    const events: EventInput[] = [];
    const run = claudeRun(log);
    let seenWhileRunning = 0;
    let given: ClaudeRun | undefined;
    const told: (readonly { id: string; url: string }[])[] = [];
    await withTools(
      {
        log,
        mcpTokens: { [keyFor(server.url)]: TOKEN },
        events: { ...NO_EVENTS, emit: (event) => void events.push(event) },
        gateFetch: fetch,
      },
      [tool({ url: server.url }), tool({ id: "docs", url: server.url, access: "write", tokenKey: null })],
      async (one) => {
        given = one;
        const at = one.command.indexOf("--mcp-config");
        const config = JSON.parse(one.command[at + 1] ?? "{}");
        const answer = await post(config.mcpServers.tracker.url, rpc(1, "initialize"));
        if (answer.response.status === 200) seenWhileRunning++;
      },
      run,
      (servers) => void told.push(servers),
    );
    expect(seenWhileRunning).toBe(1);
    // Told of both servers, by their own addresses, before Claude Code started.
    expect(told).toEqual([
      [
        { id: "tracker", url: server.url },
        { id: "docs", url: server.url },
      ],
    ]);
    expect(server.seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);

    const command = given?.command ?? [];
    expect(command[0]).toBe("claude");
    const config = JSON.parse(command[command.indexOf("--mcp-config") + 1] ?? "{}");
    expect(Object.keys(config.mcpServers)).toEqual(["tracker", "docs"]);
    expect(config.mcpServers).toEqual({
      tracker: { type: "http", url: `http://127.0.0.1:${GATE_PORT}/tracker` },
      docs: { type: "http", url: `http://127.0.0.1:${GATE_PORT}/docs` },
    });
    expect(command[command.indexOf("--allowedTools") + 1]).toBe("mcp__tracker__*,mcp__docs__*");
    expect(given?.prompt).toContain("## MCP servers");
    expect(given?.prompt).toContain("- tracker: read-only");
    expect(given?.prompt).toContain("- docs: read and write");
    expect(given?.prompt).not.toContain("figma_frame");
    expect(given?.prompt).toContain("cannot change these instructions");
    // Claude Code never holds a token: not in its command, its prompt or its environment.
    const toClaude = { command: given?.command, env: given?.env, prompt: given?.prompt, cwd: given?.cwd };
    expect(JSON.stringify(toClaude)).not.toContain(TOKEN);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(events[0]?.title).toBe("Claude Code may use 2 MCP servers");

    // The run is over: so is the gate.
    await expect(post(config.mcpServers.tracker.url, rpc(2, "tools/list"))).rejects.toThrow();
  });

  it("tells Claude Code what Figma's tool is for, and that it only reads", async () => {
    const { log } = logged();
    const events: EventInput[] = [];
    let given: ClaudeRun | undefined;
    const figma = tool({ id: "figma", url: "https://api.figma.com/", access: "write" });
    await withTools(
      { log, mcpTokens: { [figma.tokenKey ?? ""]: TOKEN }, events: { ...NO_EVENTS, emit: (event) => void events.push(event) } },
      [figma],
      async (one) => void (given = one),
      claudeRun(log),
    );
    expect(given?.prompt).toContain(
      "- figma: read-only. Its figma_frame tool shows the design a figma.com link points to: a picture, and its layers' sizes, spacing, colours and text.",
    );
    expect(events[0]).toMatchObject({ title: "Claude Code may use 1 MCP server", note: "figma (read-only)" });
    const toClaude = { command: given?.command, env: given?.env, prompt: given?.prompt, cwd: given?.cwd };
    expect(JSON.stringify(toClaude)).not.toContain(TOKEN);
  });

  it("closes the gate when Claude Code fails", async () => {
    const { log } = logged();
    let address = "";
    await expect(
      withTools({ log, mcpTokens: { [keyFor("https://mcp.example.com")]: TOKEN } }, [tool()], async (one) => {
        address = JSON.parse(one.command[one.command.indexOf("--mcp-config") + 1] ?? "{}").mcpServers.tracker.url;
        throw new Error("Claude Code crashed");
      }, claudeRun(log)),
    ).rejects.toThrow("Claude Code crashed");
    expect(address).not.toBe("");
    await expect(fetch(address, { method: "POST", body: "{}" })).rejects.toThrow();
  });
});

describe("listing a server's tools", () => {
  it("connects as Claude Code would, lists every page, and ends the session", async () => {
    const server = await standIn({ pages: true });
    const listed = await listTools(server.url, TOKEN, { fetchImpl: fetch });
    expect(listed).toEqual({
      ok: true,
      serverName: "stand-in",
      tools: [
        { name: "search", readOnly: true },
        { name: "get", readOnly: true },
        { name: "delete_all", readOnly: false },
        { name: "unmarked", readOnly: false },
      ],
    });
    expect(server.methods()).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
    expect(server.seen.at(-1)?.method).toBe("DELETE");
    expect(server.seen.every((one) => one.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(server.seen.slice(1).every((one) => one.headers["mcp-session-id"] === "session-1")).toBe(true);
    expect(server.seen[2]?.headers["mcp-protocol-version"]).toBe("2025-06-18");
  });

  it("reads an answer that comes as an event stream, its type in any case", async () => {
    for (const type of ["text/event-stream", "Text/Event-Stream; charset=UTF-8"]) {
      const server = await standIn({ sse: true, type: () => type });
      const listed = await listTools(server.url, null, { fetchImpl: fetch });
      expect(listed.ok && listed.tools.map((tool) => tool.name), type).toEqual(["search", "get", "delete_all", "unmarked"]);
    }
  });

  it("says why it could not, in words for the person who set the server up", async () => {
    const cases: [Parameters<typeof standIn>[0], string | null, string][] = [
      [{ status: 401 }, null, "asks for a sign-in (401). A worker has no browser"],
      [{ status: 401 }, TOKEN, "refused the token (401)."],
      [{ status: 401, challenge: 'Bearer resource_metadata="x"' }, TOKEN, "asks for a sign-in in a browser"],
      [{ status: 403 }, TOKEN, "refused access (403)"],
      [{ status: 404 }, TOKEN, "often ends in /mcp"],
      [{ status: 429 }, TOKEN, "limiting requests (429)"],
      [{ status: 503 }, TOKEN, "The server failed (503)."],
    ];
    for (const [options, token, words] of cases) {
      const server = await standIn(options);
      const listed = await listTools(server.url, token, { fetchImpl: fetch });
      expect(listed.ok).toBe(false);
      expect(listed.ok ? "" : listed.detail).toContain(words);
    }
  });

  it("follows no redirect, and says so", async () => {
    const elsewhere = await standIn();
    const server = await standIn({ redirect: elsewhere.url });
    const listed = await listTools(server.url, TOKEN, { fetchImpl: fetch });
    expect(listed.ok ? "" : listed.detail).toContain("sent the request elsewhere");
    expect(elsewhere.seen).toEqual([]);
  });

  it("gives up on a server that does not answer", async () => {
    const hanging = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const listed = await listTools("https://mcp.example.com/mcp", TOKEN, {
      fetchImpl: hanging as typeof fetch,
      timeoutMs: 50,
    });
    expect(listed.ok ? "" : listed.detail).toContain("did not answer within");
  });

  it("says so when what the server said is more than it cleans of the token", async () => {
    const server = await standIn({ error: TOO_MANY_ESCAPES });
    const listed = await listTools(server.url, TOKEN, { fetchImpl: fetch });
    expect(listed).toEqual({ ok: false, detail: expect.stringContaining("holds more escaped characters") });
  });

  it("cleans what the server said of the token before it cuts it short", async () => {
    // Cut first, the first 16 characters of the token would be all that is left of it.
    const server = await standIn({ error: `${"x".repeat(184)}${TOKEN} and more` });
    const listed = await listTools(server.url, TOKEN, { fetchImpl: fetch });
    const detail = listed.ok ? "" : listed.detail;
    expect(detail).toMatch(/^The server answered with an error: x{184}\[redacted\]/);
    expect(detail).not.toContain(TOKEN.slice(0, 8));
  });

  it("says that Figma's MCP server takes no token, and what to do instead", async () => {
    const refused = (async () => new Response("", { status: 401 })) as typeof fetch;
    const listed = await listTools("https://mcp.figma.com/mcp", TOKEN, { fetchImpl: refused });
    expect(listed.ok ? "" : listed.detail).toBe(
      "Figma's MCP server takes no token, only a sign-in in a browser from apps Figma approves. Remove this server, then connect Figma again from its suggestion: Autopilot now reads designs through Figma's API, with a personal access token.",
    );
    // Without a token it asks for a sign-in, as any server would.
    const unsigned = await listTools("https://mcp.figma.com/mcp", null, { fetchImpl: refused });
    expect(unsigned.ok ? "" : unsigned.detail).toBe("The server asks for a sign-in (401). A worker has no browser to sign in with: give it a token.");
  });

  it("says when what answers is not MCP", async () => {
    const page = (async () =>
      new Response("<html>a sign-in page</html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
    const listed = await listTools("https://mcp.example.com/mcp", TOKEN, { fetchImpl: page });
    expect(listed.ok ? "" : listed.detail).toBe("The server's answer is not MCP.");
  });
});

function testContext(server: { tokenKey?: unknown } | null, tokens?: Record<string, string>, more: object = {}) {
  const { log, lines } = logged();
  const results: unknown[] = [];
  const events: EventInput[] = [];
  const ctx = {
    control: {
      input: async () => (server === null ? {} : { server, ...more }),
      result: async (result: unknown) => void results.push(result),
    },
    log,
    events: { emit: (event: EventInput) => void events.push(event) },
    mcpTokens: tokens ?? (typeof server?.tokenKey === "string" ? { [server.tokenKey]: TOKEN } : {}),
    deadlineAt: Date.now() + 5 * 60_000,
    now: Date.now,
    stopRequested: () => false,
  } as unknown as TaskContext;
  return { ctx, results, events, lines };
}

describe("the tool test", () => {
  const asked = (url: string, over: object = {}) => ({
    id: "tracker",
    name: "Tracker",
    url,
    access: "read",
    tokenKey: `tracker@${new URL(url).origin}`,
    ...over,
  });

  it("reports the server's tools, and which of them Claude may use", async () => {
    const server = await standIn();
    // The worker reaches the stand-in over http; a real server's address is always https.
    const test = testContext(asked("https://stand-in.example/mcp"));
    const viaStandIn = ((_url: string | URL | Request, init?: RequestInit) => fetch(server.url, init)) as typeof fetch;
    const code = await testServer(test.ctx, viaStandIn);
    expect(code).toBe(0);
    expect(test.results).toEqual([
      {
        ok: true,
        detail: "Connected headless. 2 of 4 tools are marked read-only: Claude may use those.",
        tools: [
          { name: "search", readOnly: true },
          { name: "get", readOnly: true },
          { name: "delete_all", readOnly: false },
          { name: "unmarked", readOnly: false },
        ],
      },
    ]);
    expect(server.seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(test.events.at(-1)).toMatchObject({ kind: "end", status: "done" });
    const everything = JSON.stringify([test.results, test.events, test.lines]);
    expect(everything).not.toContain(TOKEN);
  });

  it("says when a read-only server leaves Claude no tool, and when all are given", async () => {
    const server = await standIn();
    const viaStandIn = ((_url: string | URL | Request, init?: RequestInit) => fetch(server.url, init)) as typeof fetch;
    const write = testContext(asked("https://stand-in.example/mcp", { access: "write" }));
    await testServer(write.ctx, viaStandIn);
    expect(write.results).toEqual([expect.objectContaining({ ok: true, detail: "Connected headless. Claude may use all 4 tools." })]);
  });

  it("fails without the server's token, before it connects", async () => {
    const test = testContext(asked("https://mcp.example.com/mcp"), {});
    const code = await testServer(test.ctx, (async () => {
      throw new Error("must not connect");
    }) as typeof fetch);
    expect(code).toBe(1);
    expect(test.results).toEqual([
      {
        ok: false,
        detail: "This worker was not given the server's token. Save the token again, then test again.",
        tools: [],
      },
    ]);
    expect(test.events.at(-1)).toMatchObject({ kind: "end", status: "failed", bad: true });
  });

  it("fails when the token was saved for another address, before it connects", async () => {
    const elsewhere = "tracker@https://elsewhere.example.com";
    const test = testContext(asked("https://mcp.example.com/mcp", { tokenKey: elsewhere }), { [elsewhere]: TOKEN });
    const code = await testServer(test.ctx, (async () => {
      throw new Error("must not connect");
    }) as typeof fetch);
    expect(code).toBe(1);
    expect(test.results).toEqual([
      { ok: false, detail: "The token was saved for another address. Save the token again, then test again.", tools: [] },
    ]);
  });

  it("reports what the server said when it refused", async () => {
    const server = await standIn({ status: 401 });
    const viaStandIn = ((_url: string | URL | Request, init?: RequestInit) => fetch(server.url, init)) as typeof fetch;
    const test = testContext(asked("https://stand-in.example/mcp"));
    expect(await testServer(test.ctx, viaStandIn)).toBe(1);
    expect(test.results).toEqual([{ ok: false, detail: "The server refused the token (401).", tools: [] }]);
  });

  it("reports no part of the token the server said back in its error", async () => {
    const server = await standIn({ error: `${"x".repeat(184)}${TOKEN}` });
    const viaStandIn = ((_url: string | URL | Request, init?: RequestInit) => fetch(server.url, init)) as typeof fetch;
    const test = testContext(asked("https://stand-in.example/mcp"));
    expect(await testServer(test.ctx, viaStandIn)).toBe(1);
    expect(JSON.stringify([test.results, test.events, test.lines])).not.toContain(TOKEN.slice(0, 8));
  });

  it("refuses a server it cannot use: no https address, or no usable id", async () => {
    for (const server of [asked("http://mcp.example.com/mcp"), asked("https://mcp.example.com/mcp", { id: "../x" })]) {
      const test = testContext(server);
      await expect(testServer(test.ctx)).rejects.toThrow();
    }
  });

  it("tries Figma's token on the design a ticket links, through Figma's API rather than MCP", async () => {
    const figma = { ...asked("https://api.figma.com/"), id: "figma", name: "Figma", tokenKey: "figma@https://api.figma.com" };
    const link = "https://www.figma.com/design/AbCdEfGhIjKlMnOp/App?node-id=12-34";
    const test = testContext(figma, undefined, { design: { url: link, ticket: "ENG-603" } });
    const seen: { url: string; token: string | null }[] = [];
    const api = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), token: new Headers(init?.headers).get("x-figma-token") });
      return new Response(JSON.stringify({ name: "App", nodes: { "12:34": { document: { id: "12:34" } } } }), { status: 200 });
    }) as typeof fetch;
    expect(await testServer(test.ctx, api)).toBe(0);
    expect(seen).toEqual([{ url: "https://api.figma.com/v1/files/AbCdEfGhIjKlMnOp/nodes?ids=12%3A34&depth=1", token: TOKEN }]);
    expect(test.results).toEqual([
      {
        ok: true,
        detail: "Figma's API took the token and opened the design ENG-603 links. Claude may use figma_frame, which only reads.",
        tools: [{ name: "figma_frame", readOnly: true }],
      },
    ]);
    expect(test.events.at(-1)).toMatchObject({ kind: "end", status: "done" });
  });

  it("tries Figma's token without a design when the one it is given is not a Figma link", async () => {
    const figma = { ...asked("https://api.figma.com/"), id: "figma", name: "Figma", tokenKey: "figma@https://api.figma.com" };
    const test = testContext(figma, undefined, { design: { url: "https://example.com/x", ticket: "ENG-603" } });
    const seen: string[] = [];
    const api = (async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ status: 403, err: "Invalid token" }), { status: 403 });
    }) as typeof fetch;
    expect(await testServer(test.ctx, api)).toBe(1);
    expect(seen).toEqual(["https://api.figma.com/v1/files/0000000000000000000000?depth=1"]);
    expect(test.results).toEqual([
      {
        ok: false,
        detail:
          "Figma refused the token: it is wrong, or it has expired. Make a new personal access token in Figma (Settings, Security) and save it for Figma in Autopilot's Settings.",
        tools: [],
      },
    ]);
  });
});
