import {
  OPENAI_BILLING_KEY,
  OPENAI_KEY_KEY,
  billingDays,
  billingDue,
  billingStart,
  codexCharged,
  matchKey,
  readOpenAIBilling,
  readOpenAIKeyDoc,
  withBillingDue,
  withBillingFailed,
  withBillingRead,
  withBillingTried,
  type CodexCharged,
  type OpenAIBillingDoc,
  type OpenAIKeyDoc,
  type OpenAIKeyView,
} from "@autopilot/core";
import { randomBytes } from "node:crypto";
import { OpenAIAdmin, OpenAIAdminError } from "@autopilot/connectors/openai-admin";
import type { Deps } from "./ports";
import { moveStamp } from "./stamp";
import { readDoc } from "./web/settings/connector-config";
import type { ConditionalObjects } from "./web/settings/lease";

/**
 * What OpenAI charged Autopilot's Codex (core's openai-billing.ts; docs/how-it-works.md, "What
 * OpenAI charged"). Only the control function reads it, with the organization admin key saved in
 * Settings (the control secret's OPENAI_ADMIN_KEY): the worker never has it.
 *
 * Which of the account's keys is Autopilot's: OpenAI lists each project's keys with a redacted
 * value ("sk-abc...def"), and the one that matches the Codex key saved in Settings is it, compared
 * in memory and never kept. None or several match: Settings lists the keys by name and a person
 * chooses. It is made again when either key is saved again (by the Settings record's time of each).
 *
 * The tick reads the billing at most every 30 minutes (BILLING_EVERY_MS), one copy at a time: the
 * read is claimed in the document by a conditional write before it starts. GET only, to
 * api.openai.com only. Nothing here notes a key or what OpenAI answered: only its status.
 */

const WHERE = "OpenAI billing";
/** No read starts with less of the function's time left. */
const RESERVE_MS = 30_000;

/** Set outside Autopilot: no record of the save. */
const OUTSIDE = "outside";

type Objects = ConditionalObjects;

const objectsOf = (deps: Deps): Objects | null => deps.ui.development.writes ?? null;

const adminOf = (deps: Deps, key: string, signal?: AbortSignal) => new OpenAIAdmin(key, { fetchImpl: deps.fetchOpenAI, ...(signal ? { signal } : {}) });

/** One plain line for the page: what went wrong, never what OpenAI answered. */
export function failureLine(error: unknown, what: "billing" | "keys"): string {
  const thing = what === "billing" ? "what OpenAI charged" : "the account's keys";
  if (error instanceof OpenAIAdminError && error.refused) return `OpenAI refused the admin key, so ${thing} could not be read.`;
  if (error instanceof OpenAIAdminError && error.status === 0) return `OpenAI could not be reached, so ${thing} could not be read.`;
  if (error instanceof OpenAIAdminError) return `OpenAI did not answer as expected (it said ${error.status}), so ${thing} could not be read.`;
  return `Something went wrong, so ${thing} could not be read.`;
}

/** For the function's own notes: the status only. */
const reasonOf = (error: unknown) => (error instanceof OpenAIAdminError ? error.message : error instanceof Error ? error.name : "an error");

/** The admin key, when one is saved. Null when none is, or the secret cannot be read. Never throws. */
async function adminKey(deps: Deps, fresh = false): Promise<string | null> {
  try {
    return (await deps.secrets(fresh ? { fresh: true } : undefined)).openaiAdminKey ?? null;
  } catch {
    return null;
  }
}

async function readTagged<T>(objects: Objects, key: string, read: (value: unknown) => T | null): Promise<{ doc: T | null; etag: string | null }> {
  const there = await objects.getJsonTagged(key);
  return { doc: there === null ? null : read(there.value), etag: there?.etag ?? null };
}

/** Changes a document over the version read, a few tries. `change` says null for nothing to write. True when it wrote. */
async function change<T>(objects: Objects, key: string, read: (value: unknown) => T | null, next: (doc: T | null) => T | null): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { doc, etag } = await readTagged(objects, key, read);
    const value = next(doc);
    if (value === null) return false;
    const condition = etag === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: etag };
    if ((await objects.putJsonIf(key, value, condition)) !== null) return true;
  }
  return false;
}

/** The two saves a match is made for: each key's Settings record time, or "outside". */
async function saveStamps(deps: Deps): Promise<{ admin: string; codex: string }> {
  const writes = deps.ui.connectors.writes;
  if (!writes) return { admin: OUTSIDE, codex: OUTSIDE };
  const { doc } = await readDoc(writes);
  const at = (field: "openai-admin-key" | "codex-key") => (doc.fields[field]?.set ? doc.fields[field]!.at : OUTSIDE);
  return { admin: at("openai-admin-key"), codex: at("codex-key") };
}

/** The Codex key the worker runs with, read in memory to match. Null when it cannot be read. */
async function codexKey(deps: Deps): Promise<string | null> {
  try {
    return (await deps.ui.connectors.worker?.current(["CODEX_API_KEY"]))?.values.CODEX_API_KEY ?? null;
  } catch {
    return null;
  }
}

/**
 * Finds which of the account's keys is Autopilot's, and keeps it (OPENAI_KEY_KEY). `keys` are
 * given when the caller has them in memory (a save): else the admin key is read from the control
 * secret and the Codex key from the worker's. The next tick reads the billing for the key found,
 * unless `due` is false (the tick itself). Never throws: a failure is kept as one line.
 */
export async function matchOpenAIKey(
  deps: Deps,
  given: { admin?: string | null; codex?: string | null; due?: boolean } = {},
): Promise<OpenAIKeyDoc | null> {
  const objects = objectsOf(deps);
  if (!objects) return null;
  const admin = given.admin ?? (await adminKey(deps));
  if (admin === null) return null;
  const codex = given.codex ?? (await codexKey(deps));
  let stamps = { admin: OUTSIDE, codex: OUTSIDE };
  try {
    stamps = await saveStamps(deps);
  } catch {
    // Without the record the match is made for keys set outside: the next save makes it again.
  }
  const at = deps.now();
  let doc: OpenAIKeyDoc;
  try {
    const listed = await adminOf(deps, admin).keys();
    const found = matchKey(listed, codex ?? "");
    doc = {
      v: 1,
      keyId: found.key?.id ?? null,
      name: found.key?.name ?? null,
      how: found.key ? "matched" : null,
      ...stamps,
      at,
      choices: found.choices,
      failed: null,
    };
    deps.recent.note(WHERE, found.key ? "Autopilot's key found on the OpenAI account" : `Autopilot's key not told from ${listed.length} keys: a person chooses`);
  } catch (error) {
    deps.recent.note(WHERE, `the account's keys could not be listed: ${reasonOf(error)}`);
    doc = { v: 1, keyId: null, name: null, how: null, ...stamps, at, choices: [], failed: failureLine(error, "keys") };
  }
  try {
    await change(objects, OPENAI_KEY_KEY, readOpenAIKeyDoc, () => doc);
    if (given.due !== false) await change(objects, OPENAI_BILLING_KEY, readOpenAIBilling, withBillingDue);
    await moveStamp(deps).catch(() => undefined);
  } catch (error) {
    deps.recent.note(WHERE, `which key is Autopilot's was not kept: ${reasonOf(error)}`);
  }
  return doc;
}

/** Whether the kept match is for the saves as they are now, and did not fail. */
const matchStale = (doc: OpenAIKeyDoc | null, stamps: { admin: string; codex: string }) =>
  doc === null || doc.admin !== stamps.admin || doc.codex !== stamps.codex || (doc.keyId === null && doc.failed !== null);

/**
 * A person's choice of Autopilot's key, among the ones listed (POST
 * /api/settings/connectors/openai-admin-key/key). "no such key" when it is not one of them.
 */
export async function chooseOpenAIKey(deps: Deps, id: string): Promise<"chosen" | "no such key" | "no bucket"> {
  const objects = objectsOf(deps);
  if (!objects) return "no bucket";
  let chosen = false;
  await change(objects, OPENAI_KEY_KEY, readOpenAIKeyDoc, (doc): OpenAIKeyDoc | null => {
    const one = doc?.choices.find((choice) => choice.id === id);
    chosen = doc !== null && one !== undefined;
    return doc && one ? { ...doc, keyId: one.id, name: one.name, how: "chosen", at: deps.now() } : null;
  });
  if (!chosen) return "no such key";
  await change(objects, OPENAI_BILLING_KEY, readOpenAIBilling, withBillingDue);
  await moveStamp(deps).catch(() => undefined);
  return "chosen";
}

/**
 * The tick's part: when a read is due and an admin key is saved, Autopilot's key (matched again
 * when either key was saved since), then the costs and the completions' tokens since the first
 * day to read, kept with the days before. A failure keeps what was read, with one line. Never
 * throws; says what it did for the tick's outcome, or nothing.
 */
export async function billingTick(deps: Deps, options: { timeLeft?: () => number } = {}): Promise<string> {
  const objects = objectsOf(deps);
  if (!objects) return "";
  try {
    const { doc, etag } = await readTagged(objects, OPENAI_BILLING_KEY, readOpenAIBilling);
    const now = deps.now();
    if (!billingDue(doc, now)) return "";
    if (options.timeLeft !== undefined && options.timeLeft() < RESERVE_MS) return "";
    const admin = await adminKey(deps);
    if (admin === null) return "";
    // One copy reads: the claim is written over the version read.
    const condition = etag === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: etag };
    const claim = randomBytes(8).toString("hex");
    if ((await objects.putJsonIf(OPENAI_BILLING_KEY, withBillingTried(doc, now, claim), condition)) === null) return "";
    // The read's ending, good or failed, changes the document only while it still carries this
    // claim: a key saved meanwhile makes the next read due at once, and that read's claim, and
    // what it keeps, are newer than this one's.
    let ours = true;
    const ifOurs = (next: (kept: OpenAIBillingDoc | null) => OpenAIBillingDoc) => (kept: OpenAIBillingDoc | null) => {
      ours = kept?.claim === claim;
      return ours ? next(kept) : null;
    };

    let keyDoc = (await readTagged(objects, OPENAI_KEY_KEY, readOpenAIKeyDoc)).doc;
    if (matchStale(keyDoc, await saveStamps(deps).catch(() => ({ admin: OUTSIDE, codex: OUTSIDE })))) keyDoc = await matchOpenAIKey(deps, { admin, due: false });
    const keyId = keyDoc?.keyId ?? null;
    if (keyId === null) return "OpenAI billing: Autopilot's key is not known";

    const { start, full } = billingStart(doc, keyId, now);
    const startSeconds = Date.parse(`${start}T00:00:00Z`) / 1000;
    const signal = options.timeLeft === undefined ? undefined : AbortSignal.timeout(Math.max(1_000, options.timeLeft() - RESERVE_MS / 2));
    const reader = adminOf(deps, admin, signal);
    try {
      const [costs, usage] = await Promise.all([reader.costs(startSeconds), reader.completions(startSeconds, [keyId])]);
      const days = billingDays(costs, usage, keyId, start);
      await change(objects, OPENAI_BILLING_KEY, readOpenAIBilling, ifOurs((kept) => withBillingRead(kept, { keyId, start, days, at: deps.now() })));
      if (!ours) {
        deps.recent.note(WHERE, "a newer read took its place: what this one read is not kept");
        return "OpenAI billing: read, but a newer read took its place";
      }
      await moveStamp(deps).catch(() => undefined);
      return `OpenAI billing: read ${full ? "30 days" : "the last 3 days"}`;
    } catch (error) {
      deps.recent.note(WHERE, `not read: ${reasonOf(error)}`);
      const line = failureLine(error, "billing");
      const before = doc?.failed?.line ?? null;
      await change(objects, OPENAI_BILLING_KEY, readOpenAIBilling, ifOurs((kept) => withBillingFailed(kept, deps.now(), line)));
      if (!ours) {
        deps.recent.note(WHERE, "a newer read took its place: its failure is not kept");
        return "OpenAI billing: not read";
      }
      // The page says it once: the stamp moves when the line is new.
      if (before !== line) await moveStamp(deps).catch(() => undefined);
      return "OpenAI billing: not read";
    }
  } catch (error) {
    deps.recent.note(WHERE, `the tick's read failed: ${reasonOf(error)}`);
    return "";
  }
}

/** The Usage page's Codex card, for the last `days` days. Never throws: what cannot be read reads as nothing read. */
export async function chargedView(deps: Deps, days: number): Promise<CodexCharged> {
  const adminSet = (await adminKey(deps)) !== null;
  const objects = objectsOf(deps);
  let doc: OpenAIBillingDoc | null = null;
  let keyDoc: OpenAIKeyDoc | null = null;
  if (adminSet && objects) {
    try {
      [doc, keyDoc] = await Promise.all([
        readTagged(objects, OPENAI_BILLING_KEY, readOpenAIBilling).then((one) => one.doc),
        readTagged(objects, OPENAI_KEY_KEY, readOpenAIKeyDoc).then((one) => one.doc),
      ]);
    } catch (error) {
      deps.recent.note(WHERE, `what OpenAI charged could not be read from the bucket: ${reasonOf(error)}`);
    }
  }
  return codexCharged({ doc, keyDoc, adminSet, nowMs: deps.now(), days });
}

/** Settings' view of the admin key's findings. Null when no admin key is saved. Never throws. */
export async function openaiKeyView(deps: Deps): Promise<OpenAIKeyView | null> {
  if ((await adminKey(deps)) === null) return null;
  const objects = objectsOf(deps);
  const empty: OpenAIKeyView = { key: null, choices: [], failed: null, readAt: null, readFailed: null };
  if (!objects) return empty;
  try {
    const [billing, keyDoc] = await Promise.all([
      readTagged(objects, OPENAI_BILLING_KEY, readOpenAIBilling).then((one) => one.doc),
      readTagged(objects, OPENAI_KEY_KEY, readOpenAIKeyDoc).then((one) => one.doc),
    ]);
    const key = keyDoc?.keyId && keyDoc.how ? { id: keyDoc.keyId, name: keyDoc.name ?? keyDoc.keyId, how: keyDoc.how } : null;
    const read = billing !== null && key !== null && billing.keyId === key.id;
    return {
      key,
      choices: keyDoc?.choices ?? [],
      failed: keyDoc?.failed ?? null,
      readAt: read && billing.readAt !== null ? new Date(billing.readAt).toISOString() : null,
      readFailed: read ? (billing.failed?.line ?? null) : null,
    };
  } catch (error) {
    deps.recent.note(WHERE, `the admin key's findings could not be read: ${reasonOf(error)}`);
    return empty;
  }
}
