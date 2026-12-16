import { createHash } from "node:crypto";
import {
  isFreshWebhook,
  isRecord,
  triggerCandidate,
  verifyLinearSignature,
} from "@autopilot/core";
import { json, publicBaseUrl, type HttpRequest, type HttpResponse } from "./http";
import type { Deps } from "./ports";
import { plainName } from "./recent";
import { ticketChanged } from "./held";
import { moveStamp } from "./stamp";
import { noteProvenWebhook, signedWithinChange } from "./web/settings/connector-webhook";

const WHAT = "Linear webhook";

/**
 * Linear expects an answer within five seconds, so this only checks that the delivery is
 * genuine and could be the trigger label, then hands the work to a second invocation.
 */
export async function handleLinearWebhook(
  request: HttpRequest,
  deps: Deps,
): Promise<HttpResponse> {
  const secrets = await deps.secrets();
  const signature = request.headers["linear-signature"];
  const matches = verifyLinearSignature(request.rawBody, signature, secrets.linearWebhookSecret);
  // For a day after the signing secret changed in Settings, the one it replaced is still taken.
  if (matches && signature) await noteProvenWebhook(deps, request.rawBody, signature);
  if (!matches && !(signature && (await signedWithinChange(deps, request.rawBody, signature)))) {
    deps.recent.note(
      WHAT,
      !secrets.linearWebhookSecret
        ? "refused: no Linear webhook signing secret is set"
        : signature
          ? "refused: the signature does not match LINEAR_WEBHOOK_SECRET"
          : "refused: no Linear-Signature header",
    );
    return json(401, { error: "bad signature" });
  }

  let body: unknown;
  try {
    body = JSON.parse(request.rawBody.toString("utf8"));
  } catch {
    deps.recent.note(WHAT, "refused: the body is not JSON");
    return json(400, { error: "the body is not JSON" });
  }

  // Genuine but old: acknowledge it so Linear stops retrying, and do nothing.
  const receivedAt = deps.now();
  if (!isRecord(body) || !isFreshWebhook(body.webhookTimestamp, receivedAt)) {
    deps.recent.note(WHAT, "ignored: the delivery is older than a minute");
    return json(200, { ok: true, ignored: "the delivery is older than a minute" });
  }

  // Linear says something of a ticket changed, whatever it is: the screens that show the
  // ticket read again (stamp.ts). It rides beside what follows, and holds none of it up.
  // A ticket changed: when it is held, or blocks one that is, that one is looked at in the next
  // minute rather than within five (held.ts). One read of the bucket, beside the rest; it never fails.
  const changed = body.type === "Issue" && isRecord(body.data) && typeof body.data.id === "string" ? body.data.id : null;
  const moved = Promise.all([moveStamp(deps), changed === null ? undefined : ticketChanged(deps, changed)]);

  const candidate = triggerCandidate(body);
  if (!candidate) {
    deps.recent.note(WHAT, `ignored: ${describeEvent(body)} is not a label change on a ticket`);
    await moved;
    return json(200, { ok: true, ignored: "not a label change on a ticket" });
  }

  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) {
    deps.recent.note(WHAT, "failed: this function cannot tell its own address");
    await moved;
    return json(500, { error: "this function cannot tell its own address" });
  }

  // The id comes from the signed body, never from a header, which a sender could change.
  // The send time is left out, so the same event sent a second time gets the same id.
  const deliveryId = createHash("sha256")
    .update(JSON.stringify({ ...body, webhookTimestamp: undefined }))
    .digest("hex");

  await Promise.all([deps.enqueue({ kind: "start", candidate, deliveryId, baseUrl, receivedAt }), moved]);
  deps.recent.note(WHAT, `accepted: ${describeEvent(body)}, handed to the start job`);
  return json(200, { ok: true, accepted: true });
}

/**
 * The kind of event, the names of the fields it says changed, and whether it lists the
 * ticket's labels as they are after the change. Names only, no values: enough to see what
 * Linear really sends when a label is added, which its docs do not show.
 */
function describeEvent(body: Record<string, unknown>): string {
  const kind = `${plainName(body.type) || "unknown"} ${plainName(body.action) || "event"}`;
  const notes: string[] = [];
  if (isRecord(body.updatedFrom)) {
    const changed = Object.keys(body.updatedFrom).map(plainName).filter(Boolean).sort().slice(0, 15);
    notes.push(`changed: ${changed.join(", ") || "nothing"}`);
  }
  if (body.type === "Issue" && isRecord(body.data)) {
    const sent = Array.isArray(body.data.labelIds)
      ? "sent as labelIds"
      : Array.isArray(body.data.labels)
        ? "sent as labels"
        : "not sent";
    notes.push(`labels after the change: ${sent}`);
  }
  return notes.length > 0 ? `${kind} (${notes.join("; ")})` : kind;
}
