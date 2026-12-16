import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { isBucketKey } from "@autopilot/core";
import { MAX_JSON_BYTES, ObjectStore, forEachLine } from "./s3";

/**
 * Autopilot's bucket as files on a volume, for an install that runs without AWS (docker compose).
 * The same keys as the S3 paths, the same answers as ObjectStore in s3.ts, so every caller works
 * unchanged:
 *
 * - Each key is one file under the root. A file's name ends in "~", which no key holds, so a key
 *   and a longer key that starts with it ("config/a" and "config/a/b") never meet on disk.
 * - Every write goes to a temporary file first and is then renamed over the key's file: a reader
 *   sees the old content or the new, never a part.
 * - A version tag per key, as S3's ETag: the SHA-256 of its bytes. It is the same after a restart.
 * - A conditional write (putJsonIf) is checked and made under a lock on its key: a lock in this
 *   process, and a lock file made with O_EXCL beside the key's file, so that two processes on one
 *   volume take turns too. Of two writers that race on the version they read, exactly one wins;
 *   the other is told null, as S3's 412 tells it. Plain writes take the same lock, so a
 *   conditional write never lands over one it did not see.
 * - The signed addresses S3 gives (uploadUrl, downloadUrl) are addresses of the API's own
 *   `/files/` route, signed here with HMAC-SHA256 and good for the seconds asked. A worker is given
 *   the control address (in compose, http://api:8080); a browser a path on the page's own address,
 *   which the web container hands on to the API.
 */

/** What every bucket of Autopilot's answers: ObjectStore on S3, or FileStore on a volume. */
export type BucketObjects = Pick<ObjectStore, keyof ObjectStore>;

/** The bucket a port may use whole, or null: a stand-in the tests pass that is only part of one. */
export function wholeBucket(objects: unknown): BucketObjects | null {
  return objects instanceof ObjectStore || objects instanceof FileStore ? objects : null;
}

/** The path every signed address starts with, on the API. */
export const FILES_PATH = "/files/";

/** The most an upload without a signed size may send. A transcript is cut to 25 MB by its worker. */
export const MAX_UPLOAD_BYTES = 64_000_000;
/** The most an upload with a signed size may send: a piece of the vulnerability data, say. */
export const MAX_EXACT_UPLOAD_BYTES = 1_000_000_000;

/** A lock file older than this was left by a process that died: it is taken over. */
const STALE_LOCK_MS = 30_000;
/** How long a writer waits for another's lock before it gives up. */
const LOCK_WAIT_MS = 20_000;

/** Who a download address is for: a person's browser (the default), or a worker or the API itself. */
export type Reader = "browser" | "service";

export interface FileStoreOptions {
  /** The folder the keys are kept under, on the data volume. */
  root: string;
  /** The key the addresses are signed with: 32 bytes or more. */
  signingKey: Buffer;
  /** The API's address as a worker reaches it, such as http://api:8080. */
  serviceBase: string;
  /** The API's address as a browser reaches it. Left out: a path on the page's own address. */
  browserBase?: string;
  now?: () => number;
}

/** What a signed address allows, once its signature is checked. */
export interface SignedFile {
  op: "get" | "put";
  key: string;
  /** The content type the upload is signed for, or the one a download is answered with. */
  contentType?: string;
  /** The exact size an upload is signed for. */
  bytes?: number;
}

const notFound = (error: unknown) =>
  error instanceof Error && ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR");

/** S3's quoted form, from the bytes themselves. */
export const etagOf = (bytes: Uint8Array | string): string =>
  `"${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}"`;

export class FileStore {
  private readonly root: string;
  private readonly signingKey: Buffer;
  private readonly serviceBase: string;
  private readonly browserBase: string;
  private readonly now: () => number;
  /** The lock each key's writer holds in this process: the end of the last write queued on it. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: FileStoreOptions) {
    if (options.signingKey.length < 32) throw new Error("The files' signing key must be 32 bytes or more");
    this.root = path.resolve(options.root);
    this.signingKey = options.signingKey;
    this.serviceBase = options.serviceBase.replace(/\/+$/, "");
    this.browserBase = (options.browserBase ?? "").replace(/\/+$/, "");
    this.now = options.now ?? Date.now;
  }

  private static checked(key: string): string {
    if (!isBucketKey(key)) throw new Error(`Not a key Autopilot uses: ${key}`);
    return key;
  }

  /** The key's file. Keys hold no "~", so no file is also a folder of a longer key. */
  fileOf(key: string): string {
    return path.join(this.root, ...FileStore.checked(key).split("/")) + "~";
  }

  async getJson(key: string): Promise<unknown> {
    const text = await this.readText(key, MAX_JSON_BYTES);
    return text === null ? null : (JSON.parse(text) as unknown);
  }

  async putJson(key: string, value: unknown): Promise<void> {
    const body = JSON.stringify(value);
    await this.locked(key, async () => {
      await this.replace(key, body);
    });
  }

  async getJsonTagged(
    key: string,
    options: { signal?: AbortSignal; maxBytes?: number } = {},
  ): Promise<{ value: unknown; etag: string } | null> {
    options.signal?.throwIfAborted();
    const text = await this.readText(key, readLimit(options.maxBytes));
    return text === null ? null : { value: JSON.parse(text) as unknown, etag: etagOf(text) };
  }

  /**
   * Writes JSON only when the condition holds, checked and made under the key's lock: `ifNoneMatch`,
   * nothing is there yet; `ifMatch`, what is there has that tag. The new tag, or null when the
   * condition is false (nothing there for `ifMatch` included): then nothing was written.
   */
  async putJsonIf(
    key: string,
    value: unknown,
    condition: { ifNoneMatch: "*" } | { ifMatch: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<string | null> {
    options.signal?.throwIfAborted();
    const body = JSON.stringify(value);
    return await this.locked(key, async () => {
      const there = await this.readBytes(key, Number.MAX_SAFE_INTEGER);
      if ("ifMatch" in condition) {
        if (there === null || etagOf(there) !== condition.ifMatch) return null;
      } else if (there !== null) {
        return null;
      }
      await this.replace(key, body);
      return etagOf(body);
    });
  }

  async getBytes(key: string, maxBytes: number): Promise<Uint8Array | null> {
    return await this.readBytes(key, readLimit(maxBytes));
  }

  async sizeOf(key: string): Promise<number | null> {
    try {
      const info = await stat(this.fileOf(key));
      return info.isFile() ? info.size : null;
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  }

  async readLines(
    key: string,
    onLine: (line: string) => void,
    options: { maxBytes: number; lineMax?: number; signal?: AbortSignal },
  ): Promise<{ bytes: number; cut: boolean } | null> {
    const file = this.fileOf(key);
    let stream;
    try {
      const handle = await open(file, "r");
      stream = handle.createReadStream({ signal: options.signal });
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    try {
      return await forEachLine(stream, onLine, options);
    } finally {
      stream.destroy();
    }
  }

  /** An address a worker uploads one object to, for `seconds`: exactly `bytes` of `contentType` when `exact` is given. */
  async uploadUrl(key: string, contentType: string, seconds: number, exact?: { bytes: number }): Promise<string> {
    if (exact !== undefined && !(Number.isSafeInteger(exact.bytes) && exact.bytes > 0)) {
      throw new Error(`Not a size to sign: ${exact.bytes}`);
    }
    return this.address(this.serviceBase, { op: "put", key: FileStore.checked(key), contentType, ...(exact ? { bytes: exact.bytes } : {}) }, seconds);
  }

  /**
   * An address to download one object from, for `seconds`, answered with `contentType` when given.
   * A browser's is a path on the page's own address; `reader: "service"` gives the control address,
   * for a worker or the API itself.
   */
  async downloadUrl(key: string, seconds: number, options: { contentType?: string; reader?: Reader } = {}): Promise<string> {
    const base = options.reader === "service" ? this.serviceBase : this.browserBase;
    return this.address(base, { op: "get", key: FileStore.checked(key), ...(options.contentType ? { contentType: options.contentType } : {}) }, seconds);
  }

  private address(base: string, signed: SignedFile, seconds: number): string {
    if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error(`Not a time to sign for: ${seconds}`);
    const expires = Math.floor(this.now() / 1000) + seconds;
    const query = new URLSearchParams({ op: signed.op, exp: String(expires) });
    if (signed.contentType !== undefined) query.set("ct", signed.contentType);
    if (signed.bytes !== undefined) query.set("n", String(signed.bytes));
    query.set("sig", this.signature(signed, expires));
    return `${base}${FILES_PATH}${signed.key}?${query.toString()}`;
  }

  private signature(signed: SignedFile, expires: number): string {
    return createHmac("sha256", this.signingKey)
      .update(["autopilot-file", signed.op, signed.key, String(expires), signed.contentType ?? "", signed.bytes === undefined ? "" : String(signed.bytes)].join("\n"))
      .digest("hex");
  }

  /**
   * What an address of the `/files/` route allows: its key, what it may do, the content type and
   * size it was signed for. Null when its signature does not hold or it has run out.
   */
  checkAddress(method: string, pathname: string, search: string): SignedFile | null {
    if (!pathname.startsWith(FILES_PATH)) return null;
    const key = pathname.slice(FILES_PATH.length);
    if (!isBucketKey(key)) return null;
    const query = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    const op = query.get("op");
    if ((op !== "get" || (method !== "GET" && method !== "HEAD")) && (op !== "put" || method !== "PUT")) return null;
    const expires = Number(query.get("exp"));
    if (!Number.isSafeInteger(expires) || expires < Math.floor(this.now() / 1000)) return null;
    const contentType = query.get("ct") ?? undefined;
    const n = query.get("n");
    const bytes = n === null ? undefined : Number(n);
    if (bytes !== undefined && !(Number.isSafeInteger(bytes) && bytes > 0)) return null;
    const signed: SignedFile = { op, key, ...(contentType !== undefined ? { contentType } : {}), ...(bytes !== undefined ? { bytes } : {}) };
    const given = Buffer.from(query.get("sig") ?? "", "hex");
    const wanted = Buffer.from(this.signature(signed, expires), "hex");
    return given.length === wanted.length && timingSafeEqual(given, wanted) ? signed : null;
  }

  /** The key's file to stream to a reader, with its size. Null when there is nothing there. */
  async openForReading(key: string): Promise<{ stream: NodeJS.ReadableStream; bytes: number } | null> {
    try {
      const handle = await open(this.fileOf(key), "r");
      const info = await handle.stat();
      return { stream: handle.createReadStream(), bytes: info.size };
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  }

  /**
   * Takes an upload whole into the key's place: written to a temporary file and renamed over the
   * key's file once all of it is there, under the key's lock. More than `maxBytes` is refused, and
   * so is any size but `exactBytes` when given: then nothing changes.
   */
  async writeFrom(key: string, body: AsyncIterable<Uint8Array>, limits: { maxBytes: number; exactBytes?: number }): Promise<"written" | "too large" | "wrong size"> {
    const file = this.fileOf(key);
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}tmp.${randomBytes(6).toString("hex")}`;
    let bytes = 0;
    let over = false;
    try {
      const out = createWriteStream(temp, { mode: 0o600 });
      await pipeline(
        body,
        async function* (chunks: AsyncIterable<Uint8Array>) {
          for await (const chunk of chunks) {
            bytes += chunk.length;
            if (bytes > limits.maxBytes) {
              over = true;
              return;
            }
            yield chunk;
          }
        },
        out,
      );
      if (over) return "too large";
      if (limits.exactBytes !== undefined && bytes !== limits.exactBytes) return "wrong size";
      await this.locked(key, async () => {
        await rename(temp, file);
      });
      return "written";
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async readText(key: string, maxBytes: number): Promise<string | null> {
    const bytes = await this.readBytes(key, maxBytes);
    return bytes === null ? null : Buffer.from(bytes).toString("utf8");
  }

  private async readBytes(key: string, maxBytes: number): Promise<Buffer | null> {
    const file = this.fileOf(key);
    try {
      const info = await stat(file);
      if (info.size > maxBytes) throw new Error(`${key} is larger than Autopilot reads`);
      const bytes = await readFile(file);
      if (bytes.length > maxBytes) throw new Error(`${key} is larger than Autopilot reads`);
      return bytes;
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  }

  /** Writes the key's whole content: a temporary file, renamed over the key's file. Only under its lock. */
  private async replace(key: string, body: string): Promise<void> {
    const file = this.fileOf(key);
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}tmp.${randomBytes(6).toString("hex")}`;
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(body, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  /**
   * Runs `work` while holding the key's lock: first this process's own (writers of one key go one
   * after another), then the lock file beside the key's file, made only when it is not there
   * (O_EXCL), for another process on the same volume. A lock file left by a process that died is
   * taken over once it is older than STALE_LOCK_MS.
   */
  private async locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = before.then(() => mine);
    this.queues.set(key, queued);
    await before;
    try {
      const lock = `${this.fileOf(key)}lock`;
      await mkdir(path.dirname(lock), { recursive: true });
      await takeLockFile(lock, this.now);
      try {
        return await work();
      } finally {
        await rm(lock, { force: true });
      }
    } finally {
      release();
      if (this.queues.get(key) === queued) this.queues.delete(key);
    }
  }
}

function readLimit(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return MAX_JSON_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 32_000_000) throw new Error(`Not a size Autopilot reads: ${maxBytes}`);
  return maxBytes;
}

async function takeLockFile(lock: string, now: () => number): Promise<void> {
  const started = Date.now();
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const held = await stat(lock).catch(() => null);
    if (held && now() - held.mtimeMs > STALE_LOCK_MS) {
      // Left by a process that died: removed, and made again.
      await rm(lock, { force: true });
      continue;
    }
    if (Date.now() - started > LOCK_WAIT_MS) throw new Error("Another writer held the key's lock too long");
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}
