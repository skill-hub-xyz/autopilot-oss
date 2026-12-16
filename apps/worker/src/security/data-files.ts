import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { request as plainRequest } from "node:http";
import { request } from "node:https";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isBucketUrl, isDownloadUrl } from "../control";
import { readDataManifest, type DataForWorker, type DataManifest, type SignedUpload } from "@autopilot/core/security";

/**
 * Moving Security's files: the vulnerability data's pieces down from the addresses the control
 * function signs, each checked against the size and the SHA-256 its manifest gives, and a
 * worker's own files up to the address signed for exactly their size. Nothing here reads what
 * it moves.
 */

/** The manifest of the data in a data folder, as the runner wrote it beside the pieces. */
export const MANIFEST_FILE = "manifest.json";

/** A download, as fetch makes it. Injected in tests. */
export type Download = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

/** An upload of a file or of bytes, with exactly these headers. Injected in tests. */
export type Upload = (url: string, headers: Record<string, string>, body: Buffer | { file: string }, signal: AbortSignal) => Promise<{ ok: boolean; status: number }>;

/** A piece that is not what its manifest says: the data was gathered again meanwhile. */
export class PieceChanged extends Error {}

export interface Hashed {
  bytes: number;
  sha256: string;
}

export const sha256Of = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export async function hashFile(file: string): Promise<Hashed> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Writes a body to a file as it arrives, and says its size and its SHA-256. Past `maxBytes` it stops. */
export async function saveBody(body: ReadableStream<Uint8Array>, file: string, maxBytes: number): Promise<Hashed> {
  const hash = createHash("sha256");
  let bytes = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        done(new Error("The download is larger than it may be."));
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await mkdir(path.dirname(file), { recursive: true });
  await pipeline(Readable.fromWeb(body as never), count, createWriteStream(file, { mode: 0o644 }));
  return { bytes, sha256: hash.digest("hex") };
}

export const defaultDownload: Download = (url, init) => fetch(url, { signal: init.signal, redirect: "error" });

/** The manifest written beside the pieces of a data folder. Null when there is none. */
export async function localManifest(dir: string): Promise<DataManifest | null> {
  try {
    const read = readDataManifest(JSON.parse(await readFile(path.join(dir, MANIFEST_FILE), "utf8")));
    return typeof read === "string" ? null : read;
  } catch {
    return null;
  }
}

/**
 * Downloads the named pieces of the data into `dir`, each checked against its manifest; a piece
 * already there with the right SHA-256 is kept. Then writes the manifest beside them. Throws
 * PieceChanged when a piece is not what the manifest says: the caller asks for the data again.
 */
export async function fetchPieces(
  dir: string,
  data: DataForWorker,
  names: readonly string[],
  options: { download?: Download; timeoutMs: number },
): Promise<void> {
  const download = options.download ?? defaultDownload;
  for (const name of new Set(names)) {
    const piece = data.manifest.pieces.find((one) => one.name === name);
    if (!piece) continue;
    const file = path.join(dir, piece.name);
    if (!file.startsWith(`${dir}${path.sep}`)) continue;
    const there = await stat(file).catch(() => null);
    if (there?.isFile() && there.size === piece.bytes && (await hashFile(file)).sha256 === piece.sha256) continue;
    const url = data.urls[piece.name];
    if (typeof url !== "string" || !isDownloadUrl(url)) throw new PieceChanged(`There is no address for ${piece.name}.`);
    const signal = AbortSignal.timeout(options.timeoutMs);
    const answer = await download(url, { signal });
    if (!answer.ok || !answer.body) throw new PieceChanged(`${piece.name} could not be downloaded (${answer.status}).`);
    const part = `${file}.part`;
    const got = await saveBody(answer.body, part, piece.bytes);
    if (got.bytes !== piece.bytes || got.sha256 !== piece.sha256) {
      await rm(part, { force: true });
      throw new PieceChanged(`${piece.name} is not the piece its manifest names.`);
    }
    await rename(part, file);
  }
  await writeFile(path.join(dir, MANIFEST_FILE), JSON.stringify(data.manifest), { mode: 0o644 });
}

/**
 * An upload over https, of a file streamed or of bytes, as S3's signed address takes it; over plain
 * http only to the bucket's own address on an install's network (isBucketUrl).
 */
export const defaultUpload: Upload = (url, headers, body, signal) =>
  new Promise((resolve, reject) => {
    const send = url.startsWith("http://") && isBucketUrl(url) ? plainRequest : request;
    const sent = send(url, { method: "PUT", headers, signal }, (answer) => {
      answer.resume();
      answer.on("end", () => resolve({ ok: (answer.statusCode ?? 0) >= 200 && (answer.statusCode ?? 0) < 300, status: answer.statusCode ?? 0 }));
    });
    sent.on("error", reject);
    if (Buffer.isBuffer(body)) sent.end(body);
    else createReadStream(body.file).on("error", reject).pipe(sent);
  });

/** Uploads to a signed address, with the content type and size it was signed for. Throws when the bucket refuses it. */
export async function uploadTo(
  signed: SignedUpload,
  body: Buffer | { file: string },
  options: { upload?: Upload; timeoutMs: number },
): Promise<void> {
  const upload = options.upload ?? defaultUpload;
  const answer = await upload(
    signed.url,
    { "content-type": signed.contentType, "content-length": String(signed.bytes) },
    body,
    AbortSignal.timeout(options.timeoutMs),
  );
  if (!answer.ok) throw new Error(`The bucket refused the upload (${answer.status}).`);
}
