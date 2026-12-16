import { RUN_ID, isRecord, type CodeClaims, type RunClaims } from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { TRANSCRIPT_TYPE, transcriptKey } from "./transcript";

/** How long an upload address works. The worker asks for it right before it uploads. */
const UPLOAD_SECONDS = 5 * 60;

/**
 * POST /runs/upload from a coding or planning run: an address to upload its transcript to.
 * The run's token has been checked by then, and so has the ticket: a run that
 * has ended is told no before it gets here.
 *
 * The address is good for one object, the run's own transcript, with one content type, for
 * five minutes. It is signed now, with the function's credentials, so it is fresh: an
 * address signed with credentials that have expired does not work.
 *
 * A refusal is a 409 either way: the worker asks again after a 5xx, and a run should not wait
 * at its very end for an upload that will not happen.
 */
export async function transcriptUpload(claims: RunClaims, deps: Deps): Promise<HttpResponse> {
  const objects = deps.ui.objects;
  if (!objects) return json(409, { error: "Autopilot has no bucket for transcripts yet" });
  try {
    const url = await objects.uploadUrl(transcriptKey(claims.runId), TRANSCRIPT_TYPE, UPLOAD_SECONDS);
    return json(200, { url, contentType: TRANSCRIPT_TYPE });
  } catch (error) {
    deps.recent.note("POST /runs/upload", `S3 could not sign an upload for run ${claims.runId}: ${safeReason(error)}`);
    return json(409, { error: "the upload address could not be signed" });
  }
}

/** Where a run's folder on the shared disk goes once no run picks it up: kept 30 days, as every transcript is. */
export const archiveKey = (issueKey: string, runId: string): string => `transcripts/archive/${issueKey}/${runId}.tar.gz`;
export const ARCHIVE_TYPE = "application/gzip";
/** The most a run's packed folder may weigh: Claude Code's session file (RESUME_LIMITS.sessionBytes) and the changes, packed. */
export const ARCHIVE_MAX_BYTES = 200_000_000;
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,7}$/;

/**
 * POST /runs/archive from a coding run, as it ends: an address to upload one packed run folder
 * of its ticket's, from the shared disk, for exactly its size (docs/sessions.md, "Saved as it
 * goes"). The worker sends its ticket's earlier runs, which no run picks up any more, and its
 * own once its work is done. The key names the token's own ticket, so a run archives under no
 * other ticket, and an address is good for five minutes.
 */
export async function archiveUpload(claims: CodeClaims, body: unknown, deps: Deps): Promise<HttpResponse> {
  if (!isRecord(body) || typeof body.runId !== "string" || !RUN_ID.test(body.runId)) {
    return json(400, { error: "runId is not a run's id" });
  }
  const { bytes } = body;
  if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 1 || bytes > ARCHIVE_MAX_BYTES) {
    return json(400, { error: `bytes is not a size from 1 to ${ARCHIVE_MAX_BYTES}` });
  }
  if (!TICKET_KEY.test(claims.issueKey)) return json(409, { error: "the run's ticket cannot name a folder" });
  const objects = deps.ui.objects;
  if (!objects) return json(409, { error: "Autopilot has no bucket for transcripts yet" });
  try {
    const url = await objects.uploadUrl(archiveKey(claims.issueKey, body.runId), ARCHIVE_TYPE, UPLOAD_SECONDS, { bytes });
    return json(200, { url, contentType: ARCHIVE_TYPE });
  } catch (error) {
    deps.recent.note("POST /runs/archive", `S3 could not sign an upload for run ${claims.runId}: ${safeReason(error)}`);
    return json(409, { error: "the upload address could not be signed" });
  }
}
