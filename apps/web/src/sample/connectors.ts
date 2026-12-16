/**
 * Made-up answers for Settings, Connectors: what can be set on each card, and saving it. Every
 * person and value here is invented, and no value is ever sent back: only its last four.
 *
 * What the sample shows, before anything is pressed: Linear's API key set and checked a week ago,
 * its webhook secret kept from before, the sign-in client secret not set, Claude's token failed in a
 * worker with the previous one offered back, Codex's key saved and not yet proven.
 *
 * A save takes a moment ("Checking with Linear…"). A value with "refuse" in it is refused by its
 * provider; one with "deny" is refused by AWS ("not yet allowed"); `?sample=not-allowed` refuses
 * every save so. A test runs for a few seconds, then passes, unless Claude's last value had "fail";
 * passed, it names the kind of Claude's last value as the worker does (an API key when it starts
 * `sk-ant-api`). `?sample=empty` starts with nothing changed here. `?sample=apikey`: Claude's
 * credential is an API key, proven by the last test, which passed.
 *
 * The OpenAI admin key (on Codex's card): set a day ago, Autopilot's key found by its value and
 * OpenAI's billing read 12 minutes ago. `?sample=choose`: none of the account's keys matched, so
 * they are listed to choose from. Its Test reads one day's costs, refused when the key's last
 * value had "refuse" in it. `?sample=empty`: not set.
 */
import type {
  AdminKeyTested,
  ConnectorChange,
  ConnectorField,
  ConnectorFieldKey,
  ConnectorsConfigData,
  CredentialTest,
  OpenAIKeyView,
} from "../api/types";
import { CLAUDE_ANSWERED } from "@autopilot/core/screens";
import type { SampleRoute } from "./registry";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SAVE_MS = 1500;
const TEST_MS = 6000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

const KEYS: ConnectorFieldKey[] = [
  "linear-api-key",
  "linear-webhook-secret",
  "linear-team",
  "github-app",
  "github-client-secret",
  "claude-token",
  "codex-key",
  "openai-admin-key",
];

const base = (key: ConnectorFieldKey): ConnectorField => ({
  key,
  state: "unknown",
  value: null,
  last4: null,
  changedBy: null,
  changedAt: null,
  checked: null,
  proof: null,
  outsideAt: null,
  canPutBack: false,
  canSave: true,
});

interface Kept {
  fields: Record<ConnectorFieldKey, ConnectorField>;
  history: ConnectorChange[];
  test: (CredentialTest & { endsAt?: number; claudeFails?: boolean }) | null;
  webhook: ConnectorsConfigData["webhook"];
  openai: OpenAIKeyView | null;
}

const CHOICES: OpenAIKeyView["choices"] = [
  { id: "key_laptop", name: "laptop", project: "Default project" },
  { id: "key_reviews", name: "codex-reviews", project: "Reviews" },
  { id: "key_evals", name: "evals", project: "Reviews" },
];

function starting(scenario: string | null): Kept {
  const fields = Object.fromEntries(KEYS.map((key) => [key, base(key)])) as Record<ConnectorFieldKey, ConnectorField>;
  fields["linear-api-key"] = { ...fields["linear-api-key"], state: "set" };
  fields["linear-webhook-secret"] = { ...fields["linear-webhook-secret"], state: "set" };
  fields["linear-team"] = { ...fields["linear-team"], state: "set", value: "ENG" };
  fields["github-app"] = { ...fields["github-app"], state: "set" };
  fields["github-client-secret"] = { ...fields["github-client-secret"], state: "not-set" };
  fields["openai-admin-key"] = { ...fields["openai-admin-key"], state: "not-set" };
  if (scenario === "empty") return { fields, history: [], test: null, webhook: null, openai: null };
  // First-run setup (sample/setup.ts): the App setup made, and nothing else yet. `setup-done`: all of it.
  if (scenario?.startsWith("setup")) {
    const made = { state: "set", changedBy: "setup", changedAt: ago(20 * MINUTE), checked: true } as const;
    for (const key of KEYS) fields[key] = { ...base(key), state: "not-set" };
    fields["github-app"] = { ...fields["github-app"], ...made, value: "98765", last4: "k3Qz" };
    fields["github-client-secret"] = { ...fields["github-client-secret"], ...made, last4: "x7Pa" };
    if (scenario === "setup-done") {
      const mine = { state: "set", changedBy: "sample-approver", changedAt: ago(5 * MINUTE), checked: true } as const;
      fields["linear-api-key"] = { ...fields["linear-api-key"], ...mine, last4: "q7Xa" };
      fields["linear-team"] = { ...fields["linear-team"], ...mine, value: "ENG" };
      fields["claude-token"] = { ...fields["claude-token"], ...mine, last4: "3fPz", checked: false, proof: "unproven" };
    }
    return { fields, history: [], test: null, webhook: null, openai: null };
  }
  fields["openai-admin-key"] = {
    ...fields["openai-admin-key"],
    state: "set",
    last4: "Q8wN",
    changedBy: "sample-admin",
    changedAt: ago(DAY),
    checked: true,
  };
  fields["linear-api-key"] = {
    ...fields["linear-api-key"],
    last4: "q7Xa",
    changedBy: "sample-admin",
    changedAt: ago(7 * DAY),
    checked: true,
    canPutBack: true,
  };
  // Someone changed the webhook secret with the AWS console: the record no longer matches.
  fields["linear-webhook-secret"] = {
    ...fields["linear-webhook-secret"],
    changedBy: "sample-admin",
    changedAt: ago(20 * DAY),
    outsideAt: ago(3 * DAY),
  };
  fields["claude-token"] = {
    ...fields["claude-token"],
    state: "set",
    last4: "3fPz",
    changedBy: "sample-approver",
    changedAt: ago(2 * HOUR),
    checked: false,
    proof: "failed",
    canPutBack: true,
  };
  fields["codex-key"] = {
    ...fields["codex-key"],
    state: "set",
    last4: "Lm2c",
    changedBy: "sample-approver",
    changedAt: ago(40 * MINUTE),
    checked: true,
    proof: "unproven",
    canPutBack: true,
  };
  if (scenario === "apikey") {
    // An API key in place of the plan's token, proven by the last test, as Codex's key.
    fields["claude-token"] = { ...fields["claude-token"], last4: "w8Rk", proof: "proven" };
    fields["codex-key"] = { ...fields["codex-key"], proof: "proven" };
    return {
      fields,
      history: [
        { at: ago(30 * MINUTE), by: "sample-approver", field: "claude-token", action: "tested", checked: false, proven: true },
        { at: ago(30 * MINUTE), by: "sample-approver", field: "codex-key", action: "tested", checked: false, proven: true },
        { at: ago(40 * MINUTE), by: "sample-approver", field: "codex-key", action: "saved", checked: true, proven: null },
        { at: ago(2 * HOUR), by: "sample-approver", field: "claude-token", action: "saved", checked: false, proven: null },
      ],
      test: {
        state: "passed",
        at: ago(30 * MINUTE),
        by: "sample-approver",
        claude: { ok: true, detail: CLAUDE_ANSWERED.api_key },
        codex: { ok: true, detail: "Codex answered with the key this worker was given." },
      },
      webhook: null,
      openai: { key: { id: "key_reviews", name: "codex-reviews", how: "matched" }, choices: [], failed: null, readAt: ago(12 * MINUTE), readFailed: null },
    };
  }
  return {
    fields,
    history: [
      { at: ago(40 * MINUTE), by: "sample-approver", field: "codex-key", action: "saved", checked: true, proven: null },
      { at: ago(100 * MINUTE), by: "sample-approver", field: "claude-token", action: "tested", checked: false, proven: false },
      { at: ago(2 * HOUR), by: "sample-approver", field: "claude-token", action: "saved", checked: false, proven: null },
      { at: ago(7 * DAY), by: "sample-admin", field: "linear-api-key", action: "saved", checked: true, proven: null },
    ],
    test: {
      state: "failed",
      at: ago(100 * MINUTE),
      by: "sample-approver",
      claude: { ok: false, detail: "Claude Code exited with 1. Invalid bearer token: the token was refused (401)." },
      codex: { ok: true, detail: "Codex answered with the key this worker was given." },
    },
    webhook: null,
    openai:
      scenario === "choose"
        ? { key: null, choices: CHOICES, failed: null, readAt: null, readFailed: null }
        : { key: { id: "key_reviews", name: "codex-reviews", how: "matched" }, choices: [], failed: null, readAt: ago(12 * MINUTE), readFailed: null },
  };
}

let kept: { scenario: string | null; value: Kept } | null = null;
const state = (scenario: string | null): Kept => {
  if (!kept || kept.scenario !== scenario) kept = { scenario, value: starting(scenario) };
  return kept.value;
};

/** Whether a field is set in the case's connectors, as setup's progress reads it (sample/setup.ts). */
export const sampleFieldSet = (scenario: string | null, key: ConnectorFieldKey): boolean => state(scenario).fields[key].state === "set";

const WORKER: ConnectorFieldKey[] = ["claude-token", "codex-key"];
let lastAdmin = "";
const PROVIDER_REFUSAL: Partial<Record<ConnectorFieldKey, string>> = {
  "linear-api-key": "linear refused the key",
  "linear-team": "linear has no such team",
  "github-app": "github refused the key",
  "github-client-secret": "github refused the client secret",
  "codex-key": "openai refused the key",
  "openai-admin-key": "openai refused the admin key",
};

function view(kept: Kept): ConnectorsConfigData {
  const test = kept.test;
  if (test?.state === "running" && test.endsAt !== undefined && Date.now() >= test.endsAt) {
    const claude = test.claudeFails
      ? { ok: false, detail: "Claude Code exited with 1. Invalid bearer token: the token was refused (401)." }
      : { ok: true, detail: /^sk-ant-api/.test(lastClaude.trim()) ? CLAUDE_ANSWERED.api_key : CLAUDE_ANSWERED.subscription };
    const codex = { ok: true, detail: "Codex answered with the key this worker was given." };
    kept.test = { state: claude.ok ? "passed" : "failed", at: new Date().toISOString(), by: test.by, claude, codex };
    for (const [key, tried] of [["claude-token", claude], ["codex-key", codex]] as const) {
      const field = kept.fields[key];
      if (field.changedAt !== null && Date.parse(field.changedAt) <= Date.parse(test.at)) {
        kept.fields[key] = { ...field, proof: tried.ok ? "proven" : "failed" };
      }
      kept.history.unshift({ at: kept.test.at, by: test.by, field: key, action: "tested", checked: false, proven: tried.ok });
    }
  }
  const { endsAt: _ends, claudeFails: _fails, ...shown } = kept.test ?? ({} as NonNullable<Kept["test"]>);
  return {
    fields: KEYS.map((key) => kept.fields[key]),
    webhook: kept.webhook,
    test: kept.test ? shown : null,
    history: kept.history.slice(0, 20),
    openai: kept.fields["openai-admin-key"].state === "set" ? kept.openai : null,
    aws: {
      region: "us-east-1",
      cluster: "sample-cluster",
      taskDefinition: "sample-autopilot-worker",
      readonlyRole: "sample-autopilot-readonly",
      bucket: "sample-autopilot-bucket",
    },
    generatedAt: new Date().toISOString(),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

let lastClaude = "";

export const CONNECTOR_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/settings/connectors/config",
    answer({ scenario }) {
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return { status: 200, body: view(state(scenario)) };
    },
  },
  {
    method: "POST",
    path: "/api/settings/connectors/:field/save",
    async answer({ params, body, scenario }) {
      const key = params.field as ConnectorFieldKey;
      const kept = state(scenario);
      const field = kept.fields[key];
      if (!field) return { status: 404, body: { error: "no such field" } };
      const value = isRecord(body) ? String(body.value ?? body.privateKey ?? "") : "";
      const appId = isRecord(body) && typeof body.appId === "string" ? body.appId : null;
      if (value.trim() === "") return { status: 400, body: { error: "not the right shape" } };
      await wait(SAVE_MS);
      if (scenario === "not-allowed" || /deny/i.test(value)) return { status: 409, body: { error: "not allowed yet" } };
      if (/refuse/i.test(value) && PROVIDER_REFUSAL[key]) return { status: 409, body: { error: PROVIDER_REFUSAL[key] } };
      const at = new Date().toISOString();
      const worker = WORKER.includes(key);
      const checked = !["linear-webhook-secret", "claude-token"].includes(key);
      if (key === "claude-token") lastClaude = value;
      if (key === "openai-admin-key") {
        lastAdmin = value;
        kept.openai = { key: { id: "key_reviews", name: "codex-reviews", how: "matched" }, choices: [], failed: null, readAt: null, readFailed: null };
      }
      const body4 = value.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
      kept.fields[key] = {
        ...field,
        state: "set",
        value: key === "linear-team" ? value.trim().toUpperCase() : key === "github-app" ? appId : null,
        last4: key === "linear-team" ? null : body4.slice(-4),
        changedBy: "sample-approver",
        changedAt: at,
        checked,
        proof: worker ? "unproven" : null,
        outsideAt: null,
        canPutBack: key !== "linear-team" && !(isRecord(body) && body.stopOld === true),
      };
      const stopOld = isRecord(body) && body.stopOld === true;
      if (key === "linear-webhook-secret") {
        kept.webhook = { since: at, until: new Date(Date.now() + DAY).toISOString(), proven: null, oldTaken: !stopOld, oldStopped: stopOld };
      }
      kept.history.unshift({ at, by: "sample-approver", field: key, action: "saved", checked, proven: null });
      const said =
        key === "linear-team"
          ? `Saved. Autopilot works on team ${value.trim().toUpperCase()} from now on.`
          : worker
            ? "Saved. Used by runs that start from now on; runs already going keep the one they started with. Test it to prove it."
            : key === "openai-admin-key"
              ? 'Saved. Autopilot uses it from now on. Autopilot\'s key on the OpenAI account is "codex-reviews": what OpenAI charged it shows on Usage within a few minutes.'
              : "Saved. Autopilot uses it from now on.";
      return { status: 200, body: { field: key, said } };
    },
  },
  {
    method: "POST",
    path: "/api/settings/connectors/:field/put-back",
    async answer({ params, scenario }) {
      const key = params.field as ConnectorFieldKey;
      const kept = state(scenario);
      const field = kept.fields[key];
      if (!field?.canPutBack) return { status: 409, body: { error: "nothing to put back" } };
      await wait(SAVE_MS / 2);
      if (scenario === "not-allowed") return { status: 409, body: { error: "not allowed yet" } };
      const at = new Date().toISOString();
      kept.fields[key] = {
        ...field,
        last4: "Pr3v",
        changedBy: "sample-approver",
        changedAt: at,
        checked: false,
        proof: WORKER.includes(key) ? "unproven" : null,
      };
      if (key === "claude-token") lastClaude = "";
      kept.history.unshift({ at, by: "sample-approver", field: key, action: "put back", checked: false, proven: null });
      const said = WORKER.includes(key)
        ? "The previous one is back. Used by runs that start from now on; runs already going keep the one they started with. Test it to prove it."
        : "The previous one is back. Autopilot uses it from now on.";
      return { status: 200, body: { field: key, said } };
    },
  },
  {
    method: "POST",
    path: "/api/settings/connectors/:field/test",
    async answer({ params, scenario }) {
      const kept = state(scenario);
      if (params.field !== "openai-admin-key") return { status: 404, body: { error: "no such field" } };
      if (kept.fields["openai-admin-key"].state !== "set") return { status: 409, body: { error: "no admin key" } };
      await wait(SAVE_MS / 2);
      const ok = !/refuse/i.test(lastAdmin);
      kept.history.unshift({ at: new Date().toISOString(), by: "sample-approver", field: "openai-admin-key", action: "tested", checked: ok, proven: null });
      const said = ok
        ? "OpenAI's costs for the last day were read with this key."
        : "OpenAI did not let this key read the organization's costs: it must be an admin key of this organization.";
      return { status: 200, body: { ok, said } satisfies AdminKeyTested };
    },
  },
  {
    method: "POST",
    path: "/api/settings/connectors/:field/key",
    async answer({ params, body, scenario }) {
      const kept = state(scenario);
      const id = isRecord(body) && typeof body.id === "string" ? body.id : "";
      const one = kept.openai?.choices.find((choice) => choice.id === id);
      if (params.field !== "openai-admin-key" || !kept.openai || !one) return { status: 409, body: { error: "no such key" } };
      await wait(SAVE_MS / 3);
      kept.openai = { ...kept.openai, key: { id: one.id, name: one.name, how: "chosen" } };
      return { status: 200, body: { field: "openai-admin-key", said: "Saved. What OpenAI charged this key shows on Usage within a few minutes." } };
    },
  },
  {
    method: "POST",
    path: "/api/settings/connectors/test",
    answer({ scenario }) {
      const kept = state(scenario);
      view(kept);
      if (kept.test?.state === "running") return { status: 409, body: { error: "a test is running already" } };
      const at = new Date().toISOString();
      kept.test = {
        state: "running",
        at,
        by: "sample-approver",
        claude: null,
        codex: null,
        endsAt: Date.now() + TEST_MS,
        claudeFails: /fail/i.test(lastClaude),
      };
      return { status: 200, body: { runId: "sample-test" } };
    },
  },
];
