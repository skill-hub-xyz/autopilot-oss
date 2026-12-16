import {
  CONNECTOR_FIELD_KEYS,
  isRecord,
  type ConnectorChange,
  type ConnectorField,
  type ConnectorFieldKey,
  type ConnectorsConfigData,
  type CredentialProof,
  type CredentialTest,
  type CredentialTry,
  isSignInKind,
  type SignInKind,
} from "@autopilot/core";
import type { CurrentVersion, SecretVersion } from "@autopilot/connectors/aws-sm";
import type { EnvConfig } from "../../config";
import type { Deps } from "../../ports";
import { sinceChange } from "../../stamp";
import { FIELDS, TEAM_SHAPE, last4Of } from "./connector-fields";
import { SEEDED_BY, SEED_FILE, installSeed } from "./install-seed";
import type { ConditionalObjects } from "./lease";

/**
 * What Autopilot keeps about the connectors a person sets in Settings: one document in the
 * bucket, config/connectors.json. It holds the team key a person set, and of each secret only
 * what may be shown (whether it is set, its last four characters, who changed it and when,
 * whether its provider took it, whether a worker proved it) and the version of the secret it
 * replaced, so that it can be put back. A value itself is kept nowhere but Secrets Manager.
 *
 * It is written only with S3's conditions (If-Match on the version read): a save under the
 * lease, and a worker's test report or a webhook's proof beside it, never lose each other's
 * change. A save also notes each secret's version it wrote, for the next save to read.
 */

export const CONNECTORS_KEY = "config/connectors.json";
/** How many changes the record keeps. */
export const HISTORY_KEPT = 20;
/** How long a webhook signed with the previous signing secret is still taken after a change. */
export const WEBHOOK_DAY_MS = 24 * 60 * 60_000;
/** A test in a worker that has not reported after this long is lost. */
export const TEST_LOST_MS = 12 * 60_000;

export interface FieldRecord {
  /** Whether it is set now. A put-back of a value that was not there takes it out. */
  set: boolean;
  last4: string | null;
  /** The team key, or the App's id. Null for every other field. */
  shown: string | null;
  by: string;
  at: string;
  checked: boolean;
  /** The secret's version it replaced, by Secrets Manager's id: what a put-back restores. */
  previous: string | null;
  proof: CredentialProof | null;
  /**
   * Claude's token only: the kind of sign-in its shape says (a plan token, or an API key), kept
   * at the save, never the value (usage-status.ts). Left out for every other field, and for a
   * token saved before this was kept.
   */
  kind?: SignInKind;
  /**
   * Claude's token only: GitHub's number for the account of who saved it (`by` is their login
   * then). Its owner's runs use it (Team, step 3). Left out by a token saved before this was kept.
   */
  byId?: number;
}

export interface TestRecord {
  runId: string;
  startedAt: string;
  by: string;
  last?: { runId: string; at: string; claude: CredentialTry | null; codex: CredentialTry | null };
}

export interface ConnectorsDoc {
  v: 1;
  fields: Partial<Record<ConnectorFieldKey, FieldRecord>>;
  /** The signing secret's day of two: since when, and the version it replaced. */
  /** `previous`: the version the change replaced; null when the old one was stopped at once. */
  webhook: { since: string; previous: string | null; proven: string | null; stoppedOld?: boolean } | null;
  /** Each secret's latest version, as the last save wrote it. */
  versions: { control?: SecretVersion; worker?: SecretVersion };
  test: TestRecord | null;
  history: ConnectorChange[];
}

export const emptyDoc = (): ConnectorsDoc => ({ v: 1, fields: {}, webhook: null, versions: {}, test: null, history: [] });

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

function tryOf(value: unknown): CredentialTry | null {
  return isRecord(value) && typeof value.ok === "boolean" && typeof value.detail === "string"
    ? { ok: value.ok, detail: value.detail }
    : null;
}

function versionOf(value: unknown): SecretVersion | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || value.id === "") return undefined;
  if (value.after === null || typeof value.after === "string") return { id: value.id, after: value.after };
  return { id: value.id };
}

/** The record as kept. Anything that cannot be read in it counts as nothing kept. */
export function docOf(value: unknown): ConnectorsDoc {
  const doc = emptyDoc();
  if (!isRecord(value)) return doc;
  if (isRecord(value.fields)) {
    for (const key of CONNECTOR_FIELD_KEYS) {
      const one = value.fields[key];
      if (!isRecord(one) || typeof one.by !== "string" || typeof one.at !== "string") continue;
      const proof = one.proof === "unproven" || one.proof === "proven" || one.proof === "failed" ? one.proof : null;
      doc.fields[key] = {
        set: one.set !== false,
        last4: str(one.last4),
        shown: str(one.shown),
        by: one.by,
        at: one.at,
        checked: one.checked === true,
        previous: str(one.previous),
        proof,
        ...(key === "claude-token" && isSignInKind(one.kind) ? { kind: one.kind } : {}),
        ...(key === "claude-token" && typeof one.byId === "number" && Number.isSafeInteger(one.byId) && one.byId > 0 ? { byId: one.byId } : {}),
      };
    }
  }
  const hook = value.webhook;
  if (isRecord(hook) && typeof hook.since === "string" && (typeof hook.previous === "string" || hook.stoppedOld === true)) {
    const stoppedOld = hook.stoppedOld === true;
    doc.webhook = { since: hook.since, previous: stoppedOld ? null : str(hook.previous), proven: str(hook.proven), ...(stoppedOld ? { stoppedOld } : {}) };
  }
  if (isRecord(value.versions)) {
    const control = versionOf(value.versions.control);
    const worker = versionOf(value.versions.worker);
    if (control) doc.versions.control = control;
    if (worker) doc.versions.worker = worker;
  }
  const test = value.test;
  if (isRecord(test) && typeof test.runId === "string" && typeof test.startedAt === "string" && typeof test.by === "string") {
    const last = test.last;
    doc.test = {
      runId: test.runId,
      startedAt: test.startedAt,
      by: test.by,
      ...(isRecord(last) && typeof last.runId === "string" && typeof last.at === "string"
        ? { last: { runId: last.runId, at: last.at, claude: tryOf(last.claude), codex: tryOf(last.codex) } }
        : {}),
    };
  }
  if (Array.isArray(value.history)) {
    doc.history = value.history
      .filter(
        (one): one is ConnectorChange =>
          isRecord(one) &&
          typeof one.at === "string" &&
          typeof one.by === "string" &&
          typeof one.field === "string" &&
          (CONNECTOR_FIELD_KEYS as readonly string[]).includes(one.field) &&
          (one.action === "saved" || one.action === "put back" || one.action === "tested"),
      )
      .map((one) => ({
        at: one.at,
        by: one.by,
        field: one.field,
        action: one.action,
        checked: one.checked === true,
        proven: typeof one.proven === "boolean" ? one.proven : null,
      }))
      .slice(0, HISTORY_KEPT);
  }
  return doc;
}

/** Puts a change first in the history, keeping a few. */
export function withChange(doc: ConnectorsDoc, change: ConnectorChange): ConnectorsDoc {
  return { ...doc, history: [change, ...doc.history].slice(0, HISTORY_KEPT) };
}

/** The record and its version. Null version: nothing kept yet. */
export async function readDoc(
  writes: ConditionalObjects,
  signal?: AbortSignal,
): Promise<{ doc: ConnectorsDoc; etag: string | null }> {
  const read = await writes.getJsonTagged(CONNECTORS_KEY, { signal });
  return { doc: docOf(read?.value ?? null), etag: read?.etag ?? null };
}

/**
 * Changes the record: reads it, changes it, and writes it over the version read, trying again
 * when another writer came between. False when it could not be written in a few tries. `change`
 * may say null: nothing to write.
 */
export async function updateDoc(
  writes: ConditionalObjects,
  change: (doc: ConnectorsDoc) => ConnectorsDoc | null,
  signal?: AbortSignal,
): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { doc, etag } = await readDoc(writes, signal);
    const next = change(doc);
    if (next === null) return true;
    const condition = etag === null ? { ifNoneMatch: "*" as const } : { ifMatch: etag };
    if ((await writes.putJsonIf(CONNECTORS_KEY, next, condition, { signal })) !== null) return true;
  }
  return false;
}

/** The team key a person set, if any. */
export const teamOf = (doc: ConnectorsDoc): string | null => {
  const team = doc.fields["linear-team"];
  return team?.set && team.shown ? team.shown : null;
};

/** How long a copy goes by the team key it read before it reads it again, when nothing has changed meanwhile. */
const TEAM_TTL_MS = 15_000;
/** How long a copy that has read the team once waits for the bucket before it goes on with what it has. */
export const TEAM_WAIT_MS = 400;
/** How long a copy that has never read it waits: it does no team-scoped work on a guess. */
export const TEAM_FIRST_WAIT_MS = 3_000;
const envTeams = new WeakMap<EnvConfig, string>();

/**
 * A read of the bucket made on the way to answering a call: what it gave within the wait, or
 * "late". A slow bucket never holds up a call, a webhook included, by more than the wait.
 */
export async function withinWait<T>(work: Promise<T>, ms = TEAM_WAIT_MS): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(resolve, ms, "late");
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The team key: as a person set it in Settings, or else the environment's LINEAR_TEAM_KEY.
 * Every part of the function reads `deps.env.teamKey`; this keeps it as it is kept in the
 * bucket, read again after a few seconds, and at once when the change stamp moved. It never
 * throws. A copy that has read it once goes on with what it has when the bucket is slow or
 * down, after 400 ms at most, and waits again only 15 seconds later. A copy that has never read
 * it waits up to 3 seconds, and answers false if it still could not: the caller then does no
 * team-scoped work, since the environment's team may no longer be the one a person chose.
 */
/** Whether the bucket failed to answer a read in time moments ago: then a call does not wait on it again. */
export const bucketWasLate = (deps: Deps): boolean =>
  deps.webMemory.bucketLateAt !== undefined && deps.now() - deps.webMemory.bucketLateAt < TEAM_TTL_MS;

export async function applyTeamKey(deps: Deps): Promise<boolean> {
  const store = deps.ui.store;
  if (!store) return true;
  if (!envTeams.has(deps.env)) envTeams.set(deps.env, deps.env.teamKey);
  const memory = deps.webMemory;
  if (memory.teamRead && memory.team !== undefined && deps.now() - memory.team < TEAM_TTL_MS && sinceChange(deps, memory.team)) return true;
  const at = deps.now();
  try {
    const read = await withinWait(keptTeam(deps), memory.teamRead ? TEAM_WAIT_MS : TEAM_FIRST_WAIT_MS);
    if (read === "late") memory.bucketLateAt = deps.now();
    else {
      // Read back with the same rule as on save: a value that fails it is not used.
      const set = read;
      deps.env.teamKey = set !== null && TEAM_SHAPE.test(set) ? set : envTeams.get(deps.env)!;
      memory.teamRead = true;
    }
  } catch {
    // The bucket is down: the team stays as it was.
    memory.bucketLateAt = deps.now();
  }
  // Late or not, read again only after the same few seconds: a slow bucket delays one call in
  // fifteen seconds by the wait at most, not every call. A copy that never read it tries each call.
  if (memory.teamRead) memory.team = at;
  return memory.teamRead === true;
}

/**
 * The team set in Settings. With none, and no LINEAR_TEAM_KEY either, the install seed's team
 * (install-seed.ts), saved as the setting once, as Connectors saves it: it then shows there as
 * set, and a person changes it there. A save that came first stands. Throws when the bucket cannot be read.
 */
async function keptTeam(deps: Deps): Promise<string | null> {
  const store = deps.ui.store!;
  const set = teamOf(docOf(await store.get("connectors")));
  if (set !== null || envTeams.get(deps.env)) return set;
  const team = (await installSeed(deps))?.linearTeam ?? null;
  if (team === null) return null;
  if (!TEAM_SHAPE.test(team)) {
    deps.recent.note("linear-team", `the team in ${SEED_FILE} was not used: "${team.slice(0, 20)}" is not a team key`);
    return null;
  }
  const at = new Date(deps.now()).toISOString();
  const seeded = (doc: ConnectorsDoc): ConnectorsDoc | null =>
    teamOf(doc) !== null
      ? null
      : withChange(
          {
            ...doc,
            fields: {
              ...doc.fields,
              "linear-team": { set: true, last4: null, shown: team, by: SEEDED_BY, at, checked: false, previous: null, proof: null },
            },
          },
          { at, by: SEEDED_BY, field: "linear-team", action: "saved", checked: false, proven: null },
        );
  const writes = deps.ui.connectors.writes;
  if (writes) {
    // Other writers came between each try: read it all again on the next call.
    if (!(await updateDoc(writes, seeded))) throw new Error(`${CONNECTORS_KEY} was busy`);
  } else {
    const next = seeded(docOf(await store.get("connectors")));
    if (next) await store.put("connectors", next);
  }
  const kept = teamOf(docOf(await store.get("connectors")));
  if (kept === team) deps.recent.note("linear-team", `set once from ${SEED_FILE}: ${team}`);
  return kept;
}

/** The environment's team key, before any a person set. */
export const envTeamKey = (deps: Deps): string => envTeams.get(deps.env) ?? deps.env.teamKey;

/** The test as the page shows it. */
export function testView(test: TestRecord | null, now: number): CredentialTest | null {
  if (!test) return null;
  if (test.last && test.last.runId === test.runId) {
    const { claude, codex } = test.last;
    const ok = (claude?.ok ?? false) && (codex?.ok ?? false);
    return { state: ok ? "passed" : "failed", at: test.last.at, by: test.by, claude, codex };
  }
  const lost = now - Date.parse(test.startedAt) > TEST_LOST_MS;
  return { state: lost ? "lost" : "running", at: test.startedAt, by: test.by, claude: null, codex: null };
}

/** What may be known of a field that nobody has changed here yet. */
export type Unrecorded = Partial<Record<ConnectorFieldKey, "set" | "not-set" | "unknown">>;

/**
 * Whether the secret no longer holds what the record says of this field: its version is not
 * the one recorded, and the field's value there does not end as recorded. Then AWS's date of
 * the current version, or the record's own time when AWS gave none. The value is compared in
 * memory and never leaves it.
 */
function changedOutside(
  kept: FieldRecord,
  keys: readonly string[],
  recorded: string | null,
  current: CurrentVersion | null | undefined,
): string | null {
  if (current === undefined || current === null || current.version === null || current.version === recorded) return null;
  const main = current.values[keys[keys.length - 1]!];
  const now = main === undefined ? null : last4Of(main);
  if (kept.set && now === kept.last4) return null;
  if (!kept.set && main === undefined) return null;
  return current.createdAt !== null ? new Date(current.createdAt).toISOString() : kept.at;
}

/** The page's view of the record. `canSave`: whether each secret can be saved from here. */
export function configView(
  deps: Deps,
  doc: ConnectorsDoc,
  unrecorded: Unrecorded,
  canSave: { control: boolean; worker: boolean; bucket: boolean },
  /** Each secret's current version as AWS has it; undefined where it could not be read. */
  current: { control?: CurrentVersion | null; worker?: CurrentVersion | null } = {},
): ConnectorsConfigData {
  const now = deps.now();
  const fields: ConnectorField[] = CONNECTOR_FIELD_KEYS.map((key) => {
    const spec = FIELDS[key];
    const kept = doc.fields[key];
    const saveable = canSave.bucket && (spec.kind === "setting" || canSave[spec.home]);
    if (key === "linear-team") {
      return {
        key,
        // Neither set in Settings nor in the install's LINEAR_TEAM_KEY: no team yet.
        state: deps.env.teamKey ? "set" : "not-set",
        value: deps.env.teamKey || null,
        last4: null,
        changedBy: kept?.by ?? null,
        changedAt: kept?.at ?? null,
        checked: kept ? kept.checked : null,
        proof: null,
        outsideAt: null,
        canPutBack: false,
        canSave: canSave.bucket,
      };
    }
    if (!kept) {
      return {
        key,
        state: unrecorded[key] ?? "unknown",
        value: null,
        last4: null,
        changedBy: null,
        changedAt: null,
        checked: null,
        proof: null,
        outsideAt: null,
        canPutBack: false,
        canSave: saveable,
      };
    }
    const outsideAt = spec.kind === "secret" ? changedOutside(kept, spec.keys, doc.versions[spec.home]?.id ?? null, current[spec.home]) : null;
    if (outsideAt !== null) {
      return {
        key,
        state: "set",
        value: null,
        last4: null,
        changedBy: kept.by,
        changedAt: kept.at,
        checked: null,
        proof: null,
        outsideAt,
        canPutBack: false,
        canSave: saveable,
      };
    }
    return {
      key,
      state: kept.set ? "set" : "not-set",
      value: key === "github-app" ? kept.shown : null,
      last4: kept.set ? kept.last4 : null,
      changedBy: kept.by,
      changedAt: kept.at,
      checked: kept.checked,
      proof: spec.kind === "secret" && spec.proven ? kept.proof : null,
      outsideAt: null,
      canPutBack: saveable && kept.previous !== null,
      canSave: saveable,
    };
  });
  const hook = doc.webhook;
  const until = hook ? Date.parse(hook.since) + WEBHOOK_DAY_MS : 0;
  const { env } = deps;
  return {
    fields,
    webhook:
      hook && until > now
        ? {
            since: hook.since,
            until: new Date(until).toISOString(),
            proven: hook.proven,
            oldTaken: hook.stoppedOld !== true && hook.proven === null,
            oldStopped: hook.stoppedOld === true,
          }
        : null,
    test: testView(doc.test, now),
    history: doc.history,
    aws: {
      region: /^arn:aws[\w-]*:ecs:([a-z0-9-]+):/.exec(env.clusterArn)?.[1] ?? null,
      cluster: env.clusterArn.split("/").pop() || null,
      taskDefinition: env.taskDefinition || null,
      readonlyRole: env.ui.readonlyRoleArn?.split("/").pop() || null,
      bucket: env.ui.bucket ?? null,
    },
    generatedAt: new Date(now).toISOString(),
  };
}
