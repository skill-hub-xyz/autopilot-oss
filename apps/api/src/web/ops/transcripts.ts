import type { ObjectStorePort } from "../../ports";
import { transcriptKey } from "../runs/transcript";
import type { TranscriptsPort } from "./port";

/**
 * A run's transcript, read for its log. The bucket's own interface reads only small JSON, so
 * the transcript is read the way a person's browser downloads it: through an address signed
 * for that one object, for a minute. The address never leaves this function.
 */

/** The worker keeps at most 25 MB of a transcript, and a line that says what it left out. */
export const TRANSCRIPT_READ_BYTES = 26_000_000;
const LINK_SECONDS = 60;
const READ_MS = 15_000;

export function transcriptReader(
  objects: Pick<ObjectStorePort, "downloadUrl">,
  fetchImpl: typeof fetch = fetch,
): TranscriptsPort {
  return {
    read: async (runId) => {
      const url = await objects.downloadUrl(transcriptKey(runId), LINK_SECONDS, { reader: "service" });
      const answer = await fetchImpl(url, { signal: AbortSignal.timeout(READ_MS) });
      // S3 answers 403 for a key that is not there unless the reader may list the whole bucket,
      // which this role may not. The run's events said it was saved, so it is gone: the bucket
      // keeps transcripts for 30 days.
      if (answer.status === 404 || answer.status === 403) {
        await answer.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!answer.ok) throw new Error(`S3 answered ${answer.status}`);
      const size = Number(answer.headers.get("content-length") ?? "0");
      if (size > TRANSCRIPT_READ_BYTES) {
        await answer.body?.cancel().catch(() => undefined);
        throw new Error(`the transcript is larger than ${TRANSCRIPT_READ_BYTES} bytes`);
      }
      const text = await answer.text();
      if (text.length > TRANSCRIPT_READ_BYTES) throw new Error(`the transcript is larger than ${TRANSCRIPT_READ_BYTES} bytes`);
      return text;
    },
  };
}
