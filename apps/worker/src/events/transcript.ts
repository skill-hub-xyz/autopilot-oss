import { TRANSCRIPT_SAVED } from "@autopilot/core";
import type { UploadPort } from "../control";
import type { Events } from "../emit";
import type { RunLog } from "../log";

/**
 * Claude Code's whole stream, as it printed it, kept for S3. The live screen shows a
 * translation of it; a person who wants every word downloads this.
 *
 * The worker holds no AWS credentials. The control function signs an address for one
 * object, `transcripts/<run id>.jsonl`, right before the upload (an address signed with the
 * function's credentials ends when they do), and the bucket keeps it for 30 days. Every line
 * is cleaned of the run's credentials before it leaves the container.
 */

/** The most that is kept. A run's stream is a few megabytes; what is past this is left out. */
export const TRANSCRIPT_MAX_BYTES = 25_000_000;

export class Transcript {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private dropped = 0;

  constructor(private readonly maxBytes = TRANSCRIPT_MAX_BYTES) {}

  push(chunk: Buffer): void {
    if (this.dropped > 0 || this.size + chunk.length > this.maxBytes) {
      this.dropped += chunk.length;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
  }

  /** Bytes kept so far. */
  get bytes(): number {
    return this.size;
  }

  /** The transcript as it is uploaded: one JSON message per line, each one cleaned. */
  text(log: RunLog): string {
    const lines = Buffer.concat(this.chunks).toString("utf8").split("\n");
    // A line cut where the limit fell is left out whole, and so is the empty end after the last line.
    if (this.dropped > 0 || lines[lines.length - 1] === "") lines.pop();
    const out = lines.map((line) => log.clean(line));
    if (this.dropped > 0) {
      out.push(JSON.stringify({ type: "autopilot", note: `The rest of the stream, ${this.dropped} bytes, was left out.` }));
    }
    return out.length === 0 ? "" : `${out.join("\n")}\n`;
  }
}

export type Put = (url: string, init: { method: "PUT"; headers: Record<string, string>; body: Buffer; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

const defaultPut: Put = (url, init) => fetch(url, init);

export type SaveOutcome = { saved: true; bytes: number } | { saved: false; reason: string };

/**
 * Uploads the transcript, when there is one and the control function gives an address for
 * it. Never throws: a run whose transcript could not be saved still reports its result.
 */
export async function saveTranscript(input: {
  transcript: Transcript;
  control: Partial<UploadPort>;
  log: RunLog;
  events: Events;
  timeoutMs: number;
  put?: Put;
  /**
   * Aborted when the runner gives the save up (after a stop): what is under way ends, and the
   * save says nothing of itself afterwards, so nothing of it follows the run's end.
   */
  signal?: AbortSignal;
}): Promise<SaveOutcome> {
  const { transcript, control, log, events } = input;
  const outcome = await upload(input).catch(
    (error: unknown): SaveOutcome => ({ saved: false, reason: error instanceof Error ? error.message : "unknown error" }),
  );
  if (input.signal?.aborted) return { saved: false, reason: "given up after a stop" };
  if (outcome.saved) {
    log.step(`Saved the transcript: ${kilobytes(outcome.bytes)}`);
    events.emit({ kind: "run", title: TRANSCRIPT_SAVED, meta: kilobytes(outcome.bytes), doing: "Reporting the result" });
  } else if (transcript.bytes > 0 && control.uploadUrl) {
    log.step(`The transcript was not saved: ${log.clean(outcome.reason).slice(0, 200)}`);
  }
  return outcome;
}

async function upload(input: {
  transcript: Transcript;
  control: Partial<UploadPort>;
  log: RunLog;
  timeoutMs: number;
  put?: Put;
  signal?: AbortSignal;
}): Promise<SaveOutcome> {
  const { transcript, control } = input;
  if (transcript.bytes === 0) return { saved: false, reason: "Claude Code printed nothing" };
  if (!control.uploadUrl) return { saved: false, reason: "no way to ask for an upload address" };
  // Asked for now, right before the upload, never earlier. Given up, it is not waited for.
  const target = await untilAborted(control.uploadUrl(), input.signal);
  if (!target) return { saved: false, reason: "the control function gave no upload address" };
  const body = Buffer.from(transcript.text(input.log), "utf8");
  // The address itself is a credential for a few minutes: it is never logged.
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  const answer = await untilAborted(
    (input.put ?? defaultPut)(target.url, { method: "PUT", headers: { "content-type": target.contentType }, body, signal }),
    input.signal,
  );
  if (!answer.ok) return { saved: false, reason: `S3 answered ${answer.status}` };
  return { saved: true, bytes: body.length };
}

/** A promise, or a rejection as soon as `signal` is aborted, whichever comes first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("given up after a stop"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

const kilobytes = (bytes: number) =>
  bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1_000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
