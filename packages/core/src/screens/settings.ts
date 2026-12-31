/**
 * Settings: the connectors Autopilot runs on, the MCP servers Claude may use in a run, and how
 * many runs may go at once. Browser-safe: besides types it holds only the highest
 * limit a person may set, which the server and the web app must apply alike.
 */
import type { RepoTarget } from "../repos";
import type { RepoKey } from "../web";

export type ConnectorKey = "linear" | "github" | "aws" | "claude" | "codex";

/**
 * "connected": seen working. "attention": set up, and something is wrong with it. "missing":
 * not set up. "unknown": it could not be checked, or nothing has shown it working yet.
 */
export type ConnectorStatus = "connected" | "attention" | "missing" | "unknown";

export interface ConnectorState {
  key: ConnectorKey;
  /**
   * Its name when the install's differs from the usual one: the runner of an install without AWS
   * ("Docker", "Kubernetes") on the aws card. Left out: the web app's own name for it.
   */
  name?: string;
  state: ConnectorStatus;
  /** How it stands, in a few words: "Team ENG · webhook on". */
  detail: string;
  /** When a run last showed it working. ISO 8601. */
  seenAt?: string | null;
  /**
   * Claude and Codex: when the worker's secret, which holds the token and the key, last
   * changed. ISO 8601. Null when it could not be read. Secrets Manager says nothing of an expiry.
   */
  secretChangedAt?: string | null;
}

/** GET /api/settings/connectors */
export interface ConnectorsData {
  connectors: ConnectorState[];
  /** ISO 8601 */
  generatedAt: string;
}

/** What a test in a worker found. */
export interface McpTest {
  /**
   * "running": a worker is trying the server now. "passed" and "failed": what it found.
   * "lost": the worker did not report within 12 minutes; it counts as failed, and a late report is refused.
   */
  state: "running" | "passed" | "failed" | "lost";
  /** The task's id. */
  runId: string;
  /** ISO 8601: when it started (running, lost), or when the worker reported (passed, failed). */
  at: string;
  /** What happened, in a sentence. Empty while it runs. */
  detail: string;
  /** Set when it passed: how many tools the server offers, and the ones Claude may use. */
  tools?: { total: number; allowed: string[] };
}

export interface McpServer {
  id: string;
  name: string;
  /** The server's https address. Commands are not offered. */
  url: string;
  /** Empty: every repository. */
  repos: RepoKey[];
  access: "read" | "write";
  /**
   * Whether a token is kept for its address, as Secrets Manager says. Null when Secrets
   * Manager could not be read. The token itself is never shown again.
   */
  hasToken: boolean | null;
  /** The last test of the server as it is set up now. Null: not tested since it changed. */
  test: McpTest | null;
  /** Whether runs are given the server: its last test passed and left Claude a tool to use. */
  inRuns: boolean;
  /** How many runs were given it. Null when that could not be read. */
  runs: number | null;
  /** Who changed it last, by login, and when (ISO 8601). */
  changedBy: string;
  changedAt: string;
}

/** A server Autopilot suggests that is not set up yet: Figma, for designs. */
export interface SuggestedServer {
  key: "figma";
  name: string;
  url: string;
  /** "designs for UI tickets" */
  purpose: string;
  repos: RepoKey[];
  /** Open tickets that link a design there. Null when they could not be read. */
  waiting: number | null;
}

/** GET /api/settings/tools */
export interface ToolsData {
  servers: McpServer[];
  suggested: SuggestedServer[];
  /** The repositories a server may be limited to. */
  repos: { key: RepoKey; name: string }[];
  /** False: Autopilot has no bucket to keep servers in yet. */
  canSave: boolean;
  /** False: Autopilot has no secret to keep tokens in yet. */
  canKeepTokens: boolean;
  /** The most servers there can be. */
  max: number;
  /** ISO 8601 */
  generatedAt: string;
}

/** POST /api/settings/tools: adds a server (no id) or changes one. */
export interface SaveToolRequest {
  id?: string;
  name: string;
  url: string;
  repos: RepoKey[];
  access: "read" | "write";
  /** A new token, kept in Secrets Manager. Left out: the kept one stays, unless the host changes. */
  token?: string;
  /** True: forget the kept token. */
  dropToken?: boolean;
}

/** What saving answers: the server as it is kept now. */
export interface ToolSaved {
  server: McpServer;
}

/** POST /api/settings/tools/:id/test: starts a worker task. */
export interface ToolTestStarted {
  runId: string;
}

/** POST /api/settings/tools/:id/remove */
export interface ToolRemoved {
  removed: string;
}

/** The most runs a person may let go at once. Past this, no limit is the honest setting. */
export const RUNS_AT_ONCE_MAX = 100;

/**
 * GET /api/settings/runs-at-once, and what saving answers: how many worker tasks may go at once.
 * A ticket's run counts, and so does a task that belongs to no ticket: a draft, a Codex review, an
 * explanation of a fix, a tool test.
 */
export interface RunsAtOnceData {
  /** A whole number from 1 to RUNS_AT_ONCE_MAX. Null: no limit, which is the default. */
  limit: number | null;
  /** Who set it last, by login, and when (ISO 8601). Null while nobody has. */
  changedBy: string | null;
  changedAt: string | null;
  /** False: Autopilot has no bucket to keep the setting in yet, and nothing limits the runs. */
  canSave: boolean;
  /** ISO 8601 */
  generatedAt: string;
}

/**
 * GET /api/settings/repositories: the repositories Autopilot works on (Settings, Repositories).
 * PUT the same path with SaveRepositoriesRequest saves the list whole, and answers this.
 */
export interface RepositoriesData {
  repositories: RepoTarget[];
  /** Who changed the list last, by login, and when (ISO 8601). Null while nobody has. */
  changedBy: string | null;
  changedAt: string | null;
  /** The list was written once from what the install had before it was a setting, and nobody has changed it since. */
  seeded: boolean;
  /** What a save sends back: a save over a list changed since the page read it is refused. */
  revision: string | null;
  /** False: Autopilot has no bucket to keep the setting in yet. */
  canSave: boolean;
  /** ISO 8601 */
  generatedAt: string;
}

export interface SaveRepositoriesRequest {
  repositories: RepoTarget[];
  revision: string | null;
}

/** POST /api/settings/runs-at-once. Null lifts the limit. */
export interface SaveRunsAtOnceRequest {
  limit: number | null;
}

/** One of Settings, Runs' switches that let Autopilot act by itself, as kept. */
export interface RunAutoSwitch {
  /** Off unless an admin turned it on: the default. */
  on: boolean;
  /** Who changed it last, by login, and when (ISO 8601). Null while nobody has. */
  changedBy: string | null;
  changedAt: string | null;
}

/**
 * GET /api/settings/run-auto, and what a save answers: the three switches of Settings, Runs, each
 * with who changed it last. All off by default.
 */
export interface RunAutoData {
  /** "Approve plans automatically": a plan is approved once Codex has reviewed it. */
  approvePlans: RunAutoSwitch;
  /** "Take Claude's recommended answers": a question Claude recommended an answer to is answered with it. */
  takeRecommended: RunAutoSwitch;
  /**
   * "Merge automatically": a ticket's pull requests are merged, in the name of the person the run
   * is for, once Codex approved the commit, every check passed and GitHub's merge rules are met
   * (docs/how-it-works.md, "Merging by itself"). Left out by an older API: off.
   */
  autoMerge?: RunAutoSwitch;
  /** False: Autopilot has no bucket to keep the switches in yet, and both are off. */
  canSave: boolean;
  /** ISO 8601 */
  generatedAt: string;
}

/** POST /api/settings/run-auto: the switches to change; one left out stays as it is. */
export interface SaveRunAutoRequest {
  approvePlans?: boolean;
  takeRecommended?: boolean;
  autoMerge?: boolean;
}

/**
 * What a person can set on Settings, Connectors. Each secret is kept in Secrets Manager under
 * the key it has always had; the team key is a setting in the bucket. See
 * apps/api/src/web/settings/connector-fields.ts.
 */
export type ConnectorFieldKey =
  | "linear-api-key"
  | "linear-webhook-secret"
  | "linear-team"
  | "github-app"
  | "github-client-secret"
  | "claude-token"
  | "codex-key"
  | "openai-admin-key";

export const CONNECTOR_FIELD_KEYS: readonly ConnectorFieldKey[] = [
  "linear-api-key",
  "linear-webhook-secret",
  "linear-team",
  "github-app",
  "github-client-secret",
  "claude-token",
  "codex-key",
  "openai-admin-key",
];

/** Which card each field is on. */
export const CONNECTOR_OF_FIELD: Readonly<Record<ConnectorFieldKey, ConnectorKey>> = {
  "linear-api-key": "linear",
  "linear-webhook-secret": "linear",
  "linear-team": "linear",
  "github-app": "github",
  "github-client-secret": "github",
  "claude-token": "claude",
  "codex-key": "codex",
  "openai-admin-key": "codex",
};

/** Whether a credential worked in a worker since it was saved. Null: no test is called for, or none since it changed. */
export type CredentialProof = "unproven" | "proven" | "failed";

/** One field as the page may see it: never a value but the team key, which is no secret. */
export interface ConnectorField {
  key: ConnectorFieldKey;
  /** "unknown": kept before Autopilot recorded changes, and not known from here. */
  state: "set" | "not-set" | "unknown";
  /** The team key itself. Null for every secret. */
  value: string | null;
  /** A secret's last four characters, as recorded when it was saved here. */
  last4: string | null;
  /** Who changed it last here, by login, and when (ISO 8601). Null: not changed here yet. */
  changedBy: string | null;
  changedAt: string | null;
  /** Whether its provider accepted it before it was saved. Null: not saved here yet. */
  checked: boolean | null;
  /** Claude's token and Codex's key: whether a worker has used it since. */
  proof: CredentialProof | null;
  /**
   * When the secret no longer holds what was recorded here (changed outside Autopilot, or a
   * record lost): AWS's date of its current version. Then no last four and no put-back are
   * offered from a record that no longer matches. Null: it matches, or it was not recorded.
   */
  outsideAt: string | null;
  /** True: the value it replaced can be put back. */
  canPutBack: boolean;
  /** False: Autopilot may not save it from here (no secret or bucket to keep it in). */
  canSave: boolean;
}

/** One change, as recorded: never a value. */
export interface ConnectorChange {
  at: string;
  by: string;
  field: ConnectorFieldKey;
  action: "saved" | "put back" | "tested";
  /** Its provider accepted it before it was saved. */
  checked: boolean;
  /** A worker used it (true), failed with it (false), or it was not tried (null). */
  proven: boolean | null;
}

/** What one provider said in a worker's test. */
export interface CredentialTry {
  ok: boolean;
  /** In a sentence: the provider's own reason when it failed; what it answered with when it worked. */
  detail: string;
}

/**
 * What the worker's test says of Claude when it answered: the kind of credential the worker found,
 * by its shape as Settings and Usage read it (claudeTokenKind), a Claude plan's token or an API key.
 * A run signs in the same way, through the same relay, so this is the kind a run uses.
 */
export const CLAUDE_ANSWERED = {
  subscription: "Claude answered with the Claude plan token this worker was given.",
  api_key: "Claude answered with the API key this worker was given.",
  unknown: "Claude answered with the token this worker was given.",
} as const;

/** The worker's test of Claude's token and Codex's key. */
export interface CredentialTest {
  state: "running" | "passed" | "failed" | "lost";
  /** ISO 8601: when it started (running, lost), or when the worker reported. */
  at: string;
  by: string;
  claude: CredentialTry | null;
  codex: CredentialTry | null;
}

/** GET /api/settings/connectors/config */
export interface ConnectorsConfigData {
  fields: ConnectorField[];
  /**
   * The webhook signing secret's day after a change, shown for that day. `oldTaken`: whether a
   * webhook signed with the one before is still taken, until `until`. It stops when a webhook
   * signed with the new one first came (`proven`), or at once when the save said the old one
   * may have leaked (`oldStopped`).
   */
  webhook: { since: string; until: string; proven: string | null; oldTaken: boolean; oldStopped: boolean } | null;
  test: CredentialTest | null;
  /** The newest changes first, a few of them. */
  history: ConnectorChange[];
  /** What Autopilot runs on in AWS, set by the infrastructure code. Null: not known here. */
  aws: {
    region: string | null;
    cluster: string | null;
    taskDefinition: string | null;
    readonlyRole: string | null;
    bucket: string | null;
  };
  /** What the OpenAI admin key found: Autopilot's key, or the keys to choose from. Null: no admin key. */
  openai?: OpenAIKeyView | null;
  /** ISO 8601 */
  generatedAt: string;
}

/**
 * The OpenAI admin key's part of the Codex card: which of the account's keys is the one Codex runs
 * with, found by its redacted value or chosen here, and how the reads of OpenAI's billing go.
 * Names only: never a key's value, whole or redacted.
 */
export interface OpenAIKeyView {
  /** Autopilot's key, by name. Null: not known. */
  key: { id: string; name: string; how: "matched" | "chosen" } | null;
  /** When none or several of the account's keys matched: each by name and project, to choose from. */
  choices: { id: string; name: string; project: string | null }[];
  /** One plain line when the account's keys could not be listed. */
  failed: string | null;
  /** When OpenAI's billing was last read (ISO 8601), and one plain line when the last read failed. */
  readAt: string | null;
  readFailed: string | null;
}

/** POST /api/settings/connectors/openai-admin-key/key: which of the account's keys is Autopilot's. */
export interface ChooseOpenAIKeyRequest {
  id: string;
}

/** POST /api/settings/connectors/openai-admin-key/test: one small read of OpenAI's costs, with the saved admin key. */
export interface AdminKeyTested {
  ok: boolean;
  /** In a sentence, for the page. */
  said: string;
}

/** POST /api/settings/connectors/:field/save. The App's id and key go together. */
export interface SaveConnectorFieldRequest {
  value?: string;
  /**
   * The webhook signing secret only: the old one may have leaked, so it stops being taken at
   * once, with no day of two; if the new one is wrong, no ticket reaches Autopilot until it is fixed.
   * The old one is then never offered to put back.
   */
  stopOld?: boolean;
  appId?: string;
  privateKey?: string;
}

/** What a save, or a put-back, answers. */
export interface ConnectorFieldSaved {
  field: ConnectorFieldKey;
  /** In a sentence, for the page: "Saved." */
  said: string;
}

/** POST /api/settings/connectors/test */
export interface CredentialTestStarted {
  runId: string;
}

/**
 * Each refusal of a save, a put-back or a test, by the error the server answers with, in the
 * words the page shows. None carries a value, or a provider's words.
 */
export const CONNECTOR_REFUSALS: Readonly<Record<string, string>> = {
  "not allowed yet":
    "Autopilot is not yet allowed to save this: the infrastructure change that lets it is still pending. Nothing was changed.",
  "not the right shape": "That is not the right shape for this field. Nothing was changed.",
  "linear refused the key": "Linear refused this key: nothing was changed.",
  "linear could not be reached": "Linear could not be reached, so the key was not checked: nothing was changed. Try again in a moment.",
  "linear has no such team": "Linear has no team with that key in this workspace: nothing was changed.",
  "github refused the key": "GitHub refused this App id and key: nothing was changed.",
  "github could not be reached": "GitHub could not be reached, so nothing was checked: nothing was changed. Try again in a moment.",
  "the app is not installed everywhere":
    "This App is not installed on every repository Autopilot works on: nothing was changed.",
  "github refused the client secret": "GitHub refused this client secret: nothing was changed.",
  "github did not confirm the client secret":
    "GitHub did not confirm this client secret, so it was not saved: a wrong one would stop everyone signing in.",
  "openai refused the key": "OpenAI refused this key: nothing was changed.",
  "openai refused the admin key":
    "OpenAI did not let this key read the organization's costs: it must be an admin key. Nothing was changed.",
  "no admin key": "Save an OpenAI admin key first.",
  "no such key": "That key is not one of this OpenAI account's keys. Nothing was changed.",
  "openai could not be reached": "OpenAI could not be reached, so the key was not checked: nothing was changed. Try again in a moment.",
  "another change is being saved": "Another change is being saved. Try again in a moment.",
  "the last change cannot be read yet": "AWS has not caught up with the last change yet. Try again in a moment.",
  "the secret cannot be read":
    "The secret in AWS is not one Autopilot can read, so it was not written over. Nothing was changed.",
  "the secret would be incomplete":
    "The secret in AWS lacks other values it needs, so it was not written. Nothing was changed.",
  "nothing to put back": "There is no previous value to put back.",
  "the previous one is incomplete":
    "The previous value lacks part of this setting, so putting it back would break it. Nothing was changed.",
  "the previous one is no longer kept":
    "AWS no longer keeps the previous value, so it cannot be put back. Nothing was changed.",
  "no secret to keep it in": "Autopilot has no secret to keep this in yet.",
  "Autopilot has no bucket to keep the setting in yet": "This cannot be saved yet: Autopilot has no bucket to keep its record in.",
  "a test is running already": "A test is running already.",
  "every agent slot is in use": "Every agent slot is in use. Test again when a run ends.",
  "the control function does not know its own address": "The test could not start: the control function does not know its own address.",
};
