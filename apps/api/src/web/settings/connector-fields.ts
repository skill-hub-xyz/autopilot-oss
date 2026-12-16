import { createPrivateKey } from "node:crypto";
import { isRecord, type ConnectorFieldKey } from "@autopilot/core";
import { OPENAI_ADMIN_SECRET_KEY, SECRET_KEYS, WEB_SECRET_KEY } from "../../config";

/**
 * What a person can set on Settings, Connectors, where each is kept, and the shape each must
 * have. Every secret stays in the secret and under the key it has always had, so nothing
 * moves and the setup script still works as a last resort: the control function's own
 * credentials in the control secret, the worker's two in the worker secret. The team key is
 * no secret: it is a setting in the bucket (connector-config.ts). The OpenAI admin key is the
 * control function's, optional: only it reads OpenAI's billing, and the worker never gets it.
 */

/** The worker's secret: ECS names each key in the task definition, so a task cannot start without either. */
export const WORKER_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY"] as const;

export type SecretHome = "control" | "worker";

export interface SecretFieldSpec {
  kind: "secret";
  home: SecretHome;
  /** The secret's keys this field sets, together. */
  keys: readonly string[];
  /** Keys the secret must still have after a change. */
  required: readonly string[];
  /** A worker uses it: only a test in a worker proves it. */
  proven: boolean;
}

export interface SettingFieldSpec {
  kind: "setting";
}

export type FieldSpec = SecretFieldSpec | SettingFieldSpec;

const control = (keys: readonly string[]): SecretFieldSpec => ({
  kind: "secret",
  home: "control",
  keys,
  required: SECRET_KEYS,
  proven: false,
});
const worker = (key: (typeof WORKER_KEYS)[number]): SecretFieldSpec => ({
  kind: "secret",
  home: "worker",
  keys: [key],
  required: WORKER_KEYS,
  proven: true,
});

export const FIELDS: Readonly<Record<ConnectorFieldKey, FieldSpec>> = {
  "linear-api-key": control(["LINEAR_API_KEY"]),
  "linear-webhook-secret": control(["LINEAR_WEBHOOK_SECRET"]),
  "linear-team": { kind: "setting" },
  "github-app": control(["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"]),
  "github-client-secret": control([WEB_SECRET_KEY]),
  "claude-token": worker("CLAUDE_CODE_OAUTH_TOKEN"),
  "codex-key": worker("CODEX_API_KEY"),
  "openai-admin-key": control([OPENAI_ADMIN_SECRET_KEY]),
};

export const isFieldKey = (value: string): value is ConnectorFieldKey => Object.hasOwn(FIELDS, value);

/** A value read from a save, trimmed and of the right shape: what goes where, and the facts kept about it. */
export interface ReadValue {
  /** By the secret's key. Empty for the team key. */
  values: Record<string, string>;
  /** The last four characters a person may see. Null for the team key. */
  last4: string | null;
  /** What may be shown as it is: the team key, the App's id. */
  shown: string | null;
  /** The webhook signing secret: stop taking the old one at once. */
  stopOld?: boolean;
}

/** One line of printable characters, no spaces: what every token here is. */
const ONE_TOKEN = (min: number, max: number) => new RegExp(`^[\\x21-\\x7e]{${min},${max}}$`);

/** A Linear team key, as a person sets it and as it is read back from the bucket. */
export const TEAM_SHAPE = /^[A-Z][A-Z0-9]{0,9}$/;

const SHAPES = {
  "linear-api-key": /^lin_(?:api|oauth)_[A-Za-z0-9]{20,200}$/,
  "linear-webhook-secret": ONE_TOKEN(16, 200),
  "linear-team": TEAM_SHAPE,
  "github-app-id": /^[1-9]\d{0,11}$/,
  "github-client-secret": /^[A-Za-z0-9_.-]{20,100}$/,
  "claude-token": /^sk-ant-[A-Za-z0-9_-]{20,400}$/,
  "codex-key": /^sk-[A-Za-z0-9_-]{20,400}$/,
  // OpenAI's reference: an admin key is `sk-admin-` and the rest ("sk-admin-1234abcd").
  "openai-admin-key": /^sk-admin-[A-Za-z0-9_-]{8,400}$/,
} as const;

/** The most a pasted private key may be. A 4096-bit RSA key in PEM is about 3,300 characters. */
export const MAX_PRIVATE_KEY = 8_000;
/** The most any other value may be. */
export const MAX_VALUE = 400;

const PEM = /^-----BEGIN (RSA )?PRIVATE KEY-----\n[A-Za-z0-9+/=\n]{100,7900}\n-----END \1PRIVATE KEY-----$/;

/** A private key as pasted or read from its file: one line ending each line, escaped line ends opened. */
function pemOf(raw: string): string | null {
  if (raw.length > MAX_PRIVATE_KEY) return null;
  const text = (raw.includes("\\n") ? raw.replace(/\\n/g, "\n") : raw).replace(/\r\n?/g, "\n").trim();
  if (!PEM.test(text)) return null;
  try {
    const key = createPrivateKey({ key: text, format: "pem" });
    return key.asymmetricKeyType === "rsa" ? text : null;
  } catch {
    return null;
  }
}

/** The last four characters of a value: of a private key, of its body, not its end line. */
export function last4Of(value: string): string {
  const body = value.includes("-----END") ? value.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "") : value;
  return body.slice(-4);
}

/** A single-line value of at most MAX_VALUE, trimmed. Null: not a string, too long, or more than one line. */
function line(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_VALUE * 2) return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > MAX_VALUE || /[\r\n]/.test(trimmed) ? null : trimmed;
}

/**
 * The value a save carries, read and checked for its shape before anything is asked of
 * anyone. Null: not the right shape. Nothing here ever says what the value was.
 */
export function readFieldValue(field: ConnectorFieldKey, body: unknown): ReadValue | null {
  if (!isRecord(body)) return null;
  const allowed = field === "github-app" ? ["appId", "privateKey"] : field === "linear-webhook-secret" ? ["value", "stopOld"] : ["value"];
  if (Object.keys(body).some((key) => !allowed.includes(key))) return null;
  if (body.stopOld !== undefined && typeof body.stopOld !== "boolean") return null;
  if (field === "github-app") {
    const appId = line(body.appId);
    const pem = typeof body.privateKey === "string" ? pemOf(body.privateKey) : null;
    if (appId === null || !SHAPES["github-app-id"].test(appId) || pem === null) return null;
    return { values: { GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: pem }, last4: last4Of(pem), shown: appId };
  }
  const value = line(body.value);
  if (value === null) return null;
  if (field === "linear-team") {
    const team = value.toUpperCase();
    return SHAPES["linear-team"].test(team) ? { values: {}, last4: null, shown: team } : null;
  }
  if (!SHAPES[field].test(value)) return null;
  const spec = FIELDS[field] as SecretFieldSpec;
  return { values: { [spec.keys[0]!]: value }, last4: last4Of(value), shown: null, ...(body.stopOld === true ? { stopOld: true } : {}) };
}
