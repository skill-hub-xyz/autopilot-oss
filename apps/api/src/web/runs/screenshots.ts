import { RUN_ID, SCREENSHOT_LIMITS, isRecord, type RunClaims, type ScreenshotLinks } from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import type { WebCall } from "../route";

/**
 * A web run's screenshots: the pictures its agent took of the pages it changed
 * (packages/core/src/screenshots.ts). The worker uploads each through an address signed here
 * for that one object, its size and PNG. A signed-in person's browser shows each through an
 * address signed for a few minutes. They are kept under transcripts/, so the bucket keeps
 * them for 30 days, and the control function's role may already write and read them there.
 */

export const SCREENSHOT_TYPE = "image/png";
export const screenshotKey = (runId: string, n: number): string => `transcripts/screenshots/${runId}/${n}.png`;

/** How long an upload address works. The worker asks right before it uploads. */
const UPLOAD_SECONDS = 5 * 60;
/** How long a picture's address works. The run page asks again before then. */
export const SCREENSHOT_LINK_SECONDS = 15 * 60;

/**
 * What the worker asks for: one address for each picture, by its number and its size. The
 * numbers go up from 1, at most SCREENSHOT_LIMITS.count of them. A string says what is wrong.
 */
export function readShotsAsked(body: unknown): { n: number; bytes: number }[] | string {
  if (!isRecord(body) || !Array.isArray(body.shots)) return "shots must be a list";
  const { shots } = body;
  if (shots.length === 0 || shots.length > SCREENSHOT_LIMITS.count) {
    return `a run uploads 1 to ${SCREENSHOT_LIMITS.count} screenshots`;
  }
  const asked: { n: number; bytes: number }[] = [];
  for (const shot of shots) {
    if (!isRecord(shot)) return "each shot must be an object";
    const { n, bytes } = shot;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > SCREENSHOT_LIMITS.count) {
      return `n must be a whole number from 1 to ${SCREENSHOT_LIMITS.count}`;
    }
    if (asked.some((one) => one.n >= n)) return "the numbers must go up";
    if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 1 || bytes > SCREENSHOT_LIMITS.bytes) {
      return `bytes must be a whole number from 1 to ${SCREENSHOT_LIMITS.bytes}`;
    }
    asked.push({ n, bytes });
  }
  return asked;
}

/**
 * POST /runs/screenshots from a coding run: where to upload its screenshots. Only a coding run
 * asks: a planning run has no browser. The run's token has been checked by then, and so has
 * the ticket: a run that has ended is told no before it gets here.
 *
 * Each address is good for one object, the run's own picture by its number, for exactly the
 * bytes asked for, as PNG, for five minutes. As with the transcript, a refusal is a 409: the
 * run should not wait at its end for an upload that will not happen.
 */
export async function screenshotUploads(claims: RunClaims, body: unknown, deps: Deps): Promise<HttpResponse> {
  const asked = readShotsAsked(body);
  if (typeof asked === "string") return json(400, { error: asked });
  const objects = deps.ui.objects;
  if (!objects) return json(409, { error: "Autopilot has no bucket for screenshots yet" });
  try {
    const uploads = await Promise.all(
      asked.map(async ({ n, bytes }) => ({
        n,
        url: await objects.uploadUrl(screenshotKey(claims.runId, n), SCREENSHOT_TYPE, UPLOAD_SECONDS, { bytes }),
      })),
    );
    return json(200, { contentType: SCREENSHOT_TYPE, uploads });
  } catch (error) {
    deps.recent.note("POST /runs/screenshots", `S3 could not sign the uploads for run ${claims.runId}: ${safeReason(error)}`);
    return json(409, { error: "the upload addresses could not be signed" });
  }
}

/**
 * GET /api/runs/:id/screenshots?count=N: an address for each of the run's first N pictures,
 * for a few minutes. The run page asks once the run's events say the screenshots were saved,
 * and knows from that event how many there are and which page and width each shows.
 */
export async function screenshotLinks(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const runId = call.params.id ?? "";
  if (!RUN_ID.test(runId)) return json(404, { error: "no such run" });
  const count = Number(call.query.get("count"));
  if (!Number.isInteger(count) || count < 1 || count > SCREENSHOT_LIMITS.count) {
    return json(400, { error: `count must be a whole number from 1 to ${SCREENSHOT_LIMITS.count}` });
  }
  const objects = deps.ui.objects;
  if (!objects) return json(409, { error: "Autopilot has no bucket for screenshots yet" });
  try {
    const urls = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        objects.downloadUrl(screenshotKey(runId, i + 1), SCREENSHOT_LINK_SECONDS, { contentType: SCREENSHOT_TYPE }),
      ),
    );
    const links: ScreenshotLinks = {
      urls,
      expiresAt: new Date(deps.now() + SCREENSHOT_LINK_SECONDS * 1000).toISOString(),
    };
    return json(200, links);
  } catch (error) {
    deps.recent.note(`GET /api/runs/${runId}/screenshots`, `S3 could not sign the addresses: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "S3" });
  }
}
