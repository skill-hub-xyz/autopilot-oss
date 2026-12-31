import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { claudeTokenKind } from "@autopilot/core";

/**
 * The relay that keeps Claude's sign-in out of the agent's reach (docs/how-it-works.md). It runs inside the runner's own process, as the runner's user: Claude Code is given
 * its address as ANTHROPIC_BASE_URL and a made-up token, never the real one. The relay takes a
 * request only when it carries that made-up token, puts the real one in its place, and sends it
 * on to the Claude API. A command the agent runs can still use the sign-in through the relay
 * while the task lasts; it can no longer read it, or take it away.
 *
 * Never a general proxy: only the Messages API's paths (isRelayedPath), only POST, only to the
 * one host below, with its certificate checked. The request's own Host and any address in its request line are not used.
 * Bodies stream both ways as they come, nothing is decompressed, and no time limit is added:
 * a run has none (docs/sessions.md).
 *
 * The real credential is a Claude plan's token or an Anthropic API key, told apart by its shape as
 * Settings and Usage tell them apart (claudeTokenKind). Claude Code is given a made-up token either
 * way, and sends it as a plan's token: `Authorization: Bearer`, with the OAuth beta among its
 * `anthropic-beta` values. The relay sends a plan's token on the same way; an API key goes as
 * `x-api-key`, the only way the Messages API takes one, with no Authorization and without the
 * OAuth beta, which only a plan's sign-in asks for (sentUp).
 */

/** Where the relay sends what it takes. A constant: no setting and no environment changes it. */
export const CLAUDE_API = "https://api.anthropic.com";

/**
 * What Claude Code may ask for, by path alone (a query string is allowed after it): the Messages
 * API itself, `/v1/messages`, and paths under it, `/v1/messages/` and one to four plain segments
 * (`count_tokens` among them). Claude Code's changelog asks a proxy to pass the whole prefix, as
 * some of a plan's model requests may go to a path under it, so a newer one is not cut off here.
 * Never the batches (`/v1/messages/batches...`): their work outlives the task, and Claude Code
 * does not use them. A segment is letters, digits, `_` and `-` only: no dot, no `%`, none empty,
 * no slash at the end, so nothing can climb out of the prefix.
 */
const RELAYED_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const MESSAGES = "/v1/messages";
export function isRelayedPath(path: string): boolean {
  if (path === MESSAGES) return true;
  if (!path.startsWith(`${MESSAGES}/`)) return false;
  const segments = path.slice(MESSAGES.length + 1).split("/");
  // "Batches" in any case: whether the API tells the cases apart is not the relay's to rely on.
  return segments.length <= 4 && segments.every((segment) => RELAYED_SEGMENT.test(segment)) && segments[0]!.toLowerCase() !== "batches";
}

/**
 * Headers that belong to one connection, not to the request: never passed on (RFC 9110, 7.6.1).
 * `host` is the upstream's own; the caller's `authorization` and `x-api-key` are never passed (the
 * relay sets the one the real credential needs), nor is the proxy's sign-in. Content-Length passes
 * as it is: the body is not changed.
 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);
const NOT_PASSED_UP = new Set([...HOP_BY_HOP, "authorization", "x-api-key"]);

/**
 * An `anthropic-beta` value only a Claude plan's sign-in asks for: Claude Code's OAuth beta, which it
 * sends with every request when it holds a plan's token, as it does behind the relay
 * (`oauth-2025-04-20`, and any later dated one). Dropped when the real credential is an API key.
 */
const OAUTH_BETA = /^oauth-/i;

/** An `anthropic-beta` header without its OAuth values, the others kept in their order. Null when none is left. */
export function withoutOAuthBeta(value: string | readonly string[]): string | null {
  const kept = (typeof value === "string" ? [value] : value)
    .flatMap((one) => one.split(","))
    .map((one) => one.trim())
    .filter((one) => one !== "" && !OAUTH_BETA.test(one));
  return kept.length === 0 ? null : kept.join(",");
}

/**
 * The headers sent upstream: the caller's, less what is never passed on, with the real credential
 * as its kind needs it (see the top of this file).
 */
function sentUp(given: http.IncomingHttpHeaders, token: string, apiKey: boolean): http.OutgoingHttpHeaders {
  const listed = connectionListed(given);
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(given)) {
    if (value === undefined || NOT_PASSED_UP.has(name) || listed.has(name)) continue;
    if (apiKey && name === "anthropic-beta") {
      const kept = withoutOAuthBeta(value);
      if (kept !== null) headers[name] = kept;
      continue;
    }
    headers[name] = value;
  }
  if (apiKey) headers["x-api-key"] = token;
  else headers.authorization = `Bearer ${token}`;
  return headers;
}

/** How many different refused method-and-path keys are kept apart; past it, one key for the rest. */
export const REFUSED_KEYS = 50;
export const REFUSED_OTHERS = "(others)";

/** What the upstream answered, as the relay saw it: for the task's check of it (claude-access.ts). */
export type RelaySeen =
  | { kind: "answer"; status: number }
  /** The upstream could not be reached, or the connection to it failed: Node's error code only. */
  | { kind: "failed"; code: string };

export interface RelayOptions {
  /**
   * The real credential: a Claude plan's token or an API key. It goes into the requests the relay
   * sends on, and nowhere else.
   */
  token: string;
  /**
   * Tests only: a stand-in for the Claude API. The worker never sets it (main.ts), and nothing
   * in the environment can.
   */
  upstream?: string;
  /** Called with each answer the upstream gives, and each failure to reach it. */
  onSeen?(seen: RelaySeen): void;
}

export interface Relay {
  /** Where Claude Code reaches it: http://127.0.0.1:<port>. */
  readonly url: string;
  /** What Claude Code is given as its token. Made up for this task, random. */
  readonly madeUp: string;
  /** Requests it refused, by method and path (never a query, never a body), with their count. */
  readonly refused: ReadonlyMap<string, number>;
  /** Requests it took with a wrong or missing made-up token. */
  readonly signInRefused: number;
  close(): Promise<void>;
}

/** Compares two texts in a time that does not depend on where they differ, nor on their lengths. */
function sameText(a: string, b: string): boolean {
  const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** A method and a path as they may be counted: plain characters, cut short. */
function refusedKey(method: string | undefined, url: string | undefined): string {
  const pathOnly = (url ?? "").split("?")[0] ?? "";
  const plain = (text: string, most: number) => text.replace(/[^\w./:@%+=,~-]/g, "_").slice(0, most);
  return `${plain(method ?? "?", 12)} ${plain(pathOnly, 120)}`;
}

function answer(res: http.ServerResponse, status: number, words: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ type: "error", error: { type: "relay_error", message: words } });
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/** The names a Connection header lists: also of this connection only. */
function connectionListed(headers: http.IncomingHttpHeaders | http.IncomingMessage["headers"]): Set<string> {
  const listed = headers.connection;
  const text = Array.isArray(listed) ? listed.join(",") : (listed ?? "");
  return new Set(
    text
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Starts the relay on 127.0.0.1, on a port the system picks. */
export async function startRelay(options: RelayOptions): Promise<Relay> {
  const upstream = new URL(options.upstream ?? CLAUDE_API);
  const secure = upstream.protocol === "https:";
  const send = secure ? https.request : http.request;
  const madeUp = `relay-${randomBytes(32).toString("base64url")}`;
  const expected = `Bearer ${madeUp}`;
  // Its kind, read once: a credential of neither known shape goes as a token, as it always did.
  const apiKey = claudeTokenKind(options.token) === "api_key";
  const refused = new Map<string, number>();
  let signInRefused = 0;
  const seen = (what: RelaySeen) => {
    try {
      options.onSeen?.(what);
    } catch {
      // A listener that fails never costs a request.
    }
  };

  // At most REFUSED_KEYS different method-and-path keys; the rest are counted together.
  const countRefused = (method: string | undefined, url: string | undefined) => {
    let key = refusedKey(method, url);
    if (!refused.has(key) && refused.size >= REFUSED_KEYS) key = REFUSED_OTHERS;
    refused.set(key, (refused.get(key) ?? 0) + 1);
  };

  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const pathOnly = url.split("?")[0] ?? "";
    // Only the path and query of the request are used: an absolute address in the request line
    // ("POST http://elsewhere/v1/messages") is refused, as is every other path and method.
    if (req.method !== "POST" || !url.startsWith("/") || !isRelayedPath(pathOnly)) {
      countRefused(req.method, url);
      req.resume();
      answer(res, 404, "Not something the relay passes on.");
      return;
    }
    const given = req.headers.authorization;
    if (typeof given !== "string" || !sameText(given, expected)) {
      signInRefused += 1;
      req.resume();
      answer(res, 401, "The relay did not recognise this sign-in.");
      return;
    }

    // Built and sent inside a try: a path or a header Node will not send throws at once, and a
    // throw here would be an uncaught error in the runner's own process.
    let up: http.ClientRequest;
    try {
      const headers = sentUp(req.headers, options.token, apiKey);
      headers.host = upstream.host;
      up = send({
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (secure ? 443 : 80),
        ...(secure ? { servername: upstream.hostname } : {}),
        method: "POST",
        path: url,
        headers,
      });
    } catch {
      req.resume();
      answer(res, 400, "The relay could not pass this request on.");
      return;
    }
    let answered = false;
    up.on("response", (upRes) => {
      answered = true;
      const status = upRes.statusCode ?? 502;
      seen({ kind: "answer", status });
      const back = connectionListed(upRes.headers);
      const out: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upRes.headers)) {
        if (value === undefined || HOP_BY_HOP.has(name) || back.has(name)) continue;
        out[name] = value;
      }
      // A redirect is passed back as it is, never followed.
      try {
        res.writeHead(status, upRes.statusMessage, out);
      } catch {
        upRes.resume();
        answer(res, 502, "The relay could not pass the Claude API's answer back.");
        return;
      }
      upRes.pipe(res);
      upRes.on("error", () => res.destroy());
      upRes.on("aborted", () => res.destroy());
    });
    up.on("error", (error: NodeJS.ErrnoException) => {
      if (res.writableEnded || res.destroyed) return;
      if (!answered) {
        seen({ kind: "failed", code: typeof error.code === "string" ? error.code.slice(0, 40) : "unknown" });
        answer(res, 502, "The relay could not reach the Claude API.");
      } else {
        res.destroy();
      }
    });
    // The caller went away before the answer was whole: the upstream request is dropped.
    res.on("close", () => {
      if (!res.writableFinished) up.destroy();
    });
    req.on("error", () => up.destroy());
    req.pipe(up);
  });
  // CONNECT would make it a tunnel to anywhere: refused, the connection closed.
  server.on("connect", (req: http.IncomingMessage, socket: import("node:net").Socket) => {
    countRefused(req.method, req.url);
    socket.on("error", () => undefined);
    socket.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("upgrade", (_req, socket: import("node:net").Socket) => {
    socket.on("error", () => undefined);
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    else socket.destroy();
  });
  // No time limit of the relay's own: an answer may stream for as long as the session works.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    madeUp,
    refused,
    get signInRefused() {
      return signInRefused;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
