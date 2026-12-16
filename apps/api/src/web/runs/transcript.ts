import { RUN_ID, type TranscriptLink } from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { WebCall } from "../route";

/**
 * A run's transcript: Claude Code's whole stream, as the worker uploaded it at the end of
 * the run (see apps/worker/src/events/transcript.ts). The bucket keeps it for 30 days.
 */

export const transcriptKey = (runId: string): string => `transcripts/${runId}.jsonl`;
export const TRANSCRIPT_TYPE = "application/x-ndjson";

/** How long a download address works. */
const LINK_SECONDS = 5 * 60;

/**
 * GET /api/runs/:id/transcript: an address to download it from, for a few minutes. The
 * screen offers it only once the run's events say the transcript was saved.
 */
export async function transcriptLink(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const runId = call.params.id ?? "";
  if (!RUN_ID.test(runId)) return json(404, { error: "no such run" });
  const objects = deps.ui.objects;
  if (!objects) return json(409, { error: "Autopilot has no bucket for transcripts yet" });
  try {
    const url = await objects.downloadUrl(transcriptKey(runId), LINK_SECONDS);
    const link: TranscriptLink = { url, expiresAt: new Date(deps.now() + LINK_SECONDS * 1000).toISOString() };
    return json(200, link);
  } catch (error) {
    deps.recent.note(`GET /api/runs/${runId}/transcript`, `S3 could not sign the address: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "S3" });
  }
}
