import { verifyLinearSignature } from "@autopilot/core";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { WEBHOOK_DAY_MS, bucketWasLate, docOf, updateDoc, withinWait } from "./connector-config";
import { heedStamp } from "../../stamp";

/**
 * The day after the Linear webhook's signing secret changed in Settings. Linear signs with the
 * new one only once a person has put it in Linear as well, and a copy of the function may still
 * hold the old one for up to a minute: so for a day, a webhook signed with the secret it
 * replaced is still taken, and none is dropped. The card shows when a webhook first came that
 * the new secret proves.
 *
 * Nothing here is asked unless a change opened the day: a webhook that does not match is then
 * checked again with the secret read afresh, and with the previous one (read once by its
 * version from Secrets Manager, and kept in this copy's memory only).
 */

const NOTE = "Linear webhook";
/** How long a copy goes by the day as it read it. */
const WINDOW_TTL_MS = 60_000;
/** A copy reads the control secret afresh for a webhook that does not match at most this often. */
const FRESH_EVERY_MS = 10_000;

type Window = NonNullable<Deps["webMemory"]["webhookWindow"]>;

/** The day as kept, read at most once a minute. Null: no day is open. */
async function openWindow(deps: Deps): Promise<Window | null> {
  const memory = deps.webMemory;
  const now = deps.now();
  let window = memory.webhookWindow;
  if (!window || now - window.at >= WINDOW_TTL_MS) {
    const store = deps.ui.store;
    if (!store) return null;
    try {
      // A bucket that does not answer in time leaves the day as this copy last knew it.
      const read = bucketWasLate(deps) ? "late" : await withinWait(store.get("connectors"));
      if (read === "late") return window && window.since !== null && now < window.until && !window.proven ? window : null;
      const hook = docOf(read).webhook;
      window = hook
        ? {
            at: now,
            since: hook.since,
            until: Date.parse(hook.since) + WEBHOOK_DAY_MS,
            previous: hook.previous,
            proven: hook.proven !== null,
            // The same day as before keeps the previous secret it read.
            ...(memory.webhookWindow?.previous === hook.previous && memory.webhookWindow.previousSecret !== undefined
              ? { previousSecret: memory.webhookWindow.previousSecret }
              : {}),
          }
        : { at: now, since: null, until: 0, previous: null, proven: true };
      memory.webhookWindow = window;
    } catch {
      return null;
    }
  }
  return window.since !== null && now < window.until ? window : null;
}

/** The signing secret the change replaced. Null when it cannot be read. */
async function previousSecret(deps: Deps, window: Window): Promise<string | null> {
  if (window.previousSecret !== undefined) return window.previousSecret;
  const control = deps.ui.connectors.control;
  if (!control || window.previous === null) return null;
  try {
    const values = await control.valuesAt(window.previous, ["LINEAR_WEBHOOK_SECRET"]);
    window.previousSecret = values?.LINEAR_WEBHOOK_SECRET ?? null;
  } catch (error) {
    deps.recent.note(NOTE, `the previous signing secret could not be read: ${safeReason(error)}`);
    window.previousSecret = null;
  }
  return window.previousSecret;
}

/**
 * Whether a webhook that the kept signing secret does not prove is one to take: the day after a
 * change is open, and the secret read afresh, or the one it replaced, proves it.
 */
export async function signedWithinChange(deps: Deps, body: Buffer, signature: string): Promise<boolean> {
  const window = await openWindow(deps);
  if (!window) return false;
  const memory = deps.webMemory;
  const now = deps.now();
  // The kept secret is out of date only when something changed since it was read: the change
  // stamp, looked at no more than every ten seconds, says so. Then, and only then, it is read
  // again; an unknown signature alone never makes this copy read Secrets Manager.
  if (memory.webhookFreshAt === undefined || now - memory.webhookFreshAt >= FRESH_EVERY_MS) {
    memory.webhookFreshAt = now;
    try {
      await heedStamp(deps);
      const current = (await deps.secrets()).linearWebhookSecret;
      if (verifyLinearSignature(body, signature, current)) {
        await markProven(deps, window, body, signature);
        return true;
      }
    } catch {
      // The previous one may still prove it.
    }
  }
  // Once a webhook signed with the new secret has come, Linear has switched: the old one is
  // no longer taken, whatever is left of the day.
  if (window.proven) return false;
  const previous = await previousSecret(deps, window);
  if (previous !== null && verifyLinearSignature(body, signature, previous)) {
    deps.recent.note(NOTE, "signed with the previous signing secret: taken, as it is less than a day since the change");
    return true;
  }
  return false;
}

/**
 * A webhook the kept secret proved: during the day, it may be the first one the new secret
 * proves. Not when the previous secret proves it too (a copy that still held the old one).
 * Never fails, and writes once.
 */
export async function noteProvenWebhook(deps: Deps, body: Buffer, signature: string): Promise<void> {
  const window = await openWindow(deps).catch(() => null);
  if (!window || window.proven) return;
  await markProven(deps, window, body, signature);
}

async function markProven(deps: Deps, window: Window, body: Buffer, signature: string): Promise<void> {
  if (window.proven) return;
  const previous = await previousSecret(deps, window);
  if (previous === null || verifyLinearSignature(body, signature, previous)) return;
  const writes = deps.ui.connectors.writes;
  if (!writes) return;
  window.proven = true;
  const at = new Date(deps.now()).toISOString();
  try {
    await updateDoc(writes, (doc) =>
      doc.webhook && doc.webhook.previous === window.previous && doc.webhook.proven === null
        ? { ...doc, webhook: { ...doc.webhook, proven: at } }
        : null,
    );
    deps.recent.note(NOTE, "the first webhook signed with the new signing secret came");
  } catch (error) {
    window.proven = false;
    deps.recent.note(NOTE, `that the new signing secret works could not be recorded: ${safeReason(error)}`);
  }
}
