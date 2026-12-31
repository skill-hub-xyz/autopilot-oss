import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { isBucketKey } from "@autopilot/core";

/**
 * Autopilot's own bucket. Three folders, and the control function's role may touch only these:
 *
 * - `config/`: settings a person changes in the web app (the pause switch, MCP servers, runs
 *   marked as flaky). Kept. Under `config/security/`, what Security keeps: the findings, the
 *   settings, and the vulnerability data (packages/core/src/security/kept.ts).
 * - `drafts/`: ticket drafts, gone after 7 days.
 * - `transcripts/`: what Claude Code wrote during a run, gone after 30 days. A worker holds no
 *   AWS credentials, so it uploads through an address signed here. Under
 *   `transcripts/sessions/`, what each coding run's session asked and was told
 *   (docs/sessions.md), and under `transcripts/screenshots/`, the pictures a web run took of
 *   the pages it changed (packages/core/src/screenshots.ts), kept for as long. Under
 *   `transcripts/security/`, what a scan uploaded, until it is read and kept in its place.
 */
export const BUCKET_FOLDERS = ["config/", "drafts/", "transcripts/"] as const;


/** Settings and drafts are small. Anything larger is not read, unless the reader says how much it takes. */
export const MAX_JSON_BYTES = 1_000_000;
/** The most any reader may ask for: what is read is held in memory whole. */
const MAX_READ_BYTES = 32_000_000;

function readLimit(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return MAX_JSON_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_READ_BYTES) {
    throw new Error(`Not a size Autopilot reads: ${maxBytes}`);
  }
  return maxBytes;
}

export class ObjectStore {
  constructor(
    private readonly bucket: string,
    private readonly s3: S3Client = new S3Client({}),
  ) {}

  /** A key in one of the folders, of the characters the bucket's keys are made of (isBucketKey in core). */
  private static checked(key: string): string {
    if (!isBucketKey(key)) throw new Error(`Not a key Autopilot uses: ${key}`);
    return key;
  }

  /** The JSON at a key, or null when there is nothing there. */
  async getJson(key: string): Promise<unknown> {
    let result;
    try {
      result = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: ObjectStore.checked(key) }),
      );
    } catch (error) {
      if (error instanceof Error && error.name === "NoSuchKey") return null;
      if (isAccessDenied(error) && !(await this.exists(key))) return null;
      throw error;
    }
    if ((result.ContentLength ?? 0) > MAX_JSON_BYTES) {
      throw new Error(`${key} is larger than Autopilot reads`);
    }
    const text = (await result.Body?.transformToString("utf-8")) ?? "";
    if (text.length > MAX_JSON_BYTES) throw new Error(`${key} is larger than Autopilot reads`);
    return JSON.parse(text) as unknown;
  }

  /**
   * Whether a key has an object. S3 answers a read of a missing key with "access denied", not
   * "no such key", unless the reader may list the whole bucket, and the role may list only
   * its three folders. A listing of the key's own folder tells the two apart: a key that is
   * not listed is missing, and one that is listed was refused. A listing that is refused too
   * throws, and the read fails.
   */
  private async exists(key: string, signal?: AbortSignal): Promise<boolean> {
    const listed = await this.s3.send(
      new ListObjectsV2Command({ Bucket: this.bucket, Prefix: ObjectStore.checked(key), MaxKeys: 1 }),
      { abortSignal: signal },
    );
    // Keys are listed in order, so the key itself comes before any longer key it starts.
    return listed.Contents?.[0]?.Key === key;
  }

  async putJson(key: string, value: unknown): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: ObjectStore.checked(key),
        Body: JSON.stringify(value),
        ContentType: "application/json",
      }),
    );
  }

  /**
   * The JSON at a key with its ETag, for a write that must find it unchanged (putJsonIf).
   * Null when there is nothing there. `signal` stops the request.
   */
  async getJsonTagged(
    key: string,
    options: { signal?: AbortSignal; maxBytes?: number } = {},
  ): Promise<{ value: unknown; etag: string } | null> {
    const read = await this.readTagged(key, options.signal, readLimit(options.maxBytes));
    return read === null ? null : { value: JSON.parse(read.text) as unknown, etag: read.etag };
  }

  /**
   * What is at a key, as it is: at most `maxBytes` of it, and never a part. Null when there is
   * nothing there. For what a worker uploaded, which is checked against its SHA-256 before it
   * is read as anything.
   */
  async getBytes(key: string, maxBytes: number): Promise<Uint8Array | null> {
    const limit = readLimit(maxBytes);
    let result;
    try {
      result = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: ObjectStore.checked(key) }));
    } catch (error) {
      if (error instanceof Error && error.name === "NoSuchKey") return null;
      if (isAccessDenied(error) && !(await this.exists(key))) return null;
      throw error;
    }
    if ((result.ContentLength ?? 0) > limit) throw new Error(`${key} is larger than Autopilot reads`);
    const bytes = (await result.Body?.transformToByteArray()) ?? new Uint8Array();
    if (bytes.length > limit) throw new Error(`${key} is larger than Autopilot reads`);
    return bytes;
  }

  /**
   * How many bytes the object at a key holds. Null when there is nothing there. It is asked of
   * the listing, so it costs no read: for an object too large to read, such as a piece of the
   * vulnerability data.
   */
  async sizeOf(key: string): Promise<number | null> {
    const listed = await this.s3.send(
      new ListObjectsV2Command({ Bucket: this.bucket, Prefix: ObjectStore.checked(key), MaxKeys: 1 }),
    );
    const first = listed.Contents?.[0];
    return first?.Key === key && typeof first.Size === "number" ? first.Size : null;
  }

  /**
   * Writes JSON only when S3 finds the condition true: `ifNoneMatch: "*"`, nothing is at the
   * key yet; `ifMatch`, what is there is still the version with that ETag. Gives the new
   * ETag, or null when the condition is false (412, or 404 for `ifMatch` with nothing at the
   * key) or another conditional write to the key is under way (409): then nothing was written.
   * `signal` stops the requests.
   *
   * The SDK sends a write again when its answer was lost, and if the first one landed, S3 turns
   * the second down, though what was asked is done. So when S3 turns a write down, the key is
   * read: if it holds exactly what was written, the write counts as done, and its ETag is given.
   * Two writers that would write the same bytes cannot be told apart so: each body written with
   * a condition must be its writer's own (the lock on the MCP servers names its holder).
   */
  async putJsonIf(
    key: string,
    value: unknown,
    condition: { ifNoneMatch: "*" } | { ifMatch: string },
    options: { signal?: AbortSignal; maxBytes?: number } = {},
  ): Promise<string | null> {
    const matching = "ifMatch" in condition;
    const body = JSON.stringify(value);
    let result;
    try {
      result = await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: ObjectStore.checked(key),
          Body: body,
          ContentType: "application/json",
          ...(matching ? { IfMatch: condition.ifMatch } : { IfNoneMatch: "*" }),
        }),
        { abortSignal: options.signal },
      );
    } catch (error) {
      if (!isConditionFailed(error) && !(matching && isNoSuchKey(error))) throw error;
      // Read back up to what its own readers read: a write may be larger than the usual 1 MB.
      const there = await this.readTagged(key, options.signal, readLimit(options.maxBytes));
      return there !== null && there.text === body ? there.etag : null;
    }
    if (!result.ETag) throw new Error(`S3 gave no ETag for ${key}`);
    return result.ETag;
  }

  /**
   * The text at a key, line by line, as it streams: each line is handed to `onLine` and dropped,
   * so an object far larger than any JSON read is never held whole. A line longer than `lineMax`
   * is handed on cut to its first `lineMax` characters (its end is skipped as it streams). Reads at
   * most `maxBytes`; `cut` says the object went on past them. Null when there is nothing there.
   */
  async readLines(
    key: string,
    onLine: (line: string) => void,
    options: { maxBytes: number; lineMax?: number; signal?: AbortSignal },
  ): Promise<{ bytes: number; cut: boolean } | null> {
    let result;
    try {
      result = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: ObjectStore.checked(key) }), {
        abortSignal: options.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "NoSuchKey") return null;
      if (isAccessDenied(error) && !(await this.exists(key, options.signal))) return null;
      throw error;
    }
    const body = result.Body as AsyncIterable<Uint8Array> | undefined;
    if (!body) return { bytes: 0, cut: false };
    return await forEachLine(body, onLine, options);
  }

  /** The text at a key and its ETag. Null when there is nothing there. */
  private async readTagged(
    key: string,
    signal?: AbortSignal,
    maxBytes = MAX_JSON_BYTES,
  ): Promise<{ text: string; etag: string } | null> {
    let result;
    try {
      result = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: ObjectStore.checked(key) }), {
        abortSignal: signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "NoSuchKey") return null;
      if (isAccessDenied(error) && !(await this.exists(key, signal))) return null;
      throw error;
    }
    if ((result.ContentLength ?? 0) > maxBytes) throw new Error(`${key} is larger than Autopilot reads`);
    const text = (await result.Body?.transformToString("utf-8")) ?? "";
    if (text.length > maxBytes) throw new Error(`${key} is larger than Autopilot reads`);
    if (!result.ETag) throw new Error(`S3 gave no ETag for ${key}`);
    return { text, etag: result.ETag };
  }

  /**
   * An address a worker can upload one object to, for a few minutes, with no credentials of
   * its own. It works only for the key signed here.
   *
   * With `exact`, the upload must also send exactly that many bytes, with that content type:
   * both are signed, and S3 turns down an upload whose headers differ. Without it, neither is
   * signed (the presigner leaves both out by default), so the content type is only what the
   * uploader is asked to send.
   */
  async uploadUrl(key: string, contentType: string, seconds: number, exact?: { bytes: number }): Promise<string> {
    if (exact !== undefined && !(Number.isSafeInteger(exact.bytes) && exact.bytes > 0)) {
      throw new Error(`Not a size to sign: ${exact.bytes}`);
    }
    return await getSignedUrl(
      this.s3,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: ObjectStore.checked(key),
        ContentType: contentType,
        ...(exact === undefined ? {} : { ContentLength: exact.bytes }),
      }),
      {
        expiresIn: seconds,
        ...(exact === undefined ? {} : { signableHeaders: new Set(["content-type", "content-length"]) }),
      },
    );
  }

  /**
   * An address a signed-in person's browser can download one object from, for a few minutes.
   * `contentType` is the type S3 answers with, whatever the object was stored with. `reader` says
   * who uses the address (a browser, or a worker or the function itself): S3's is the same for both.
   */
  async downloadUrl(key: string, seconds: number, options: { contentType?: string; reader?: "browser" | "service" } = {}): Promise<string> {
    return await getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: ObjectStore.checked(key),
        ...(options.contentType === undefined ? {} : { ResponseContentType: options.contentType }),
      }),
      { expiresIn: seconds },
    );
  }
}

/** S3's answer to a write over a version of a key that has nothing at it. Not a missing bucket. */
function isNoSuchKey(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return error.name === "NoSuchKey" || (status === 404 && error.name !== "NoSuchBucket");
}

function isAccessDenied(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return error.name === "AccessDenied" || status === 403;
}

/** A conditional write that S3 turned down: the condition was false, or another was under way. */
function isConditionFailed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return (
    error.name === "PreconditionFailed" || error.name === "ConditionalRequestConflict" || status === 412 || status === 409
  );
}

/**
 * Hands each line of a stream of bytes to `onLine` as it comes, decoded as UTF-8, without the line
 * break. At most `maxBytes` are read (`cut` then says there were more); a line longer than
 * `lineMax` characters (default 4 MB) is handed on cut to them, its rest skipped as it streams.
 */
export async function forEachLine(
  chunks: AsyncIterable<Uint8Array>,
  onLine: (line: string) => void,
  options: { maxBytes: number; lineMax?: number },
): Promise<{ bytes: number; cut: boolean }> {
  const lineMax = options.lineMax ?? 4_000_000;
  const decoder = new TextDecoder("utf-8");
  let held = "";
  let skipping = false;
  let bytes = 0;
  const take = (text: string) => {
    let from = 0;
    for (;;) {
      const at = text.indexOf("\n", from);
      if (at === -1) break;
      const part = text.slice(from, at);
      if (!skipping) onLine(held.length + part.length > lineMax ? (held + part.slice(0, Math.max(0, lineMax - held.length))) : held + part);
      held = "";
      skipping = false;
      from = at + 1;
    }
    const rest = text.slice(from);
    if (skipping) return;
    if (held.length + rest.length > lineMax) {
      onLine(held + rest.slice(0, Math.max(0, lineMax - held.length)));
      held = "";
      skipping = true;
    } else held += rest;
  };
  for await (const chunk of chunks) {
    const room = options.maxBytes - bytes;
    if (room <= 0) return { bytes, cut: true };
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    bytes += part.length;
    take(decoder.decode(part, { stream: true }));
    if (chunk.length > room) {
      // What was read of the cut line is left out: only whole lines are handed on.
      return { bytes, cut: true };
    }
  }
  take(decoder.decode());
  if (!skipping && held !== "") onLine(held);
  return { bytes, cut: false };
}
