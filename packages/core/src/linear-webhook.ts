import { hmacSha256, isRecord, safeEqual } from "./hmac";

/** The Linear label that starts a run. Compared without regard to case. */
export const TRIGGER_LABEL = "autopilot";

/** Linear's docs: reject a delivery whose timestamp is more than a minute away from now. */
export const LINEAR_REPLAY_WINDOW_MS = 60_000;

/**
 * Linear signs each delivery: the `Linear-Signature` header is the hex HMAC-SHA256 of the
 * raw request body, keyed with the webhook's signing secret.
 */
export function verifyLinearSignature(
  rawBody: Buffer,
  signatureHex: string | undefined,
  secret: string,
): boolean {
  if (!secret) return false;
  if (typeof signatureHex !== "string" || !/^[0-9a-f]{64}$/i.test(signatureHex)) return false;
  return safeEqual(hmacSha256(secret, rawBody), Buffer.from(signatureHex, "hex"));
}

export function isFreshWebhook(webhookTimestamp: unknown, nowMs: number): boolean {
  return (
    typeof webhookTimestamp === "number" &&
    Number.isFinite(webhookTimestamp) &&
    Math.abs(nowMs - webhookTimestamp) <= LINEAR_REPLAY_WINDOW_MS
  );
}

export interface TriggerCandidate {
  issueId: string;
  action: "create" | "update";
  /** Label ids before this change. Set only for an update that changed the labels. */
  previousLabelIds?: string[];
  /** Label ids right after this change, as the event itself reports them. */
  currentLabelIds?: string[];
}

/**
 * Decides from the webhook body alone whether this event could be the trigger label being
 * added. The body is not trusted for more than that: the issue is read again from Linear
 * before anything starts.
 */
export function triggerCandidate(body: unknown): TriggerCandidate | null {
  if (!isRecord(body) || body.type !== "Issue") return null;
  const data = body.data;
  if (!isRecord(data) || typeof data.id !== "string" || data.id === "") return null;

  const currentLabelIds = labelIdsOf(data);
  if (body.action === "create") return { issueId: data.id, action: "create", currentLabelIds };
  if (body.action !== "update") return null;

  // An update that did not touch the labels has no previous label ids.
  const from = body.updatedFrom;
  if (!isRecord(from) || !Array.isArray(from.labelIds)) return null;
  return {
    issueId: data.id,
    action: "update",
    previousLabelIds: from.labelIds.filter(isString),
    currentLabelIds,
  };
}

const isString = (value: unknown): value is string => typeof value === "string";

/** The labels on the ticket right after the event: `labelIds`, or the ids of `labels`. */
function labelIdsOf(data: Record<string, unknown>): string[] | undefined {
  if (Array.isArray(data.labelIds)) return data.labelIds.filter(isString);
  if (Array.isArray(data.labels)) {
    return data.labels.map((label) => (isRecord(label) ? label.id : undefined)).filter(isString);
  }
  return undefined;
}

/**
 * True when this event is the one that put the label on the ticket.
 *
 * The ticket is read again from Linear before this is asked, and by then a later event may
 * have added the label. So the event's own list counts too: if the label is not in it, this
 * event did not add it, and the later event starts the run.
 */
export function labelNewlyAdded(
  candidate: Pick<TriggerCandidate, "action" | "previousLabelIds" | "currentLabelIds">,
  labelId: string,
): boolean {
  if (candidate.currentLabelIds && !candidate.currentLabelIds.includes(labelId)) return false;
  if (candidate.action === "create") return true;
  return !(candidate.previousLabelIds ?? []).includes(labelId);
}
