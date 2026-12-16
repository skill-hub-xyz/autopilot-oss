import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { FILES_PATH, MAX_EXACT_UPLOAD_BYTES, MAX_UPLOAD_BYTES, type FileStore } from "@autopilot/connectors/file-store";
import { safeReason } from "./errors";
import { announceSetup } from "./first-run";
import { handle } from "./handler";
import type { HttpResponse } from "./http";
import { buildDeps } from "./index";
import type { Deps, NextJob, StartJob, WatchJob } from "./ports";
import { runtimeOf, selfHostParts, type DockerParts } from "./runtime";

/**
 * The API as a server: the same handler Lambda calls, behind a small Node HTTP server, for an
 * install without AWS (`AUTOPILOT_RUNTIME=docker`, as docker compose sets it, or `kubernetes`, as
 * the Helm chart sets it). Same routes, same
 * checks of who is calling; what Lambda did around the handler is done here:
 *
 * - Each request is handed over in the shape of a Lambda function URL's event, and its answer
 *   written back as such an answer is: status, headers, cookies, body.
 * - A job the function hands itself (start a run, start a plan's next part, watch a task) runs in
 *   this process, a moment later; one that fails is run again twice, as Lambda runs a failed
 *   asynchronous call again.
 * - The tick runs here, once a minute, one at a time; before it, the workers that ended are
 *   tidied away (docker.ts, kubernetes.ts).
 * - `/health` answers at once, for the container's health check, without reading anything.
 * - `/files/` serves the bucket's signed addresses (file-store.ts): a worker's uploads and the
 *   downloads of a worker or a browser.
 */

/** Set to the git commit when the bundle is built. */
declare const __BUILD__: string | undefined;
const BUILD = typeof __BUILD__ === "string" ? __BUILD__ : "dev";

/** A Lambda function URL takes at most 6 MB a request: so does this. */
export const MAX_REQUEST_BYTES = 6_000_000;
/** Between a failed job and its next try, as Lambda waits before its own. */
export const JOB_RETRY_MS = [60_000, 120_000] as const;
export const TICK_MS = 60_000;
/** The first tick comes this soon after the start. */
const FIRST_TICK_MS = 5_000;

type Job = StartJob | NextJob | WatchJob;

/** One line of the API's own log. Never a value: callers say names and what happened. */
export function say(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

/** The event Lambda hands the function for an HTTP request through its function URL. */
export function lambdaEvent(request: IncomingMessage, body: Buffer): Record<string, unknown> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : value;
  }
  const method = (request.method ?? "GET").toUpperCase();
  return {
    version: "2.0",
    rawPath: url.pathname,
    rawQueryString: url.search.startsWith("?") ? url.search.slice(1) : url.search,
    headers,
    body: body.toString("base64"),
    isBase64Encoded: true,
    requestContext: { domainName: (headers.host ?? "").replace(/:\d+$/, ""), http: { method, path: url.pathname } },
  };
}

/** Writes the function's answer as Lambda writes a function URL's. */
export function writeAnswer(response: ServerResponse, answer: HttpResponse): void {
  const headers: Record<string, string | string[]> = { ...answer.headers };
  if (answer.cookies && answer.cookies.length > 0) headers["set-cookie"] = answer.cookies;
  response.writeHead(answer.statusCode, headers);
  response.end(answer.body);
}

async function readBody(request: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const IMAGE = /\.(png|jpe?g|webp|gif)$/i;

/** The type a file is answered with, when its address names none. */
function typeOf(key: string): string {
  if (key.endsWith(".json")) return "application/json";
  if (key.endsWith(".png")) return "image/png";
  if (/\.(jsonl|txt|log|md)$/.test(key)) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

/**
 * The bucket's signed addresses (file-store.ts). What a worker uploaded is served on the web app's
 * own address, so nothing in it may act as a page: its type is never guessed, it is sandboxed, and
 * anything but a picture is a download.
 */
export async function serveFile(objects: FileStore, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const method = (request.method ?? "GET").toUpperCase();
  const signed = objects.checkAddress(method, url.pathname, url.search);
  const refuse = (status: number, error: string) => {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify({ error }));
  };
  // S3 answers a signature that does not hold, or has run out, with 403.
  if (!signed) return refuse(403, "the address is not signed for this, or has run out");
  if (signed.op === "get") {
    const found = await objects.openForReading(signed.key);
    if (!found) return refuse(404, "nothing is there");
    const type = signed.contentType ?? typeOf(signed.key);
    response.writeHead(200, {
      "content-type": type,
      "content-length": String(found.bytes),
      "cache-control": "private, max-age=60",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      ...(IMAGE.test(signed.key) || type.startsWith("image/") ? {} : { "content-disposition": "attachment" }),
    });
    if (method === "HEAD") {
      response.end();
      return;
    }
    found.stream.pipe(response);
    return;
  }
  // An upload signed for a size and a type must send exactly those, as S3 checks the signed headers.
  if (signed.bytes !== undefined) {
    if (request.headers["content-length"] !== String(signed.bytes)) return refuse(403, "the upload is not the size it was signed for");
    if (signed.contentType !== undefined && request.headers["content-type"] !== signed.contentType) {
      return refuse(403, "the upload is not the type it was signed for");
    }
  }
  const written = await objects.writeFrom(signed.key, request as AsyncIterable<Uint8Array>, {
    maxBytes: signed.bytes ?? MAX_UPLOAD_BYTES,
    ...(signed.bytes !== undefined ? { exactBytes: Math.min(signed.bytes, MAX_EXACT_UPLOAD_BYTES) } : {}),
  });
  if (written === "too large") return refuse(413, "too large");
  if (written === "wrong size") return refuse(400, "the upload is not the size it was signed for");
  response.writeHead(200, { "cache-control": "no-store" });
  response.end();
}

/**
 * Runs each job in this process, a moment after it was handed over: the request that handed it is
 * answered first, as Lambda's asynchronous call lets it be. A job that throws is run again after
 * JOB_RETRY_MS, twice at most.
 */
export function inProcessJobs(run: (job: Job) => Promise<unknown>, note: (line: string) => void, retryMs: readonly number[] = JOB_RETRY_MS) {
  const attempt = (job: Job, tries: number) => {
    run(job).catch((error: unknown) => {
      const wait = retryMs[tries];
      note(`A ${job.kind} job failed${wait === undefined ? " for the last time" : ", tried again soon"}: ${safeReason(error)}`);
      if (wait !== undefined) setTimeout(() => attempt(job, tries + 1), wait).unref();
    });
  };
  return async (job: Job): Promise<void> => {
    setImmediate(() => attempt(job, 0));
  };
}

/** The tick, once a minute and never two at once: the ended workers tidied away first, then the function's own. */
export function startTicks(parts: Pick<DockerParts, "runner">, deps: Deps, note: (line: string) => void): () => void {
  let going = false;
  const once = async () => {
    if (going) return;
    going = true;
    try {
      const tidied = await parts.runner.sweep().catch((error: unknown) => {
        note(`Ended workers could not be tidied away: ${safeReason(error)}`);
        return "";
      });
      if (tidied !== "") note(tidied);
      await handle({ autopilot: "tick" }, deps);
    } catch (error) {
      note(`The tick failed: ${safeReason(error)}`);
    } finally {
      going = false;
    }
  };
  const first = setTimeout(() => void once(), FIRST_TICK_MS);
  const every = setInterval(() => void once(), TICK_MS);
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const runtime = runtimeOf(env);
  if (runtime === "aws") throw new Error("The API server runs Autopilot without AWS: set AUTOPILOT_RUNTIME=docker or kubernetes");
  // A long-running API: a failure no one waits on is said in the log, and the API goes on.
  process.on("unhandledRejection", (reason) => say(`Something failed with no one waiting on it: ${safeReason(reason)}`));
  const parts = await selfHostParts(runtime, env, BUILD, say);
  let deps: Deps | undefined;
  const jobs = inProcessJobs((job) => handle(job, deps!), say);
  deps = buildDeps({ docker: parts, enqueue: jobs });

  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (path === "/health") {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ ok: true, build: BUILD }));
        return;
      }
      if (path.startsWith(FILES_PATH)) {
        await serveFile(parts.objects, request, response);
        return;
      }
      const body = await readBody(request, MAX_REQUEST_BYTES);
      if (body === null) {
        writeAnswer(response, { statusCode: 413, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "too large" }) });
        return;
      }
      const answer = (await handle(lambdaEvent(request, body), deps!)) as HttpResponse;
      writeAnswer(response, answer);
    })().catch((error: unknown) => {
      say(`A request failed: ${safeReason(error)}`);
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "internal error" }));
    });
  });
  // Runs and pages keep calls open for a while: a long answer is not cut short.
  server.requestTimeout = 15 * 60_000;
  await new Promise<void>((resolve) => server.listen(parts.settings.port, resolve));
  say(`Autopilot's API is listening on ${parts.settings.port}, for ${parts.settings.publicUrl}; workers call it at ${parts.settings.controlUrl}.`);
  // First-run setup: an install with no GitHub App yet prints its one-time setup code here, before
  // anyone opens the page (first-run.ts). It never throws.
  await announceSetup(deps, say);
  const stopTicks = startTicks(parts, deps, say);

  const stop = () => {
    say("Stopping: no new requests are taken. Runs go on in their own workers.");
    stopTicks();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
