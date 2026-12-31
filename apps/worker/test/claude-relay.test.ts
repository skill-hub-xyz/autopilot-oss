import http from "node:http";
import net from "node:net";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TASK_KINDS } from "@autopilot/core";
import { ClaudeAccess, ClaudeSignIn, claudeCheck, verdictOf } from "../src/claude-access";
import { CLAUDE_API, REFUSED_KEYS, REFUSED_OTHERS, isRelayedPath, startRelay, withoutOAuthBeta, type Relay, type RelaySeen } from "../src/claude-relay";
import { claudeEnv, runClaude, signedInAs } from "../src/claude";
import { UsageTally } from "../src/usage";
import type { EventInput, Events } from "../src/emit";
import { exec, type Exec } from "../src/exec";
import { RunLog } from "../src/log";
import { CLAUDE_KINDS, decideSignIn, needsClaudeToken, runTaskMode, runsClaude, type TaskContext } from "../src/modes";

/**
 * An upstream nobody listens on. Port 1 needs root to listen on, so the connection is always
 * refused. A stopped stand-in's port could be taken by another test's server in the meantime.
 */
const CLOSED_UPSTREAM = "http://127.0.0.1:1";

/** Stands for the real token: made up, and never anywhere but in what the relay sends on. */
const REAL = "sk-ant-oat01-needle-for-the-relay-tests-0123456789";
/** Stands for a real Anthropic API key, in its shape: made up, and put together here so no key-shaped text is in the code. */
const KEY = ["sk", "ant", "api03-needle-for-the-relay-tests-9876543210"].join("-");
/** What Claude Code sends as `anthropic-beta` when it holds a plan's token, as it does behind the relay. */
const CLAUDE_CODE_BETAS = "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14";

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  bytes: number;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void;

/** A stand-in for the Claude API: records what reaches it, and answers as the test says. */
async function standIn(handler: Handler = (_req, res) => res.end("{}")) {
  const seen: Seen[] = [];
  const closed: string[] = [];
  const server = http.createServer((req, res) => {
    const one: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, bytes: 0 };
    seen.push(one);
    req.on("data", (chunk: Buffer) => {
      one.bytes += chunk.length;
    });
    res.on("close", () => {
      if (!res.writableFinished) closed.push(one.url);
    });
    handler(req, res, one);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const stop = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { url: `http://127.0.0.1:${port}`, seen, closed, stop };
}

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((one) => one.close()));
});

async function relayTo(upstream: string, onSeen?: (seen: RelaySeen) => void, token = REAL): Promise<Relay> {
  const relay = await startRelay({ token, upstream, ...(onSeen ? { onSeen } : {}) });
  open.push(relay);
  return relay;
}

async function withStandIn(handler?: Handler) {
  const up = await standIn(handler);
  open.push({ close: up.stop });
  return up;
}

/** A request to the relay, its whole answer read. */
async function ask(
  relay: Relay,
  options: { method?: string; path?: string; auth?: string | null; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const { port } = new URL(relay.url);
  const method = options.method ?? "POST";
  // A body only where there is one to send, and with its length when the method is not POST:
  // Node sends a GET's body with no length, and the server then reads those bytes as a second,
  // broken request on the same connection, whose 400 can land on the next request of a test.
  const body = options.body ?? (method === "POST" ? '{"model":"m"}' : undefined);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: options.path ?? "/v1/messages?beta=true",
        headers: {
          ...(options.auth === null ? {} : { authorization: options.auth ?? `Bearer ${relay.madeUp}` }),
          "content-type": "application/json",
          ...(body === undefined || method === "POST" ? {} : { "content-length": String(Buffer.byteLength(body)) }),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Writes raw bytes to the relay and reads what comes back until it closes. */
function raw(relay: Relay, text: string): Promise<string> {
  const { port } = new URL(relay.url);
  return new Promise((resolve) => {
    const socket = net.connect(Number(port), "127.0.0.1", () => socket.write(text));
    let got = "";
    socket.on("data", (chunk) => {
      got += chunk.toString("utf8");
    });
    socket.on("close", () => resolve(got));
    socket.on("error", () => resolve(got));
    setTimeout(() => socket.destroy(), 2_000).unref();
  });
}

describe("the relay", () => {
  it("sends to the Claude API's own address by default, a constant", () => {
    expect(CLAUDE_API).toBe("https://api.anthropic.com");
    // No setting or environment variable names another: only a test's parameter can.
    const source = readFileSync(path.join(__dirname, "../src/claude-relay.ts"), "utf8");
    expect(source).not.toMatch(/process\.env/);
    expect(source).not.toMatch(/rejectUnauthorized/);
  });

  it("puts the real token in place of the made-up one, and passes the rest of the request on", async () => {
    const up = await withStandIn((_req, res) => res.end('{"ok":true}'));
    const relay = await relayTo(up.url);
    expect(relay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(relay.madeUp).not.toContain(REAL);
    const got = await ask(relay, {
      headers: { "anthropic-beta": "oauth-2025-04-20", "accept-encoding": "gzip, deflate, br, zstd", "x-api-key": "not-passed", "proxy-authorization": "x", host: "elsewhere.example" },
    });
    expect(got.status).toBe(200);
    expect(got.body.toString()).toBe('{"ok":true}');
    expect(up.seen).toHaveLength(1);
    const [one] = up.seen;
    expect(one!.url).toBe("/v1/messages?beta=true");
    expect(one!.headers.authorization).toBe(`Bearer ${REAL}`);
    expect(one!.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(one!.headers["accept-encoding"]).toBe("gzip, deflate, br, zstd");
    expect(one!.headers).not.toHaveProperty("x-api-key");
    expect(one!.headers).not.toHaveProperty("proxy-authorization");
    // Its Host is the upstream's, never the caller's.
    expect(one!.headers.host).toBe(new URL(up.url).host);
    // The count of tokens is passed too.
    expect((await ask(relay, { path: "/v1/messages/count_tokens?beta=true" })).status).toBe(200);
  });

  it("passes the Messages API and paths under it, and nothing that climbs out or starts a batch", async () => {
    const up = await withStandIn((_req, res) => res.end("{}"));
    const relay = await relayTo(up.url);
    const passed = ["/v1/messages", "/v1/messages/count_tokens", "/v1/messages/some_new_path", "/v1/messages/a/b", "/v1/messages/a-1/b_2/c/D?beta=true"];
    for (const where of passed) expect((await ask(relay, { path: where })).status, where).toBe(200);
    expect(up.seen.map((one) => one.url)).toEqual(passed);

    const refused: [string, string][] = [
      ["POST", "/v1/messages/batches"],
      ["POST", "/v1/messages/batches/x/cancel"],
      ["POST", "/v1/messages/batches?beta=true"],
      ["POST", "/v1/messages/Batches"],
      ["POST", "/v1/messages/BATCHES/x/cancel"],
      ["POST", "/v1/messages/../models"],
      ["POST", "/v1/messages/%2e%2e/files"],
      ["POST", "/v1/messages/a.b"],
      ["POST", "/v1/messages//x"],
      ["POST", "/v1/messages/"],
      ["POST", "/v1/messages/a/"],
      ["POST", "/v1/messagesx"],
      ["POST", "/v1/models"],
      ["POST", "/v1/messages/a/b/c/d/e"],
      ["POST", `/v1/messages/${"a".repeat(65)}`],
      ["GET", "/v1/messages/count_tokens"],
      ["GET", "/v1/messages/some_new_path"],
    ];
    for (const [method, where] of refused) expect((await ask(relay, { method, path: where })).status, `${method} ${where}`).toBe(404);
    expect(up.seen).toHaveLength(passed.length);
    expect([...relay.refused.values()].reduce((sum, count) => sum + count, 0)).toBe(refused.length);
    expect([...relay.refused.keys()]).toContain("POST /v1/messages/batches/x/cancel");
    expect([...relay.refused.keys()]).toContain("GET /v1/messages/some_new_path");

    expect(isRelayedPath("/v1/messages")).toBe(true);
    expect(isRelayedPath("/v1/messages/batches_x")).toBe(true);
    expect(isRelayedPath("/v1/messages/batches")).toBe(false);
    expect(isRelayedPath("/V1/messages")).toBe(false);
  });

  it("refuses a wrong or missing made-up token, and never sends the real one", async () => {
    const up = await withStandIn();
    const relay = await relayTo(up.url);
    for (const auth of [null, "Bearer wrong", `Bearer ${relay.madeUp}x`, relay.madeUp, `Bearer ${REAL}`, `bearer ${relay.madeUp}`]) {
      const got = await ask(relay, { auth });
      expect(got.status).toBe(401);
      expect(got.body.toString()).not.toContain(REAL);
    }
    expect(up.seen).toHaveLength(0);
    expect(relay.signInRefused).toBe(6);
  });

  it("refuses every other path and method itself, and counts them", async () => {
    const up = await withStandIn();
    const relay = await relayTo(up.url);
    const tries: [string, string][] = [
      ["GET", "/v1/messages"],
      ["POST", "/v1/models"],
      ["POST", "/v1/messages/batches"],
      ["POST", "/v1/messages/../files"],
      ["POST", "//evil.example/v1/messages"],
      ["GET", "/api/oauth/profile?x=1"],
      ["DELETE", "/v1/messages"],
    ];
    for (const [method, where] of tries) {
      const got = await ask(relay, { method, path: where });
      expect(got.status, `${method} ${where}`).toBe(404);
    }
    expect(up.seen).toHaveLength(0);
    expect([...relay.refused.keys()]).toContain("GET /v1/messages");
    expect([...relay.refused.keys()]).toContain("GET /api/oauth/profile");
    // Never a query in what is counted.
    expect([...relay.refused.keys()].join(" ")).not.toContain("x=1");
  });

  it("refuses CONNECT and an absolute address in the request line", async () => {
    const up = await withStandIn();
    const relay = await relayTo(up.url);
    const connect = await raw(relay, `CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nAuthorization: Bearer ${relay.madeUp}\r\n\r\n`);
    expect(connect).toMatch(/^HTTP\/1\.1 405/);
    const absolute = await raw(
      relay,
      `POST ${up.url}/v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${relay.madeUp}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
    );
    expect(absolute).toMatch(/^HTTP\/1\.1 404/);
    expect(up.seen).toHaveLength(0);
  });

  it("passes a redirect back and never follows it", async () => {
    const elsewhere = await withStandIn();
    const up = await withStandIn((_req, res) => {
      res.writeHead(307, { location: `${elsewhere.url}/v1/messages` });
      res.end();
    });
    const relay = await relayTo(up.url);
    const got = await ask(relay);
    expect(got.status).toBe(307);
    expect(got.headers.location).toBe(`${elsewhere.url}/v1/messages`);
    expect(up.seen).toHaveLength(1);
    expect(elsewhere.seen).toHaveLength(0);
  });

  it("passes every header of the answer, the plan's limits among them, and the body as it came", async () => {
    const zipped = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3, 4, 5]);
    const up = await withStandIn((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": zipped.length,
        "request-id": "req_1",
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "0.37",
        "anthropic-ratelimit-unified-reset": "1700000000",
        "keep-alive": "timeout=5",
      });
      res.end(zipped);
    });
    const relay = await relayTo(up.url);
    const got = await ask(relay);
    expect(got.headers["anthropic-ratelimit-unified-status"]).toBe("allowed");
    expect(got.headers["anthropic-ratelimit-unified-5h-utilization"]).toBe("0.37");
    expect(got.headers["anthropic-ratelimit-unified-reset"]).toBe("1700000000");
    expect(got.headers["request-id"]).toBe("req_1");
    // Not decompressed, not recompressed: the same bytes and the same length.
    expect(got.headers["content-encoding"]).toBe("gzip");
    expect(got.headers["content-length"]).toBe(String(zipped.length));
    expect(got.body.equals(zipped)).toBe(true);
    // A usage-limit answer passes as it is.
    const limited = await withStandIn((_req, res) => {
      res.writeHead(429, { "anthropic-ratelimit-unified-status": "rejected", "retry-after": "60" });
      res.end('{"type":"error"}');
    });
    const second = await relayTo(limited.url);
    const refusedByPlan = await ask(second);
    expect(refusedByPlan.status).toBe(429);
    expect(refusedByPlan.headers["anthropic-ratelimit-unified-status"]).toBe("rejected");
    expect(refusedByPlan.headers["retry-after"]).toBe("60");
  });

  it("streams an answer as it is sent, with no time limit of its own", async () => {
    let next: () => void = () => undefined;
    const sentSecond = new Promise<void>((resolve) => {
      next = resolve;
    });
    const up = await withStandIn((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      void sentSecond.then(() => res.end("event: message_stop\ndata: {}\n\n"));
    });
    const relay = await relayTo(up.url);
    const { port } = new URL(relay.url);
    const chunks: string[] = [];
    const ended = new Promise<void>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/messages", headers: { authorization: `Bearer ${relay.madeUp}` } }, (res) => {
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk.toString());
          // The first event arrived while the upstream still held the second.
          if (chunks.length === 1) setTimeout(next, 300);
        });
        res.on("end", resolve);
        res.on("error", reject);
      });
      req.end("{}");
    });
    await ended;
    expect(chunks[0]).toContain("message_start");
    expect(chunks.join("")).toContain("message_stop");
  });

  it("streams a large body up as it comes", async () => {
    let firstAt = 0;
    const up = await withStandIn((req, res) => {
      req.once("data", () => {
        firstAt = Date.now();
      });
      req.on("end", () => res.end("{}"));
    });
    const relay = await relayTo(up.url);
    const { port } = new URL(relay.url);
    const piece = Buffer.alloc(1_000_000, 0x61);
    let lastWrittenAt = 0;
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/messages", headers: { authorization: `Bearer ${relay.madeUp}` } }, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      req.on("error", reject);
      req.write(piece);
      // The rest comes later: the upstream has its start before the caller is done.
      setTimeout(() => {
        for (let i = 0; i < 4; i += 1) req.write(piece);
        lastWrittenAt = Date.now();
        req.end();
      }, 400);
    });
    expect(up.seen[0]!.bytes).toBe(5_000_000);
    expect(firstAt).toBeGreaterThan(0);
    expect(firstAt).toBeLessThan(lastWrittenAt);
  });

  it("answers 502 in plain words when the upstream cannot be reached, and says why", async () => {
    const gone = { url: CLOSED_UPSTREAM };
    const seen: RelaySeen[] = [];
    const relay = await relayTo(gone.url, (one) => seen.push(one));
    const got = await ask(relay);
    expect(got.status).toBe(502);
    expect(got.body.toString()).toContain("could not reach the Claude API");
    expect(got.body.toString()).not.toContain(REAL);
    expect(seen).toEqual([{ kind: "failed", code: "ECONNREFUSED" }]);
  });

  it("drops the upstream request when the caller goes away", async () => {
    let started: () => void = () => undefined;
    const answering = new Promise<void>((resolve) => {
      started = resolve;
    });
    const up = await withStandIn((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: ping\n\n");
      started();
    });
    const relay = await relayTo(up.url);
    const { port } = new URL(relay.url);
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/messages", headers: { authorization: `Bearer ${relay.madeUp}` } }, (res) => {
      res.once("data", () => req.destroy());
    });
    req.on("error", () => undefined);
    req.end("{}");
    await answering;
    await expect.poll(() => up.closed.length, { timeout: 3_000 }).toBe(1);
  });
});

/** A RunLog that keeps what it prints, and is given no secret: a leaked token would show. */
function plainLog() {
  const lines: string[] = [];
  return { log: new RunLog(Date.now, (line) => lines.push(line)), lines };
}

function heard() {
  const events: EventInput[] = [];
  const told: Events = { phase: () => {}, doing: () => {}, emit: (event) => events.push(event) };
  return { events, told };
}

/** Stands for Claude Code in the check: one request through the relay, as it would send it. */
const oneRequest = async (signIn: ClaudeSignIn): Promise<string> => {
  if (signIn.baseUrl === null) return "exit 1";
  const res = await fetch(`${signIn.baseUrl}/v1/messages?beta=true`, {
    method: "POST",
    headers: { authorization: `Bearer ${signIn.token}`, "content-type": "application/json" },
    body: "{}",
  });
  await res.arrayBuffer();
  return res.ok ? "exit 0" : "exit 1";
};

describe("the task's Claude sign-in", () => {
  it("uses the relay once the upstream answers, and gives claudeEnv no real token", async () => {
    const up = await withStandIn((_req, res) => res.end("{}"));
    const { log, lines } = plainLog();
    const { events, told } = heard();
    const access = ClaudeAccess.relayed({ token: REAL, check: oneRequest, log, events: told, upstream: up.url });
    open.push(access);
    const signIn = await access.signIn();
    expect(await access.signIn()).toBe(signIn);
    expect(signIn.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const env = claudeEnv({ home: "/home/agent", path: "/usr/bin", signIn });
    expect(JSON.stringify(env)).not.toContain(REAL);
    expect(env.ANTHROPIC_BASE_URL).toBe(signIn.baseUrl);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(signIn.token);
    expect(access.fact()).toEqual({ used: true });
    expect(events).toEqual([]);
    expect(up.seen[0]!.headers.authorization).toBe(`Bearer ${REAL}`);
    // A request the relay does not pass is counted, and said as the task ends.
    await fetch(`${signIn.baseUrl}/v1/models`);
    await access.close();
    expect(lines.join("\n")).toContain("GET /v1/models (1)");
    expect(lines.join("\n")).not.toContain(REAL);
  });

  it("counts a usage-limit answer as working", async () => {
    const up = await withStandIn((_req, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end("{}");
    });
    const access = ClaudeAccess.relayed({ token: REAL, check: oneRequest, log: plainLog().log, events: heard().told, upstream: up.url });
    open.push(access);
    expect((await access.signIn()).baseUrl).not.toBeNull();
    expect(access.fact()).toEqual({ used: true });
  });

  it.each([
    [401, "the Claude API refused the sign-in sent through the relay (401)"],
    [403, "the Claude API refused the sign-in sent through the relay (403)"],
  ])("goes the old way when the upstream refuses the sign-in (%i), and says why", async (status, why) => {
    const up = await withStandIn((_req, res) => {
      res.writeHead(status);
      res.end("{}");
    });
    const { log, lines } = plainLog();
    const { events, told } = heard();
    const access = ClaudeAccess.relayed({ token: REAL, check: oneRequest, log, events: told, upstream: up.url });
    open.push(access);
    const signIn = await access.signIn();
    expect(signIn.baseUrl).toBeNull();
    expect(signIn.token).toBe(REAL);
    expect(claudeEnv({ home: "/h", path: "/p", signIn })).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(access.fact()).toEqual({ used: false, why });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "run", title: "Claude's sign-in is within reach of this run's commands" });
    expect(events[0]!.note).toBe(`T${why.slice(1)}.`);
    expect(JSON.stringify(events)).not.toContain(REAL);
    expect(lines.join("\n")).not.toContain(REAL);
    expect(lines.join("\n")).toContain(why);
  });

  it("goes the old way when the upstream cannot be reached", async () => {
    const gone = { url: CLOSED_UPSTREAM };
    const access = ClaudeAccess.relayed({ token: REAL, check: oneRequest, log: plainLog().log, events: heard().told, upstream: gone.url });
    open.push(access);
    expect((await access.signIn()).baseUrl).toBeNull();
    expect(access.fact()).toEqual({ used: false, why: "the relay could not reach the Claude API (ECONNREFUSED)" });
  });

  it("goes the old way when Claude Code sends nothing, or cannot start", async () => {
    const up = await withStandIn();
    const quiet = ClaudeAccess.relayed({ token: REAL, check: async () => "exit 1", log: plainLog().log, events: heard().told, upstream: up.url });
    open.push(quiet);
    await quiet.signIn();
    expect(quiet.fact()).toEqual({ used: false, why: "Claude Code sent nothing through the relay (exit 1)" });
    const broken = ClaudeAccess.relayed({
      token: REAL,
      check: async () => {
        throw new Error("spawn claude ENOENT");
      },
      log: plainLog().log,
      events: heard().told,
      upstream: up.url,
    });
    open.push(broken);
    await broken.signIn();
    expect(broken.fact()?.used).toBe(false);
    expect(broken.fact()?.why).toContain("could not be started");
    expect(up.seen).toHaveLength(0);
  });

  it("records nothing for a task that never signs in", async () => {
    const access = ClaudeAccess.relayed({ token: REAL, check: oneRequest, log: plainLog().log, events: heard().told });
    expect(access.fact()).toBeUndefined();
    await access.close();
  });

  it("runs the check as Claude Code: one word, no tools, the smallest model, one turn, stopped once answered", async () => {
    const calls: { args: readonly string[]; env: Record<string, string>; uid?: number }[] = [];
    let stopped = false;
    let input: unknown;
    const fake: Exec = async (_command, args, options) => {
      input = options.input;
      calls.push({ args, env: options.env, uid: options.uid });
      options.onStart?.({ write: () => false, end: () => {}, pause: () => {}, resume: () => {}, stop: () => (stopped = true) });
      // As Claude Code would: one request to the address and with the token it was given.
      const res = await fetch(`${options.env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
        method: "POST",
        headers: { authorization: `Bearer ${options.env.CLAUDE_CODE_OAUTH_TOKEN}` },
        body: "{}",
      });
      await res.arrayBuffer();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { code: 0, signal: null, stdout: "", raw: Buffer.alloc(0), stderr: "", timedOut: false, truncated: false };
    };
    const check = claudeCheck(fake, { command: ["claude"], path: "/usr/bin", agent: { uid: 1001, gid: 1001, home: "/home/agent" } });
    const up = await withStandIn();
    const access = ClaudeAccess.relayed({ token: REAL, check, log: plainLog().log, events: heard().told, upstream: up.url });
    open.push(access);
    await access.signIn();
    const [call] = calls;
    const args = call!.args.join(" ");
    expect(args).toContain("--model claude-haiku-5-5");
    expect(args).toContain("--max-turns 1");
    expect(call!.args[call!.args.indexOf("--tools") + 1]).toBe("");
    // Asked as a real session asks: Claude Code's own system prompt, the one word in the prompt.
    expect(call!.args).not.toContain("--system-prompt");
    expect(call!.uid).toBe(1001);
    expect(JSON.stringify(call!.env)).not.toContain(REAL);
    expect(call!.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(input).toBe("Reply with the single word: ready");
    // The upstream answered: the relay works, and the check was stopped without waiting for more.
    expect(access.fact()).toEqual({ used: true });
    expect(stopped).toBe(true);
    expect(up.seen[0]!.headers.authorization).toBe(`Bearer ${REAL}`);
  });
});

describe("what the runner hands to other processes", () => {
  const src = path.join(__dirname, "../src");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(path.join(dir, entry.name)) : entry.name.endsWith(".ts") ? [path.join(dir, entry.name)] : [],
    );

  it("starts every process in one place, exec, which is always given the whole environment", () => {
    const starters = files(src).filter((file) =>
      /from "node:child_process"|require\("child_process"\)|from "child_process"|node:worker_threads|process\.binding/.test(readFileSync(file, "utf8")),
    );
    // The image's browser helper (browser/) runs as the agent, never as the runner: it holds no token.
    expect(starters.map((file) => path.relative(src, file))).toEqual(["exec.ts"]);
    const execSource = readFileSync(path.join(src, "exec.ts"), "utf8");
    // One spawn, with an environment written out for it, never the runner's own.
    expect(execSource.match(/spawn\(/g)).toHaveLength(1);
    expect(execSource).toMatch(/env: options\.env \?\? \{\}/);
  });

  it("gives a child nothing of the runner's environment, even when a caller passes none", async () => {
    process.env.AUTOPILOT_TEST_NEEDLE = REAL;
    try {
      const said = await exec(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], {
        env: undefined as unknown as Record<string, string>,
        timeoutMs: 10_000,
      });
      expect(said.stdout).not.toContain(REAL);
      const given = await exec(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { env: { A: "b" }, timeoutMs: 10_000 });
      expect(given.stdout).not.toContain(REAL);
    } finally {
      delete process.env.AUTOPILOT_TEST_NEEDLE;
    }
  });

  it("puts the real token in no call's environment but through the fallback", () => {
    // claudeEnv takes no token as text: only a sign-in that ClaudeAccess made.
    expect(() => new ClaudeSignIn(Symbol("claude sign-in") as never, REAL, null, "subscription")).toThrow();
    const source = files(src)
      .filter((file) => !file.endsWith("main.ts"))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    // Nothing but main.ts reads the token from the environment, and it removes it at once.
    expect(source).not.toMatch(/CLAUDE_CODE_OAUTH_TOKEN\s*\]|env\.CLAUDE_CODE_OAUTH_TOKEN/);
  });
});

describe("a task's result", () => {
  it("says whether its Claude Code used the relay, once it has run, whatever the mode sends", async () => {
    const up = await withStandIn((_req, res) => res.end("{}"));
    const access = ClaudeAccess.relayed({ token: REAL, check: oneRequest, log: plainLog().log, events: heard().told, upstream: up.url });
    open.push(access);
    const sent: unknown[] = [];
    const ctx = {
      control: { input: async () => ({}), result: async (result: unknown) => void sent.push(result) },
      claude: access,
      log: plainLog().log,
      events: heard().told,
    } as unknown as TaskContext;
    await runTaskMode(async (given) => {
      await given.control.result({ status: "done", summary: "Before Claude Code." });
      await given.claude.signIn();
      await given.control.result({ status: "done", summary: "After." });
      return 0;
    }, ctx);
    expect(sent).toEqual([
      { status: "done", summary: "Before Claude Code." },
      { status: "done", summary: "After.", claudeRelay: { used: true } },
    ]);
  });
});

describe("the plan's limit, through the relay", () => {
  it("still reaches the session's usage: the readings come from the headers the relay passes back", async () => {
    const reset = 1_797_161_366;
    const up = await withStandIn((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-5h-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "0.91",
        "anthropic-ratelimit-unified-5h-reset": String(reset),
        "anthropic-ratelimit-unified-7d-status": "allowed",
        "anthropic-ratelimit-unified-7d-utilization": "0.52",
        "anthropic-ratelimit-unified-7d-reset": String(reset + 345_600),
      });
      res.end("{}");
    });
    const access = ClaudeAccess.relayed({ token: REAL, check: oneRequest, log: plainLog().log, events: heard().told, upstream: up.url });
    open.push(access);
    const signIn = await access.signIn();
    // Stands for Claude Code: one request where its environment says, and its rate_limit_event
    // built from the answer's headers, in the shape 2.1.346 prints (seen through the relay with
    // the real Claude Code and a stand-in for the API).
    const dir = mkdtempSync(path.join(tmpdir(), "relay-limit-"));
    const program = path.join(dir, "claude.mjs");
    writeFileSync(
      program,
      `const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages?beta=true", { method: "POST", headers: { authorization: "Bearer " + process.env.CLAUDE_CODE_OAUTH_TOKEN }, body: "{}" });
const h = (n) => res.headers.get("anthropic-ratelimit-unified-" + n);
const w = (k) => ({ utilization: Number(h(k + "-utilization")), resetsAt: Number(h(k + "-reset")), status: h(k + "-status") });
console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: h("status"), resetsAt: Number(h("5h-reset")), rateLimitType: h("representative-claim"), isUsingOverage: false, unifiedWindows: { five_hour: w("5h"), seven_day: w("7d") } } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", structured_output: { outcome: "done", summary: "s", checks: "c" }, num_turns: 1 }));
`,
    );
    const tally = new UsageTally();
    const outcome = await runClaude(exec, {
      command: [process.execPath, program],
      cwd: dir,
      env: { ...claudeEnv({ home: dir, path: process.env.PATH ?? "", signIn }) },
      prompt: "work",
      timeoutMs: 30_000,
      log: plainLog().log,
      usage: { tally, step: "work" },
    });
    rmSync(dir, { recursive: true, force: true });
    expect(outcome.ok).toBe(true);
    expect(up.seen[0]!.headers.authorization).toBe(`Bearer ${REAL}`);
    const [session] = tally.all();
    expect(session?.limits?.at(-1)).toMatchObject({
      status: "allowed",
      limiting: "five_hour",
      windows: [
        { name: "five_hour", share: 0.91, resetsAt: reset * 1000 },
        { name: "seven_day", share: 0.52, resetsAt: (reset + 345_600) * 1000 },
      ],
    });
  });
});

describe("what the check's answers say", () => {
  const answer = (status: number): RelaySeen => ({ kind: "answer", status });
  const failed: RelaySeen = { kind: "failed", code: "ECONNREFUSED" };

  it.each([200, 201, 429])("works on %i", (status) => {
    expect(verdictOf([answer(status)])).toEqual({ kind: "works" });
  });

  it.each([400, 401, 403, 404, 413, 422])("is refused on %i, so the old way", (status) => {
    expect(verdictOf([answer(status)]).kind).toBe("refused");
  });

  it.each([500, 502, 503, 529])("says nothing on %i alone: the relay stays", (status) => {
    expect(verdictOf([answer(status)])).toEqual({ kind: "unsaid", status });
  });

  it("reads them mixed", () => {
    expect(verdictOf([answer(529), answer(200)])).toEqual({ kind: "works" });
    expect(verdictOf([answer(529), answer(400)]).kind).toBe("refused");
    expect(verdictOf([answer(200), answer(400)]).kind).toBe("refused");
    expect(verdictOf([failed, answer(529)]).kind).toBe("unsaid");
    expect(verdictOf([failed, answer(200)])).toEqual({ kind: "works" });
    expect(verdictOf([failed]).kind).toBe("unreached");
    expect(verdictOf([]).kind).toBe("silent");
    expect(verdictOf([answer(401)])).toEqual({ kind: "refused", why: "the Claude API refused the sign-in sent through the relay (401)" });
    expect(verdictOf([answer(400)])).toEqual({ kind: "refused", why: "the Claude API refused the request sent through the relay (400)" });
  });

  it("goes the old way on a 400, keeps the relay on a 529 alone, and works on a 529 then a 200", async () => {
    const statuses = (list: number[]) => {
      let i = 0;
      return withStandIn((_req, res) => {
        res.writeHead(list[Math.min(i++, list.length - 1)]!);
        res.end("{}");
      });
    };
    const twice = async (signIn: ClaudeSignIn) => {
      await oneRequest(signIn);
      return oneRequest(signIn);
    };
    const access = async (upstream: string, check = oneRequest) => {
      const one = ClaudeAccess.relayed({ token: REAL, check, log: plainLog().log, events: heard().told, upstream });
      open.push(one);
      return { one, signIn: await one.signIn() };
    };
    const bad = await access((await statuses([400])).url);
    expect(bad.signIn.baseUrl).toBeNull();
    expect(bad.one.fact()).toEqual({ used: false, why: "the Claude API refused the request sent through the relay (400)" });
    const busy = await access((await statuses([529])).url);
    expect(busy.signIn.baseUrl).not.toBeNull();
    expect(busy.one.fact()).toEqual({ used: true });
    const thenOk = await access((await statuses([529, 200])).url, twice);
    expect(thenOk.one.fact()).toEqual({ used: true });
    const thenRefused = await access((await statuses([529, 400])).url, twice);
    expect(thenRefused.one.fact()?.used).toBe(false);
  });

  it("holds its choice for the whole task, whatever the upstream says later", async () => {
    let status = 200;
    const up = await withStandIn((_req, res) => {
      res.writeHead(status);
      res.end("{}");
    });
    const { events, told } = heard();
    const access = ClaudeAccess.relayed({ token: REAL, check: oneRequest, log: plainLog().log, events: told, upstream: up.url });
    open.push(access);
    const first = await access.signIn();
    status = 401;
    await oneRequest(first);
    await up.stop();
    await oneRequest(first);
    expect(await access.signIn()).toBe(first);
    expect(access.fact()).toEqual({ used: true });
    expect(events).toEqual([]);
  });
});

describe("a request the relay cannot send on", () => {
  it("is answered 400 in plain words, and the relay goes on answering", async () => {
    // Node's own parser already refuses a path or header it would not send; a send that throws at
    // once is made here by an upstream whose protocol Node will not use.
    const relay = await relayTo("ftp://127.0.0.1:2121");
    const got = await ask(relay);
    expect(got.status).toBe(400);
    expect(got.body.toString()).toContain("could not pass this request on");
    expect(got.body.toString()).not.toContain(REAL);
    expect((await ask(relay)).status).toBe(400);
    expect((await ask(relay, { method: "GET", path: "/v1/models" })).status).toBe(404);
  });

  it("counts at most fifty different refused paths apart, and the rest together", async () => {
    const relay = await relayTo((await withStandIn()).url);
    for (let i = 0; i < REFUSED_KEYS + 10; i += 1) await ask(relay, { method: "GET", path: `/v1/path-${i}` });
    expect(relay.refused.size).toBe(REFUSED_KEYS + 1);
    expect(relay.refused.get(REFUSED_OTHERS)).toBe(10);
  });
});

describe("when the sign-in is decided", () => {
  const src = path.join(__dirname, "../src");
  /** The files a module reaches by its relative imports, itself included. */
  const reached = (file: string, seen = new Set<string>()): Set<string> => {
    // A mode's own files: the steps it borrows from reach half the worker and sign in for runs.
    // modes/index.ts, which every mode imports for its types, decides the sign-in itself.
    if (seen.has(file) || !file.includes(`${path.sep}modes${path.sep}`) || file.endsWith(`modes${path.sep}index.ts`)) return seen;
    seen.add(file);
    for (const [, spec] of readFileSync(file, "utf8").matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
      const base = path.resolve(path.dirname(file), spec!);
      for (const candidate of [`${base}.ts`, path.join(base, "index.ts")]) {
        try {
          readFileSync(candidate);
          reached(candidate, seen);
          break;
        } catch {
          // not this one
        }
      }
    }
    return seen;
  };

  it("lists every kind of task whose mode reaches a Claude sign-in", () => {
    const index = readFileSync(path.join(src, "modes/index.ts"), "utf8");
    const fileOf = new Map([...index.matchAll(/import \{ (\w+) \} from "\.\/([\w-]+)";/g)].map(([, fn, file]) => [fn!, file!]));
    const modes = [...index.matchAll(/^  "?([\w-]+)"?: (run\w+),$/gm)].map(([, kind, fn]) => [kind!, fileOf.get(fn!)!] as const);
    expect(modes.length).toBeGreaterThanOrEqual(8);
    const signing = modes
      .filter(([, file]) => [...reached(path.join(src, "modes", `${file}.ts`))].some((one) => readFileSync(one, "utf8").includes(".signIn(")))
      .map(([kind]) => kind);
    expect([...signing].sort()).toEqual([...CLAUDE_KINDS].sort());
    expect(runsClaude("run")).toBe(true);
    expect(runsClaude("review")).toBe(false);
  });

  it("checks before the task starts, for a run and every kind that runs Claude Code, and for no other", async () => {
    for (const kind of ["run", ...CLAUDE_KINDS, "review", "scan", "advisories", "mcp-test"]) {
      let asked = 0;
      const none: string[] = [];
      await decideSignIn(kind, { hasToken: true, signIn: async () => (asked++, undefined as never), none: (said) => void none.push(said) });
      expect(asked, kind).toBe(runsClaude(kind) ? 1 : 0);
      expect(none, kind).toEqual(runsClaude(kind) ? [] : [kind]);
      // Given no token, no kind signs in: there is nothing to send on, and nothing to check.
      const without: string[] = [];
      await decideSignIn(kind, { hasToken: false, signIn: async () => (asked++, undefined as never), none: (said) => void without.push(said) });
      expect(asked, kind).toBe(runsClaude(kind) ? 1 : 0);
      expect(without, kind).toEqual([kind]);
    }
    // In the worker, before the mode or the run starts: nothing of the repository has run as the agent yet.
    const main = readFileSync(path.join(src, "main.ts"), "utf8");
    expect(main.indexOf("await decideSignIn(kind, access);")).toBeGreaterThan(0);
    expect(main.indexOf("await decideSignIn(kind, access);")).toBeLessThan(main.indexOf("return await runTask(access);"));
  });

  it("needs a Claude token to start only for a kind that runs Claude Code, and not for the test of Claude and Codex", () => {
    const needing = ["run", ...TASK_KINDS].filter((kind) => needsClaudeToken(kind));
    expect(needing.sort()).toEqual(["conflicts", "draft", "explain", "model-check", "plan-read", "queue-order", "run"]);
    // Every kind that runs Claude Code is among them, but the test, which says on its result that there is none.
    expect(CLAUDE_KINDS.filter((kind) => !needsClaudeToken(kind))).toEqual(["connector-test"]);
    for (const kind of ["review", "scan", "advisories", "mcp-test", "skill-reading", "runner-check"]) expect(needsClaudeToken(kind), kind).toBe(false);
  });

  it("gives no sign-in later to a kind of task that did not decide it first: refused, never decided late", async () => {
    let checks = 0;
    const check = async (signIn: ClaudeSignIn) => {
      checks += 1;
      return oneRequest(signIn);
    };
    const { events, told } = heard();
    const access = ClaudeAccess.relayed({ token: REAL, check, log: plainLog().log, events: told, upstream: (await withStandIn()).url });
    open.push(access);
    await decideSignIn("scan", access);
    await expect(access.signIn()).rejects.toThrow("did not decide Claude's sign-in before it started");
    await expect(access.signIn()).rejects.toThrow("scan task");
    // Nothing was checked, started or said: the real token went nowhere.
    expect(checks).toBe(0);
    expect(access.fact()).toBeUndefined();
    expect(events).toEqual([]);

    // A kind that decided keeps its choice: saying "none" afterwards changes nothing.
    const decided = ClaudeAccess.relayed({ token: REAL, check, log: plainLog().log, events: told, upstream: (await withStandIn()).url });
    open.push(decided);
    await decideSignIn("explain", decided);
    decided.none("explain");
    expect(await decided.signIn()).toBeInstanceOf(ClaudeSignIn);
    expect(checks).toBe(1);
  });
});

/** Stands for Claude Code in the check, as it sends today behind the relay: the made-up token as a plan's, with its betas. */
const asClaudeCode = async (signIn: ClaudeSignIn): Promise<string> => {
  if (signIn.baseUrl === null) return "exit 1";
  const res = await fetch(`${signIn.baseUrl}/v1/messages?beta=true`, {
    method: "POST",
    headers: { authorization: `Bearer ${signIn.token}`, "anthropic-beta": CLAUDE_CODE_BETAS, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: "{}",
  });
  await res.arrayBuffer();
  return res.ok ? "exit 0" : "exit 1";
};

describe("an API key through the relay", () => {
  it("goes up as x-api-key, with no Authorization, and without the OAuth beta: every other header as it came", async () => {
    const up = await withStandIn((_req, res) => res.end('{"ok":true}'));
    const relay = await relayTo(up.url, undefined, KEY);
    const got = await ask(relay, {
      headers: {
        "anthropic-beta": CLAUDE_CODE_BETAS,
        "anthropic-version": "2023-06-01",
        "x-app": "cli",
        "accept-encoding": "gzip, deflate, br, zstd",
        "x-api-key": "not-passed",
      },
    });
    expect(got.status).toBe(200);
    expect(got.body.toString()).toBe('{"ok":true}');
    const [one] = up.seen;
    expect(one!.url).toBe("/v1/messages?beta=true");
    expect(one!.headers["x-api-key"]).toBe(KEY);
    expect(one!.headers).not.toHaveProperty("authorization");
    // Only the OAuth value goes: the others stay, in their order.
    expect(one!.headers["anthropic-beta"]).toBe("claude-code-20250219,interleaved-thinking-2025-05-14");
    expect(one!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(one!.headers["x-app"]).toBe("cli");
    expect(one!.headers["accept-encoding"]).toBe("gzip, deflate, br, zstd");
    expect(one!.headers.host).toBe(new URL(up.url).host);
    // With the OAuth beta alone, no anthropic-beta goes at all; with none, none.
    await ask(relay, { path: "/v1/messages/count_tokens?beta=true", headers: { "anthropic-beta": "oauth-2025-04-20" } });
    await ask(relay);
    for (const later of up.seen.slice(1)) {
      expect(later.headers).not.toHaveProperty("anthropic-beta");
      expect(later.headers["x-api-key"]).toBe(KEY);
      expect(later.headers).not.toHaveProperty("authorization");
    }
    expect(up.seen).toHaveLength(3);
  });

  it("sends a plan's token as before: Bearer, the OAuth beta kept, no x-api-key", async () => {
    const up = await withStandIn();
    const relay = await relayTo(up.url);
    await ask(relay, { headers: { "anthropic-beta": CLAUDE_CODE_BETAS } });
    const [one] = up.seen;
    expect(one!.headers.authorization).toBe(`Bearer ${REAL}`);
    expect(one!.headers["anthropic-beta"]).toBe(CLAUDE_CODE_BETAS);
    expect(one!.headers).not.toHaveProperty("x-api-key");
  });

  it("still takes a request only with the made-up token, sent as Claude Code sends it, and never the key", async () => {
    const up = await withStandIn();
    const relay = await relayTo(up.url, undefined, KEY);
    const tries: { auth: string | null; headers?: Record<string, string> }[] = [
      { auth: null },
      { auth: null, headers: { "x-api-key": relay.madeUp } },
      { auth: `Bearer ${KEY}` },
      { auth: null, headers: { "x-api-key": KEY } },
      { auth: "Bearer wrong" },
      { auth: relay.madeUp },
    ];
    for (const one of tries) {
      const got = await ask(relay, one);
      expect(got.status).toBe(401);
      expect(got.body.toString()).not.toContain(KEY);
    }
    expect(up.seen).toHaveLength(0);
    expect(relay.signInRefused).toBe(tries.length);
    // Its own answers never carry the key either: one it cannot send on, one it cannot reach.
    const unsent = await relayTo("ftp://127.0.0.1:2121", undefined, KEY);
    expect((await ask(unsent)).body.toString()).not.toContain(KEY);
    const gone = { url: CLOSED_UPSTREAM };
    const unreached = await relayTo(gone.url, undefined, KEY);
    const answer = await ask(unreached);
    expect(answer.status).toBe(502);
    expect(answer.body.toString()).not.toContain(KEY);
  });

  it("takes only the OAuth values out of anthropic-beta", () => {
    expect(withoutOAuthBeta("oauth-2025-04-20")).toBeNull();
    expect(withoutOAuthBeta(CLAUDE_CODE_BETAS)).toBe("claude-code-20250219,interleaved-thinking-2025-05-14");
    expect(withoutOAuthBeta(" claude-code-20250219 , OAuth-2026-01-01 ,, fine-grained-tool-streaming-2025-05-14 ")).toBe(
      "claude-code-20250219,fine-grained-tool-streaming-2025-05-14",
    );
    expect(withoutOAuthBeta(["claude-code-20250219", "oauth-2025-04-20"])).toBe("claude-code-20250219");
    // A value that merely holds the word stays: only a value that starts with it is the OAuth beta.
    expect(withoutOAuthBeta("not-oauth-2025-04-20")).toBe("not-oauth-2025-04-20");
    expect(withoutOAuthBeta("")).toBeNull();
  });

  it("is checked and used as a plan's token is: Claude Code gets only the made-up token, and the run's log never the key", async () => {
    const up = await withStandIn((_req, res) => res.end("{}"));
    const { log, lines } = plainLog();
    const { events, told } = heard();
    const access = ClaudeAccess.relayed({ token: KEY, check: asClaudeCode, log, events: told, upstream: up.url });
    open.push(access);
    expect(access.kind).toBe("api_key");
    const signIn = await access.signIn();
    expect(signIn.kind).toBe("api_key");
    expect(access.fact()).toEqual({ used: true });
    expect(events).toEqual([]);
    const env = claudeEnv({ home: "/home/agent", path: "/usr/bin", signIn });
    // As for a plan: the made-up token where Claude Code reads a plan's, and the relay's address.
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(signIn.token);
    expect(env.ANTHROPIC_BASE_URL).toBe(signIn.baseUrl);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(JSON.stringify(env)).not.toContain(KEY);
    expect(up.seen[0]!.headers["x-api-key"]).toBe(KEY);
    expect(up.seen[0]!.headers).not.toHaveProperty("authorization");
    expect(up.seen[0]!.headers["anthropic-beta"]).toBe("claude-code-20250219,interleaved-thinking-2025-05-14");
    await fetch(`${signIn.baseUrl}/v1/models`);
    await access.close();
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("goes the old way with the key as ANTHROPIC_API_KEY, never as a plan's token, and says why without it", async () => {
    const up = await withStandIn((_req, res) => {
      res.writeHead(401);
      res.end("{}");
    });
    const { log, lines } = plainLog();
    const { events, told } = heard();
    const access = ClaudeAccess.relayed({ token: KEY, check: asClaudeCode, log, events: told, upstream: up.url });
    open.push(access);
    const signIn = await access.signIn();
    expect(signIn.baseUrl).toBeNull();
    expect(access.fact()).toEqual({ used: false, why: "the Claude API refused the sign-in sent through the relay (401)" });
    const env = claudeEnv({ home: "/h", path: "/p", signIn });
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(lines.join("\n")).not.toContain(KEY);
    // A plan's token the old way is as before: CLAUDE_CODE_OAUTH_TOKEN, and no API key.
    const plan = ClaudeAccess.direct(REAL);
    const planEnv = claudeEnv({ home: "/h", path: "/p", signIn: await plan.signIn() });
    expect(planEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe(REAL);
    expect(planEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
  });
});

describe("how a run signed in, for Usage", () => {
  /** Claude Code's init line, as it prints it, then its result. */
  const initThenResult = (source: string) =>
    `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", apiKeySource: ${JSON.stringify(source)} }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", structured_output: { outcome: "done", summary: "s", checks: "c" }, num_turns: 1 }));
`;

  async function seenWith(env: Record<string, string>, source: string): Promise<string | undefined> {
    const dir = mkdtempSync(path.join(tmpdir(), "relay-kind-"));
    const program = path.join(dir, "claude.mjs");
    writeFileSync(program, initThenResult(source));
    const tally = new UsageTally();
    try {
      await runClaude(exec, { command: [process.execPath, program], cwd: dir, env, prompt: "work", timeoutMs: 30_000, log: plainLog().log, usage: { tally, step: "work" } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return tally.signIn().anthropic?.kind;
  }

  it("is the real credential's kind through the relay, where Claude Code says only that it used the token it was given", async () => {
    const up = await withStandIn((_req, res) => res.end("{}"));
    const keyed = ClaudeAccess.relayed({ token: KEY, check: asClaudeCode, log: plainLog().log, events: heard().told, upstream: up.url });
    const planned = ClaudeAccess.relayed({ token: REAL, check: asClaudeCode, log: plainLog().log, events: heard().told, upstream: up.url });
    open.push(keyed, planned);
    const env = (signIn: ClaudeSignIn) => claudeEnv({ home: tmpdir(), path: process.env.PATH ?? "", signIn });
    expect(await seenWith(env(await keyed.signIn()), "none")).toBe("api_key");
    expect(await seenWith(env(await planned.signIn()), "none")).toBe("subscription");
  });

  it("is Claude Code's own word otherwise: the old way, a shape of neither kind, an environment claudeEnv did not write", async () => {
    const oldKey = claudeEnv({ home: "/h", path: "/p", signIn: await ClaudeAccess.direct(KEY).signIn() });
    expect(signedInAs("ANTHROPIC_API_KEY", oldKey)).toBe("api_key");
    const unknown = claudeEnv({ home: "/h", path: "/p", signIn: await ClaudeAccess.direct("a-token-of-no-known-shape").signIn() });
    expect(signedInAs("none", unknown)).toBe("subscription");
    expect(signedInAs("none", { HOME: "/h" })).toBe("subscription");
    expect(signedInAs("ANTHROPIC_API_KEY", { HOME: "/h" })).toBe("api_key");
    expect(signedInAs("something new", oldKey)).toBeNull();
  });
});
