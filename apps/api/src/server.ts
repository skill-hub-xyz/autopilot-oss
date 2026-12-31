import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { isRecord } from "@autopilot/core";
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
 * - A job the function hands itself (start a run, start a plan's next part, watch a task) is kept
 *   on the data volume before the hand-over returns, and runs in this process a moment later; one
 *   that fails is run again twice, as Lambda runs a failed asynchronous call again. It is removed
 *   once done, so a stop in between (an upgrade, a restart, a crash) loses none: the next start
 *   takes it up (keptJobs).
 * - The tick runs here, once a minute, one at a time; before it, the jobs kept and not running are
 *   taken up, and the workers that ended are tidied away (docker.ts, kubernetes.ts).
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

/** Where the jobs handed over are kept until they are done, under the data directory. */
export const JOBS_DIR = "jobs";

/** One job as it is kept: the job, and how many tries of it have begun. */
interface KeptJob {
  v: 1;
  job: Job;
  tries: number;
}

const KEPT_NAME = /^[0-9a-z]{1,13}-[0-9a-f]{12}\.json$/;

function readKept(value: unknown): KeptJob | null {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.job) || typeof value.tries !== "number" || !Number.isInteger(value.tries) || value.tries < 0) return null;
  const kind = value.job.kind;
  if (kind !== "start" && kind !== "next" && kind !== "watch") return null;
  return { v: 1, job: value.job as unknown as Job, tries: value.tries };
}

/**
 * A job no try has begun on, as handed over now. It waited on the volume while Autopilot was
 * stopped, and is not late for that (start.ts, next.ts). One that was tried keeps its time: a
 * try may have started its worker, and the same job again must ask for the very same worker.
 */
const asOfNow = (job: Job, at: number): Job => (job.kind === "watch" ? job : { ...job, receivedAt: at });

export interface KeptJobs {
  /** Keeps the job on the volume, then runs it a moment later. Throws when it could not be kept: nothing was handed over. */
  enqueue(job: Job): Promise<void>;
  /** Takes up the jobs kept on the volume that this process is not running: after a start, and each minute. How many. */
  takeUp(): Promise<number>;
}

/**
 * Runs each job in this process, a moment after it was handed over: the request that handed it is
 * answered first, as Lambda's asynchronous call lets it be. A job that throws is run again after
 * JOB_RETRY_MS, twice at most.
 *
 * Unlike Lambda's queue, this process can stop at any moment (an upgrade, a restart, a crash), so
 * each job is written to `dir` before the hand-over returns, and removed only once it is done or
 * has had its last try. Each try is counted before it begins: a job whose tries a stop cut short
 * is taken up again with the tries it has left, and one that stops the process each time is not
 * run for ever. Running a job twice does no harm: a start job's run comes from its delivery, a
 * part's from its plan, and each stops when it finds its run on the ticket (start.ts, next.ts).
 *
 * While `held` says the install is being stopped (stop-workers), a job is kept and not tried: a
 * run its worker's stop starts again would otherwise start a new worker as the install goes down.
 * The next start takes it up, as handed over then.
 */
export function keptJobs(options: {
  dir: string;
  run: (job: Job) => Promise<unknown>;
  note: (line: string) => void;
  retryMs?: readonly number[];
  now?: () => number;
  held?: () => Promise<boolean>;
}): KeptJobs {
  const { dir, run, note } = options;
  const retryMs = options.retryMs ?? JOB_RETRY_MS;
  const now = options.now ?? Date.now;
  const held = options.held ?? (async () => false);
  /** The jobs this process runs or waits to try again. */
  const mine = new Set<string>();
  const fileOf = (id: string) => path.join(dir, `${id}.json`);

  // Written beside its file, made to last, then renamed over it: a reader sees the old or the new.
  const keep = async (id: string, kept: KeptJob): Promise<void> => {
    await mkdir(dir, { recursive: true });
    const temp = `${fileOf(id)}.${randomBytes(6).toString("hex")}.part`;
    const file = await open(temp, "w", 0o600);
    try {
      await file.writeFile(JSON.stringify(kept));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, fileOf(id));
  };
  // A job done that could not be removed is taken up after the next start, and finds itself done.
  const drop = async (id: string): Promise<void> => {
    mine.delete(id);
    await rm(fileOf(id), { force: true }).catch((error: unknown) => note(`A finished job could not be removed: ${safeReason(error)}`));
  };

  const attempt = async (id: string, job: Job, tries: number): Promise<void> => {
    // Left kept and untried, for the next start, or for a tick once the install is no longer stopping.
    if (await held().catch(() => false)) {
      mine.delete(id);
      note(`A ${job.kind} job waits for Autopilot to start again`);
      return;
    }
    await keep(id, { v: 1, job, tries: tries + 1 }).catch((error: unknown) => note(`A ${job.kind} job's try could not be counted: ${safeReason(error)}`));
    try {
      await run(job);
      await drop(id);
    } catch (error) {
      const wait = retryMs[tries];
      note(`A ${job.kind} job failed${wait === undefined ? " for the last time" : ", tried again soon"}: ${safeReason(error)}`);
      if (wait === undefined) await drop(id);
      else setTimeout(() => void attempt(id, job, tries + 1), wait).unref();
    }
  };

  return {
    async enqueue(job: Job): Promise<void> {
      // Named by the time, so that jobs are taken up in the order they were handed over.
      const id = `${now().toString(36).padStart(9, "0")}-${randomBytes(6).toString("hex")}`;
      mine.add(id);
      try {
        await keep(id, { v: 1, job, tries: 0 });
      } catch (error) {
        mine.delete(id);
        throw error;
      }
      setImmediate(() => void attempt(id, job, 0));
    },

    async takeUp(): Promise<number> {
      const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => KEPT_NAME.test(name)).sort();
      let taken = 0;
      for (const name of names) {
        const id = name.slice(0, -".json".length);
        if (mine.has(id)) continue;
        mine.add(id);
        let kept: KeptJob | null;
        try {
          kept = readKept(JSON.parse(await readFile(fileOf(id), "utf8")) as unknown);
        } catch (error) {
          // Done and removed since the folder was read: nothing to take up.
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            mine.delete(id);
            continue;
          }
          kept = null;
        }
        if (kept === null) {
          note("A kept job could not be read, and was removed");
          await drop(id);
          continue;
        }
        if (kept.tries > retryMs.length) {
          note(`A ${kept.job.kind} job was not taken up again: its ${kept.tries} tries were cut short`);
          await drop(id);
          continue;
        }
        const job = kept.tries === 0 ? asOfNow(kept.job, now()) : kept.job;
        const tries = kept.tries;
        taken += 1;
        setImmediate(() => void attempt(id, job, tries));
      }
      return taken;
    },
  };
}

/**
 * The tick, once a minute and never two at once: the jobs kept and not running taken up, the ended
 * workers tidied away, then the function's own.
 */
export function startTicks(parts: Pick<DockerParts, "runner">, deps: Deps, note: (line: string) => void, jobs?: Pick<KeptJobs, "takeUp">): () => void {
  let going = false;
  const once = async () => {
    if (going) return;
    going = true;
    try {
      const taken = jobs ? await jobs.takeUp().catch((error: unknown) => (note(`Kept jobs could not be taken up: ${safeReason(error)}`), 0)) : 0;
      if (taken > 0) note(`Took up ${taken} kept job(s)`);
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
  const runner = parts.runner;
  const jobs = keptJobs({
    dir: path.join(parts.settings.dataDir, JOBS_DIR),
    run: (job) => handle(job, deps!),
    note: say,
    ...(runner.installStopping ? { held: () => runner.installStopping!() } : {}),
  });
  deps = buildDeps({ docker: parts, enqueue: (job) => jobs.enqueue(job) });
  // The install is up again, before anything is taken: what it is handed from now on runs.
  await runner.installStarted?.().catch((error: unknown) => say(`The install's stop could not be marked as over: ${safeReason(error)}`));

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
  // What was held while the install stopped, and what a stop cut short, is taken up now, before the
  // first tick.
  const taken = await jobs.takeUp().catch((error: unknown) => (say(`Kept jobs could not be taken up: ${safeReason(error)}`), 0));
  if (taken > 0) say(`Took up ${taken} job(s) handed over before Autopilot last stopped.`);
  const stopTicks = startTicks(parts, deps, say, jobs);

  const stop = () => {
    say("Stopping: no new requests are taken. Runs go on in their own workers.");
    stopTicks();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
