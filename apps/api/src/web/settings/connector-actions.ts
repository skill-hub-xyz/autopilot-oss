import { randomBytes } from "node:crypto";
import {
  CONNECTOR_FIELD_KEYS,
  claudeTokenKind,
  isRecord,
  type AdminKeyTested,
  type ConnectorFieldKey,
  type ConnectorFieldSaved,
  type OpenAIKeyDoc,
  type SignInKind,
} from "@autopilot/core";
import { SecretIncomplete, TokenSecretBehind, type CurrentVersion, type KeyedWrite } from "@autopilot/connectors/aws-sm";
import { GITHUB_WEBHOOK_SECRET_KEY, WEB_SECRET_KEY } from "../../config";
import { safeReason } from "../../errors";
import { json, publicBaseUrl, type HttpResponse } from "../../http";
import { launchTask } from "../../launch";
import { chooseOpenAIKey, matchOpenAIKey, openaiKeyView } from "../../openai-billing";
import type { Deps } from "../../ports";
import type { WebCall } from "../route";
import type { Checked } from "./connector-checks";
import {
  CONNECTORS_KEY,
  configView,
  emptyDoc,
  readDoc,
  testView,
  updateDoc,
  withChange,
  type ConnectorsDoc,
  type FieldRecord,
  type Unrecorded,
} from "./connector-config";
import { FIELDS, isFieldKey, last4Of, readFieldValue, type ReadValue, type SecretFieldSpec } from "./connector-fields";
import type { CredentialSecret } from "./connector-port";
import { LeaseLost, checkLease, leaseSignal, releaseLease, takeLease, type Lease } from "./lease";
import { NO_BUCKET, upstreamAws } from "./tools";

/**
 * Settings, Connectors: a person sets or replaces a credential, puts the one before back, or
 * has a worker prove Claude's token and Codex's key. Every value is checked for its shape before
 * anything is asked, and with its provider before it is saved where a provider can say. It goes
 * browser, function, Secrets Manager (and its own provider for the check), and nowhere else: no
 * answer, note, record or error carries it. Errors name the field, never the value.
 *
 * A save holds the same lease as a change to the MCP servers (lease.ts), so one change to the
 * secrets is made at a time across every copy of the function. It reads the secret as of the
 * version the last save wrote, changes only its own keys, and writes it whole; then it records
 * what may be shown of it, without the value, in config/connectors.json.
 */

const NOTE = "Settings, Connectors";

export const NOT_ALLOWED = "not allowed yet";
export const WRONG_SHAPE = "not the right shape";
export const BUSY = "another change is being saved";
export const NOT_YET = "the last change cannot be read yet";
export const UNREADABLE = "the secret cannot be read";
export const INCOMPLETE = "the secret would be incomplete";
export const NOTHING_TO_PUT_BACK = "nothing to put back";
export const NO_SECRET = "no secret to keep it in";
export const PREVIOUS_GONE = "the previous one is no longer kept";
export const PREVIOUS_INCOMPLETE = "the previous one is incomplete";
export const TESTING = "a test is running already";
export const NO_ADMIN_KEY = "no admin key";
export const NO_SUCH_KEY = "no such key";

const refuse = (error: string) => json(409, { error });

/** Whether AWS refused for want of permission: the role may not do this yet. */
const notAllowed = (error: unknown) => error instanceof Error && /AccessDenied|not authori[sz]ed/i.test(`${error.name} ${error.message}`);

/** The answer to a change to a secret that failed. Never with a value in it. */
function failedChange(deps: Deps, field: ConnectorFieldKey, error: unknown): HttpResponse {
  if (error instanceof SecretIncomplete) {
    deps.recent.note(NOTE, `${field}: not written, the secret would lack ${error.missing.join(", ")}`);
    return refuse(INCOMPLETE);
  }
  if (error instanceof TokenSecretBehind) return refuse(NOT_YET);
  if (error instanceof Error && /not a JSON object/.test(error.message)) {
    deps.recent.note(NOTE, `${field}: not written, the secret's value is not a JSON object`);
    return refuse(UNREADABLE);
  }
  if (notAllowed(error)) {
    deps.recent.note(NOTE, `${field}: AWS did not allow the change: ${safeReason(error)}`);
    return refuse(NOT_ALLOWED);
  }
  deps.recent.note(NOTE, `${field}: could not be saved: ${safeReason(error)}`);
  return upstreamAws();
}

/** What may be known of each field that nobody changed here: the control secret is read anyway; the worker's is not readable. */
async function unrecorded(deps: Deps): Promise<Unrecorded> {
  try {
    const kept = await deps.secrets();
    return {
      // Linear's two may be missing: an install set up in Autopilot sets them after signing in.
      "linear-api-key": kept.linearApiKey ? "set" : "not-set",
      "linear-webhook-secret": kept.linearWebhookSecret ? "set" : "not-set",
      "github-app": "set",
      "github-client-secret": kept.githubAppClientSecret ? "set" : "not-set",
      "openai-admin-key": kept.openaiAdminKey ? "set" : "not-set",
    };
  } catch {
    return {};
  }
}

/** GET /api/settings/connectors/config */
export async function getConnectorsConfig({ deps }: WebCall): Promise<HttpResponse> {
  const port = deps.ui.connectors;
  let doc: ConnectorsDoc | null = null;
  if (port.writes) {
    try {
      doc = (await readDoc(port.writes)).doc;
    } catch (error) {
      deps.recent.note(`GET ${NOTE}`, `the record could not be read: ${safeReason(error)}`);
      return upstreamAws();
    }
  }
  const canSave = { control: port.control !== null, worker: port.worker !== null, bucket: port.writes !== null };
  // Each secret as AWS has it now, to see whether a record still matches. Read only when
  // something was recorded for it; a secret that cannot be read is taken as matching.
  const recorded = doc ?? emptyDoc();
  const homes = (["control", "worker"] as const).filter((home) =>
    Object.entries(recorded.fields).some(([key, kept]) => kept && FIELDS[key as ConnectorFieldKey]?.kind === "secret" && (FIELDS[key as ConnectorFieldKey] as SecretFieldSpec).home === home),
  );
  const current: { control?: CurrentVersion | null; worker?: CurrentVersion | null } = {};
  await Promise.all(
    homes.map(async (home) => {
      const secret = port[home];
      if (!secret) return;
      const keys = CONNECTOR_FIELD_KEYS.flatMap((key) => {
        const spec = FIELDS[key];
        return spec.kind === "secret" && spec.home === home ? spec.keys : [];
      });
      current[home] = await secret.current(keys).catch(() => undefined);
    }),
  );
  return json(200, { ...configView(deps, recorded, await unrecorded(deps), canSave, current), openai: await openaiKeyView(deps) });
}

/** A provider's answer, as the page's refusal. Null: it took the value. */
function refusalOf(
  deps: Deps,
  field: ConnectorFieldKey,
  checked: Checked<string>,
  words: Record<string, string>,
): HttpResponse | null {
  if (checked.outcome === "ok") return null;
  deps.recent.note(NOTE, `${field}: not saved, ${checked.outcome}${checked.reason ? `: ${checked.reason}` : ""}`);
  return refuse(words[checked.outcome] ?? "github did not confirm the client secret");
}

/** The App's public client id, from GitHub, with the App's key as it is now. */
async function clientIdOf(deps: Deps): Promise<string> {
  deps.webMemory.clientId ??= (await (await deps.githubApp()).describe()).clientId;
  return deps.webMemory.clientId;
}

/**
 * Asks the value's provider before it is saved. Null: taken, or a field no call can check.
 * `checked` says which.
 */
async function check(deps: Deps, field: ConnectorFieldKey, read: ReadValue): Promise<{ refusal: HttpResponse | null; checked: boolean }> {
  const { checks } = deps.ui.connectors;
  const value = Object.values(read.values)[0] ?? "";
  switch (field) {
    case "linear-api-key": {
      const checked = await checks.linear(value, deps.env.teamKey);
      return {
        checked: true,
        refusal: refusalOf(deps, field, checked, {
          refused: "linear refused the key",
          unreachable: "linear could not be reached",
          "no-team": "linear has no such team",
        }),
      };
    }
    case "github-app": {
      const checked = await checks.githubApp(read.values.GITHUB_APP_ID!, read.values.GITHUB_APP_PRIVATE_KEY!);
      return {
        checked: true,
        refusal: refusalOf(deps, field, checked, {
          refused: "github refused the key",
          unreachable: "github could not be reached",
          "not-installed": "the app is not installed everywhere",
        }),
      };
    }
    case "github-client-secret": {
      let clientId: string;
      try {
        clientId = await clientIdOf(deps);
      } catch (error) {
        deps.recent.note(NOTE, `${field}: not saved, the App's client id could not be read: ${safeReason(error)}`);
        return { checked: true, refusal: refuse("github could not be reached") };
      }
      if (!clientId) return { checked: true, refusal: refuse("github did not confirm the client secret") };
      const checked = await checks.githubClientSecret(clientId, value);
      return {
        checked: true,
        refusal: refusalOf(deps, field, checked, {
          refused: "github refused the client secret",
          unconfirmed: "github did not confirm the client secret",
        }),
      };
    }
    case "openai-admin-key": {
      // One small read of the organization's costs: only an admin key may.
      const checked = await checks.openaiAdmin(value, deps.now());
      return {
        checked: true,
        refusal: refusalOf(deps, field, checked, {
          refused: "openai refused the admin key",
          unreachable: "openai could not be reached",
        }),
      };
    }
    case "codex-key": {
      const checked = await checks.openai(value);
      return {
        checked: true,
        refusal: refusalOf(deps, field, checked, {
          refused: "openai refused the key",
          unreachable: "openai could not be reached",
        }),
      };
    }
    default:
      // The webhook's signing secret and Claude's token: no call can check them.
      return { checked: false, refusal: null };
  }
}

/** Runs a change to a secret under the lease. */
async function underLease(
  deps: Deps,
  field: ConnectorFieldKey,
  change: (held: { lease: Lease; signal: AbortSignal }) => Promise<HttpResponse>,
): Promise<HttpResponse> {
  const writes = deps.ui.connectors.writes!;
  let lease: Lease | null;
  try {
    lease = await takeLease(deps, writes);
  } catch (error) {
    deps.recent.note(NOTE, `${field}: the lease could not be taken: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (!lease) return refuse(BUSY);
  const signal = leaseSignal(deps, lease);
  try {
    return await change({ lease, signal });
  } catch (error) {
    if (error instanceof LeaseLost || signal.aborted) {
      deps.recent.note(NOTE, `${field}: the change took too long`);
      return upstreamAws();
    }
    throw error;
  } finally {
    await releaseLease(deps, writes, lease);
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The keys a secret must still have after a change. The worker's are the port's when it names
 * them: ECS names both of its keys in the task definition, so there both are needed; a runner that
 * hands the worker only what is set needs Claude's token alone, and Codex is optional.
 */
const requiredOf = (deps: Deps, spec: SecretFieldSpec): readonly string[] =>
  spec.home === "worker" ? (deps.ui.connectors.workerRequired ?? spec.required) : spec.required;

/** Errors that say for certain nothing was written. */
const surelyUnwritten = (error: unknown) =>
  error instanceof SecretIncomplete ||
  error instanceof TokenSecretBehind ||
  notAllowed(error) ||
  (error instanceof Error && /not a JSON object/.test(error.message));

/**
 * After a write that failed or ran out of time, whether AWS took it all the same: the secret's
 * current version is read again, and if it is new and holds exactly these values, the change
 * was made and is recorded as made. Null: it was not, or that cannot be known.
 */
async function landedAnyway(
  secret: CredentialSecret,
  spec: SecretFieldSpec,
  values: Readonly<Record<string, string | null>>,
  from: string | null,
): Promise<KeyedWrite | null> {
  try {
    const now = await secret.current(spec.keys);
    if (!now?.version || now.version === from) return null;
    const holds = spec.keys.every((key) => (values[key] ?? undefined) === now.values[key]);
    return holds ? { version: { id: now.version, after: null }, before: from } : null;
  } catch {
    return null;
  }
}

/**
 * Writes these values of a field under the lease, from the version the record names. A write
 * that fails in a way that may still have landed is looked at again (landedAnyway). `guard`
 * may refuse once the record is read under the lease.
 */
async function writeField(
  deps: Deps,
  field: ConnectorFieldKey,
  spec: SecretFieldSpec,
  secret: CredentialSecret,
  values: Readonly<Record<string, string | null>>,
  held: { lease: Lease; signal: AbortSignal },
  guard?: (doc: ConnectorsDoc) => HttpResponse | null,
): Promise<HttpResponse | { written: KeyedWrite; signal: AbortSignal | undefined }> {
  const writes = deps.ui.connectors.writes!;
  let from: string | null = null;
  let tried = false;
  try {
    const { doc } = await readDoc(writes, held.signal);
    const refusal = guard?.(doc);
    if (refusal) return refusal;
    from = doc.versions[spec.home]?.id ?? null;
    checkLease(deps, held.lease);
    tried = true;
    const written = await secret.change(values, {
      required: requiredOf(deps, spec),
      from: doc.versions[spec.home] ?? null,
      signal: held.signal,
      onBefore: (before) => {
        from = before;
      },
    });
    return { written, signal: held.signal };
  } catch (error) {
    const landed = tried && !surelyUnwritten(error) ? await landedAnyway(secret, spec, values, from) : null;
    if (landed) {
      deps.recent.note(NOTE, `${field}: the write answered with an error but AWS took it; recorded as made`);
      return { written: landed, signal: held.signal.aborted ? undefined : held.signal };
    }
    if (error instanceof LeaseLost || held.signal.aborted) throw error;
    return failedChange(deps, field, error);
  }
}

/**
 * Writes the record of a change made to a secret. A record that cannot be kept leaves the
 * secret changed: the page says so, and the card is behind until the next change.
 */
async function record(
  deps: Deps,
  spec: SecretFieldSpec,
  field: ConnectorFieldKey,
  written: KeyedWrite,
  kept: FieldRecord,
  action: "saved" | "put back",
  signal: AbortSignal | undefined,
  stopOld = false,
): Promise<boolean> {
  const writes = deps.ui.connectors.writes!;
  try {
    return await updateDoc(
      writes,
      (doc) => {
        const next: ConnectorsDoc = {
          ...doc,
          fields: { ...doc.fields, [field]: kept },
          versions: { ...doc.versions, [spec.home]: written.version },
        };
        if (field === "linear-webhook-secret") {
          next.webhook = stopOld
            ? { since: kept.at, previous: null, proven: null, stoppedOld: true }
            : written.before === null
              ? null
              : { since: kept.at, previous: written.before, proven: null };
        }
        return withChange(next, { at: kept.at, by: kept.by, field, action, checked: kept.checked, proven: null });
      },
      signal,
    );
  } catch (error) {
    deps.recent.note(NOTE, `${field}: saved, but its record could not be kept: ${safeReason(error)}`);
    return false;
  }
}

/** After a change to the control secret, this copy uses it at once; the others learn through the change stamp. */
async function afterControlChange(deps: Deps, field: ConnectorFieldKey): Promise<void> {
  if (field === "github-app" || field === "github-client-secret") deps.webMemory.clientId = undefined;
  await deps.secrets({ fresh: true }).catch(() => undefined);
}

function saidOf(spec: SecretFieldSpec, recorded: boolean, action: "saved" | "put back"): string {
  const done = action === "saved" ? "Saved" : "The previous one is back";
  const when =
    spec.home === "worker"
      ? " Used by runs that start from now on; runs already going keep the one they started with. Test it to prove it."
      : " Autopilot uses it from now on.";
  return `${done}.${when}${recorded ? "" : " Its record could not be kept, so the card may be behind."}`;
}

/** POST /api/settings/connectors/:field/save */
export async function saveConnectorField({ deps, params, body, who }: WebCall): Promise<HttpResponse> {
  const field = params.field ?? "";
  if (!isFieldKey(field)) return json(404, { error: "no such field" });
  const read = readFieldValue(field, body);
  if (read === null) return json(400, { error: WRONG_SHAPE });
  const port = deps.ui.connectors;
  const writes = port.writes;
  if (!writes) return refuse(NO_BUCKET);
  const spec = FIELDS[field];

  if (spec.kind === "setting") return await saveTeam(deps, read.shown!, who.login);

  const secret: CredentialSecret | null = port[spec.home];
  if (!secret) return refuse(NO_SECRET);
  const { refusal, checked } = await check(deps, field, read);
  if (refusal) return refusal;

  const response = await underLease(deps, field, async (held) => {
    const wrote = await writeField(deps, field, spec, secret, read.values, held);
    if ("statusCode" in wrote) return wrote;
    const { written, signal } = wrote;
    const kept: FieldRecord = {
      set: true,
      last4: read.last4,
      shown: read.shown,
      by: who.login,
      at: iso(deps.now()),
      checked,
      // A value set aside as leaked is never offered back.
      previous: read.stopOld ? null : written.before,
      proof: spec.proven ? "unproven" : null,
      ...kindOf(field, read.values),
      ...(field === "claude-token" ? { byId: who.id } : {}),
    };
    const recorded = await record(deps, spec, field, written, kept, "saved", signal, read.stopOld === true);
    deps.recent.note(NOTE, `${who.login} saved ${field}${checked ? ", checked with its provider" : ""}${read.stopOld ? ", the old one stopped at once" : ""}`);
    const said = read.stopOld
      ? `Saved. The old one is no longer taken: only webhooks signed with this one reach Autopilot.${recorded ? "" : " Its record could not be kept, so the card may be behind."}`
      : saidOf(spec, recorded, "saved");
    return json(200, { field, said } satisfies ConnectorFieldSaved);
  });
  if (response.statusCode === 200 && spec.home === "control") await afterControlChange(deps, field);
  return await withKeyFound(deps, field, response, read.values);
}

/**
 * After the OpenAI admin key or the Codex key was saved or put back: which of the account's keys
 * is Autopilot's is found again (openai-billing.ts), with the value just saved in memory, and the
 * answer says what was found. Nothing more when no admin key is saved. Never fails the save.
 */
async function withKeyFound(deps: Deps, field: ConnectorFieldKey, response: HttpResponse, values: Record<string, string>): Promise<HttpResponse> {
  if (response.statusCode !== 200 || (field !== "openai-admin-key" && field !== "codex-key")) return response;
  let admin: string | null = values.OPENAI_ADMIN_KEY ?? null;
  if (admin === null) admin = (await deps.secrets().catch(() => null))?.openaiAdminKey ?? null;
  if (admin === null) return response;
  const found = await matchOpenAIKey(deps, { admin, ...(values.CODEX_API_KEY ? { codex: values.CODEX_API_KEY } : {}) });
  const answer = JSON.parse(response.body) as ConnectorFieldSaved;
  return json(200, { ...answer, said: `${answer.said} ${keyFoundWords(found)}`.trim() } satisfies ConnectorFieldSaved);
}

/** What the match found, in a sentence: never a value. */
function keyFoundWords(found: OpenAIKeyDoc | null): string {
  if (found === null) return "";
  if (found.keyId !== null) return `Autopilot's key on the OpenAI account is "${found.name ?? found.keyId}": what OpenAI charged it shows on Usage within a few minutes.`;
  if (found.failed !== null) return `${found.failed} Autopilot tries again within half an hour.`;
  return "Choose below which of the account's keys is Autopilot's.";
}

/** The team key: checked with Linear, with the key Autopilot has, then kept in the bucket. */
async function saveTeam(deps: Deps, team: string, login: string): Promise<HttpResponse> {
  const field: ConnectorFieldKey = "linear-team";
  let apiKey: string;
  try {
    apiKey = (await deps.secrets()).linearApiKey;
  } catch (error) {
    deps.recent.note(NOTE, `${field}: the control secret could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
  const checked = await deps.ui.connectors.checks.linear(apiKey, team);
  const refusal = refusalOf(deps, field, checked, {
    refused: "linear refused the key",
    unreachable: "linear could not be reached",
    "no-team": "linear has no such team",
  });
  if (refusal) return refusal;
  const at = iso(deps.now());
  try {
    const kept = await updateDoc(deps.ui.connectors.writes!, (doc) =>
      withChange(
        {
          ...doc,
          fields: {
            ...doc.fields,
            [field]: { set: true, last4: null, shown: team, by: login, at, checked: true, previous: null, proof: null },
          },
        },
        { at, by: login, field, action: "saved", checked: true, proven: null },
      ),
    );
    if (!kept) return refuse(BUSY);
  } catch (error) {
    deps.recent.note(NOTE, `${field}: could not be saved: ${safeReason(error)}`);
    return upstreamAws();
  }
  deps.env.teamKey = team;
  deps.webMemory.team = deps.now();
  deps.recent.note(NOTE, `${login} set the team to ${team}`);
  return json(200, { field, said: `Saved. Autopilot works on team ${team} from now on.` } satisfies ConnectorFieldSaved);
}

/**
 * POST /api/settings/connectors/:field/put-back: the value the last change replaced, only for
 * this field. It is checked with its provider as a save is, and refused if it would take a key
 * out or leave one empty: a sign-in secret GitHub has revoked since, put back, would lock
 * everyone out, and nobody could then repair it here.
 */
export async function putBackConnectorField({ deps, params, who }: WebCall): Promise<HttpResponse> {
  const field = params.field ?? "";
  if (!isFieldKey(field)) return json(404, { error: "no such field" });
  const spec = FIELDS[field];
  if (spec.kind !== "secret") return refuse(NOTHING_TO_PUT_BACK);
  const port = deps.ui.connectors;
  const writes = port.writes;
  if (!writes) return refuse(NO_BUCKET);
  const secret = port[spec.home];
  if (!secret) return refuse(NO_SECRET);

  let previous: string | null;
  let found: Record<string, string> | null;
  try {
    previous = (await readDoc(writes)).doc.fields[field]?.previous ?? null;
    if (previous === null) return refuse(NOTHING_TO_PUT_BACK);
    found = await secret.valuesAt(previous, spec.keys);
  } catch (error) {
    return failedChange(deps, field, error);
  }
  // Secrets Manager drops old versions in time: then the previous value is gone, and nothing changes.
  if (found === null) {
    deps.recent.note(NOTE, `${field}: the version to put back is no longer kept`);
    return refuse(PREVIOUS_GONE);
  }
  if (spec.keys.some((key) => !found[key]?.trim())) {
    deps.recent.note(NOTE, `${field}: the version to put back lacks part of it; nothing changed`);
    return refuse(PREVIOUS_INCOMPLETE);
  }
  const main = found[spec.keys[spec.keys.length - 1]!]!;
  const shown = field === "github-app" ? (found.GITHUB_APP_ID ?? null) : null;
  const { refusal, checked } = await check(deps, field, { values: found, last4: last4Of(main), shown });
  if (refusal) return refusal;

  const values: Record<string, string> = Object.fromEntries(spec.keys.map((key) => [key, found[key]!]));
  const response = await underLease(deps, field, async (held) => {
    // Another change since the one this puts back: it is not put back over it.
    const wrote = await writeField(deps, field, spec, secret, values, held, (doc) =>
      (doc.fields[field]?.previous ?? null) === previous ? null : refuse(BUSY),
    );
    if ("statusCode" in wrote) return wrote;
    const { written, signal } = wrote;
    const kept: FieldRecord = {
      set: true,
      last4: last4Of(main),
      shown,
      by: who.login,
      at: iso(deps.now()),
      checked,
      previous: written.before,
      proof: spec.proven ? "unproven" : null,
      ...kindOf(field, values),
      ...(field === "claude-token" ? { byId: who.id } : {}),
    };
    const recorded = await record(deps, spec, field, written, kept, "put back", signal);
    deps.recent.note(NOTE, `${who.login} put back the previous ${field}${checked ? ", checked with its provider" : ""}`);
    return json(200, { field, said: saidOf(spec, recorded, "put back") } satisfies ConnectorFieldSaved);
  });
  if (response.statusCode === 200 && spec.home === "control") await afterControlChange(deps, field);
  return await withKeyFound(deps, field, response, values);
}

/**
 * POST /api/settings/connectors/openai-admin-key/test: one small read of OpenAI's costs, of one
 * day, with the admin key saved now, in the control function (the worker never has it). The
 * answer says how it went; the test is recorded with the changes.
 */
export async function testAdminKey({ deps, params, who }: WebCall): Promise<HttpResponse> {
  if (params.field !== "openai-admin-key") return json(404, { error: "no such field" });
  let key: string | null;
  try {
    key = (await deps.secrets({ fresh: true })).openaiAdminKey ?? null;
  } catch (error) {
    deps.recent.note(`${NOTE}, admin key test`, `the control secret could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (key === null) return refuse(NO_ADMIN_KEY);
  const checked = await deps.ui.connectors.checks.openaiAdmin(key, deps.now());
  const ok = checked.outcome === "ok";
  deps.recent.note(`${NOTE}, admin key test`, `${who.login} tested the OpenAI admin key: ${checked.outcome}${checked.reason ? `, ${checked.reason}` : ""}`);
  const writes = deps.ui.connectors.writes;
  if (writes) {
    const at = iso(deps.now());
    await updateDoc(writes, (doc) => withChange(doc, { at, by: who.login, field: "openai-admin-key", action: "tested", checked: ok, proven: null })).catch(() => false);
  }
  const said = ok
    ? "OpenAI's costs for the last day were read with this key."
    : checked.outcome === "refused"
      ? "OpenAI did not let this key read the organization's costs: it must be an admin key of this organization."
      : "OpenAI could not be reached, so the key was not tried. Try again in a moment.";
  return json(200, { ok, said } satisfies AdminKeyTested);
}

/** POST /api/settings/connectors/openai-admin-key/key: which of the account's keys, as listed, is Autopilot's. */
export async function chooseAdminKeyFor({ deps, params, body, who }: WebCall): Promise<HttpResponse> {
  if (params.field !== "openai-admin-key") return json(404, { error: "no such field" });
  const id = isRecord(body) && typeof body.id === "string" && /^[\w-]{1,100}$/.test(body.id) && Object.keys(body).length === 1 ? body.id : null;
  if (id === null) return json(400, { error: WRONG_SHAPE });
  let outcome: Awaited<ReturnType<typeof chooseOpenAIKey>>;
  try {
    outcome = await chooseOpenAIKey(deps, id);
  } catch (error) {
    deps.recent.note(NOTE, `Autopilot's OpenAI key could not be kept: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (outcome === "no bucket") return refuse(NO_BUCKET);
  if (outcome === "no such key") return refuse(NO_SUCH_KEY);
  deps.recent.note(NOTE, `${who.login} chose Autopilot's OpenAI key`);
  return json(200, { field: "openai-admin-key", said: "Saved. What OpenAI charged this key shows on Usage within a few minutes." } satisfies ConnectorFieldSaved);
}

/**
 * POST /api/settings/connectors/test: one small worker task in which the worker itself asks
 * Claude, and Codex, for one word, with the token and the key ECS gave it. That is the only true
 * test: ECS hands a task the secret's values as they are when it starts.
 */
export async function testCredentials({ deps, request, who }: WebCall): Promise<HttpResponse> {
  const writes = deps.ui.connectors.writes;
  if (!writes) return refuse(NO_BUCKET);
  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) return refuse("the control function does not know its own address");
  const note = `${NOTE}, test`;

  const runId = randomBytes(6).toString("hex");
  const startedAt = iso(deps.now());
  let before: ConnectorsDoc["test"] = null;
  try {
    const { doc, etag } = await readDoc(writes);
    if (testView(doc.test, deps.now())?.state === "running") return refuse(TESTING);
    before = doc.test;
    // Of two tests started at once, one starts: the record is written over the version read.
    const condition = etag === null ? { ifNoneMatch: "*" as const } : { ifMatch: etag };
    const next: ConnectorsDoc = { ...doc, test: { runId, startedAt, by: who.login } };
    if ((await writes.putJsonIf(CONNECTORS_KEY, next, condition)) === null) return refuse(TESTING);
  } catch (error) {
    deps.recent.note(note, `the test could not be recorded: ${safeReason(error)}`);
    return upstreamAws();
  }

  const undo = async () => {
    await updateDoc(writes, (doc) => (doc.test?.runId === runId ? { ...doc, test: before } : null)).catch(() => false);
  };
  let outcome;
  try {
    outcome = await launchTask({ deps, claims: { v: 1, kind: "connector-test", runId }, baseUrl });
  } catch (error) {
    await undo();
    deps.recent.note(note, `the test could not be started: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (outcome.outcome === "busy") {
    await undo();
    return refuse("every agent slot is in use");
  }
  deps.recent.note(note, `${who.login} started a test of Claude and Codex, ${runId}`);
  return json(200, { runId });
}

/** Claude's token's kind of sign-in, from its shape: kept with its record, never the value. */
function kindOf(field: string, values: Record<string, string>): { kind?: SignInKind } {
  if (field !== "claude-token") return {};
  const kind = claudeTokenKind(values.CLAUDE_CODE_OAUTH_TOKEN ?? "");
  return kind === null ? {} : { kind };
}

/** What setup saves of the GitHub App GitHub made from its manifest (first-run.ts). */
export interface SetupAppValues {
  appId: string;
  privateKey: string;
  clientSecret: string;
  /** Null: the App was made with its webhook off, and has none. */
  webhookSecret: string | null;
}

/**
 * Setup's save of the GitHub App: its id and key, its client secret for signing in, its webhook
 * secret when it has one, and a key that signs sessions and run tokens when the secret has none
 * yet, all in one write to the control secret under the lease, recorded as Settings' own saves
 * are. Null: saved. Otherwise the refusal, as a save in Settings would answer it. No value is
 * ever in what it answers or notes.
 */
export async function saveSetupApp(deps: Deps, app: SetupAppValues, by: string): Promise<HttpResponse | null> {
  const port = deps.ui.connectors;
  const writes = port.writes;
  if (!writes) return refuse(NO_BUCKET);
  const secret = port.control;
  if (!secret) return refuse(NO_SECRET);
  const read = readFieldValue("github-app", { appId: app.appId, privateKey: app.privateKey });
  if (read === null) {
    deps.recent.note(NOTE, "setup: GitHub's App is not the right shape: its id or its key");
    return json(502, { error: "upstream", connector: "GitHub" });
  }
  const field: ConnectorFieldKey = "github-app";
  const response = await underLease(deps, field, async (held) => {
    // A key that signs already stays: sessions and runs in use were signed with it.
    let signing: string | null;
    try {
      signing = (await secret.current(["RUN_TOKEN_KEY"], held.signal))?.values.RUN_TOKEN_KEY ? null : randomBytes(32).toString("hex");
    } catch (error) {
      return failedChange(deps, field, error);
    }
    const values: Record<string, string> = {
      ...read.values,
      [WEB_SECRET_KEY]: app.clientSecret,
      ...(app.webhookSecret ? { [GITHUB_WEBHOOK_SECRET_KEY]: app.webhookSecret } : {}),
      ...(signing ? { RUN_TOKEN_KEY: signing } : {}),
    };
    const spec: SecretFieldSpec = { ...(FIELDS[field] as SecretFieldSpec), keys: Object.keys(values) };
    const wrote = await writeField(deps, field, spec, secret, values, held);
    if ("statusCode" in wrote) return wrote;
    const at = iso(deps.now());
    const kept = (last4: string, shown: string | null): FieldRecord => ({
      set: true,
      last4,
      shown,
      by,
      at,
      checked: true,
      previous: wrote.written.before,
      proof: null,
    });
    const recorded = await updateDoc(
      writes,
      (doc) =>
        withChange(
          {
            ...doc,
            fields: { ...doc.fields, "github-app": kept(read.last4!, app.appId), "github-client-secret": kept(last4Of(app.clientSecret), null) },
            versions: { ...doc.versions, control: wrote.written.version },
          },
          { at, by, field, action: "saved", checked: true, proven: null },
        ),
      wrote.signal,
    ).catch(() => false);
    deps.recent.note(NOTE, `setup saved the GitHub App ${app.appId}${signing ? " and a new signing key" : ""}${recorded ? "" : "; its record could not be kept"}`);
    return json(200, {});
  });
  if (response.statusCode !== 200) return response;
  await afterControlChange(deps, field);
  return null;
}
