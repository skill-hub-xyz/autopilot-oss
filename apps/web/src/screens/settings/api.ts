import { CONNECTOR_REFUSALS, RUNS_AT_ONCE_MAX } from "@autopilot/core/screens";
import { ApiError, apiGet, apiPost, apiPut } from "../../api/client";
import type {
  AdminKeyTested,
  ChooseOpenAIKeyRequest,
  ConnectorFieldKey,
  ConnectorFieldSaved,
  ConnectorsConfigData,
  ConnectorsData,
  CredentialTestStarted,
  SaveConnectorFieldRequest,
  McpServer,
  RepositoriesData,
  RepoTarget,
  RunAutoData,
  RunAutoSwitch,
  RunsAtOnceData,
  SaveRepositoriesRequest,
  SaveRunAutoRequest,
  SaveRunsAtOnceRequest,
  SaveToolRequest,
  ToolRemoved,
  ToolSaved,
  ToolsData,
  ToolTestStarted,
} from "../../api/types";

/** Settings' calls to the server, and the outline each answer must have. */

export const CONNECTORS_KEY = "/api/settings/connectors";
export const CONNECTORS_CONFIG_KEY = "/api/settings/connectors/config";
export const TOOLS_KEY = "/api/settings/tools";
export const RUNS_AT_ONCE_KEY = "/api/settings/runs-at-once";
export const RUN_AUTO_KEY = "/api/settings/run-auto";
export const REPOSITORIES_KEY = "/api/settings/repositories";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isConnectors = (body: unknown): body is ConnectorsData =>
  isRecord(body) &&
  typeof body.generatedAt === "string" &&
  Array.isArray(body.connectors) &&
  body.connectors.every(
    (one) => isRecord(one) && typeof one.key === "string" && typeof one.state === "string" && typeof one.detail === "string",
  );

function isServer(value: unknown): value is McpServer {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.url === "string" &&
    Array.isArray(value.repos) &&
    (value.access === "read" || value.access === "write") &&
    (typeof value.hasToken === "boolean" || value.hasToken === null) &&
    (value.test === null || (isRecord(value.test) && typeof value.test.state === "string")) &&
    typeof value.inRuns === "boolean"
  );
}

const isTools = (body: unknown): body is ToolsData =>
  isRecord(body) &&
  typeof body.generatedAt === "string" &&
  Array.isArray(body.servers) &&
  body.servers.every(isServer) &&
  Array.isArray(body.suggested) &&
  Array.isArray(body.repos) &&
  typeof body.canSave === "boolean" &&
  typeof body.canKeepTokens === "boolean" &&
  typeof body.max === "number";

const isRunsAtOnce = (body: unknown): body is RunsAtOnceData =>
  isRecord(body) &&
  (body.limit === null || (typeof body.limit === "number" && Number.isInteger(body.limit) && body.limit >= 1)) &&
  (typeof body.changedBy === "string" || body.changedBy === null) &&
  (typeof body.changedAt === "string" || body.changedAt === null) &&
  typeof body.canSave === "boolean" &&
  typeof body.generatedAt === "string";

export const getConnectors = (signal?: AbortSignal) => apiGet(CONNECTORS_KEY, isConnectors, signal);
export const getTools = (signal?: AbortSignal) => apiGet(TOOLS_KEY, isTools, signal);
export const getRunsAtOnce = (signal?: AbortSignal) => apiGet(RUNS_AT_ONCE_KEY, isRunsAtOnce, signal);

const isRunAutoSwitch = (value: unknown): value is RunAutoSwitch =>
  isRecord(value) &&
  typeof value.on === "boolean" &&
  (typeof value.changedBy === "string" || value.changedBy === null) &&
  (typeof value.changedAt === "string" || value.changedAt === null);

const isRunAuto = (body: unknown): body is RunAutoData =>
  isRecord(body) &&
  isRunAutoSwitch(body.approvePlans) &&
  isRunAutoSwitch(body.takeRecommended) &&
  typeof body.canSave === "boolean" &&
  typeof body.generatedAt === "string";

export const getRunAuto = (signal?: AbortSignal) => apiGet(RUN_AUTO_KEY, isRunAuto, signal);

const NO_BUCKET = {
  "Autopilot has no bucket to keep the setting in yet":
    "MCP servers cannot be saved yet: Autopilot has no bucket to keep them in.",
};
const GONE = { "no such server": "That server was removed in the meantime." };
const BUSY = {
  "another change to the MCP servers is being saved: try again":
    "Another change to the MCP servers is being saved. Try again in a moment.",
  "the last change to the tokens cannot be read yet: try again in a moment":
    "AWS has not caught up with the last change to the tokens yet. Try again in a moment.",
};

const SAVE_REFUSED: Readonly<Record<string, string>> = {
  ...NO_BUCKET,
  ...GONE,
  ...BUSY,
  "Autopilot has no secret to keep tokens in yet":
    "Tokens cannot be kept yet: Autopilot has no secret for them. Save the server without one.",
  "there are as many servers as there can be": "There are as many servers as there can be. Remove one first.",
  "the token does not fit": "The token does not fit beside the others. Remove a server you no longer use.",
  "the address must be the server's https address": "The address must be the server's https address.",
  "the token must be at least 8 characters": "The token must be at least 8 characters long.",
};

const TEST_REFUSED: Readonly<Record<string, string>> = {
  ...NO_BUCKET,
  ...GONE,
  "every agent slot is in use": "Every agent slot is in use. Test again when a run ends.",
  "the server is being tested": "A test of this server is running already.",
  "the control function does not know its own address":
    "The test could not start: the control function does not know its own address.",
};

export function saveTool(request: SaveToolRequest): Promise<ToolSaved> {
  return apiPost(
    TOOLS_KEY,
    request,
    (body): body is ToolSaved => isRecord(body) && isServer(body.server),
    SAVE_REFUSED,
  );
}

export function testTool(id: string): Promise<ToolTestStarted> {
  return apiPost(
    `${TOOLS_KEY}/${encodeURIComponent(id)}/test`,
    {},
    (body): body is ToolTestStarted => isRecord(body) && typeof body.runId === "string",
    TEST_REFUSED,
  );
}

export function removeTool(id: string): Promise<ToolRemoved> {
  return apiPost(
    `${TOOLS_KEY}/${encodeURIComponent(id)}/remove`,
    {},
    (body): body is ToolRemoved => isRecord(body) && body.removed === id,
    { ...NO_BUCKET, ...GONE, ...BUSY },
  );
}

const RUNS_AT_ONCE_REFUSED: Readonly<Record<string, string>> = {
  "Autopilot has no bucket to keep the setting in yet":
    "Runs at once cannot be saved yet: Autopilot has no bucket to keep it in.",
  [`say limit: a whole number from 1 to ${RUNS_AT_ONCE_MAX}, or null for no limit`]:
    `Say a whole number from 1 to ${RUNS_AT_ONCE_MAX}, or choose No limit.`,
};

/** Sets how many runs may go at once. Null lifts the limit. It answers with the setting as kept now. */
export function saveRunsAtOnce(limit: number | null): Promise<RunsAtOnceData> {
  const request: SaveRunsAtOnceRequest = { limit };
  return apiPost(RUNS_AT_ONCE_KEY, request, isRunsAtOnce, RUNS_AT_ONCE_REFUSED);
}

const RUN_AUTO_REFUSED: Readonly<Record<string, string>> = {
  "Autopilot has no bucket to keep the setting in yet": "The switches cannot be saved yet: Autopilot has no bucket to keep them in.",
};

/** Turns one of Settings, Runs' two switches on or off. It answers with both as kept now. */
export function saveRunAuto(change: SaveRunAutoRequest): Promise<RunAutoData> {
  return apiPost(RUN_AUTO_KEY, change, isRunAuto, RUN_AUTO_REFUSED);
}

const isConnectorsConfig = (body: unknown): body is ConnectorsConfigData =>
  isRecord(body) &&
  typeof body.generatedAt === "string" &&
  Array.isArray(body.fields) &&
  body.fields.every(
    (one) =>
      isRecord(one) &&
      typeof one.key === "string" &&
      typeof one.state === "string" &&
      typeof one.canPutBack === "boolean" &&
      typeof one.canSave === "boolean",
  ) &&
  Array.isArray(body.history) &&
  isRecord(body.aws);

/** What can be set on each connector, and what may be shown of it: never a secret's value. */
export const getConnectorsConfig = (signal?: AbortSignal) => apiGet(CONNECTORS_CONFIG_KEY, isConnectorsConfig, signal);

const isFieldSaved = (field: ConnectorFieldKey) => (body: unknown): body is ConnectorFieldSaved =>
  isRecord(body) && body.field === field && typeof body.said === "string";

/**
 * Saves one field. The value goes in this request's body and nowhere else: the caller forgets it
 * as soon as this answers, whatever the answer.
 */
export function saveConnectorField(field: ConnectorFieldKey, request: SaveConnectorFieldRequest): Promise<ConnectorFieldSaved> {
  return apiPost(`/api/settings/connectors/${field}/save`, request, isFieldSaved(field), CONNECTOR_REFUSALS);
}

/** Puts back the value the last change to this field replaced. */
export function putBackConnectorField(field: ConnectorFieldKey): Promise<ConnectorFieldSaved> {
  return apiPost(`/api/settings/connectors/${field}/put-back`, {}, isFieldSaved(field), CONNECTOR_REFUSALS);
}

/** Starts a worker that asks Claude and Codex for one word each, with what ECS gave it. */
export function testCredentials(): Promise<CredentialTestStarted> {
  return apiPost(
    "/api/settings/connectors/test",
    {},
    (body): body is CredentialTestStarted => isRecord(body) && typeof body.runId === "string",
    CONNECTOR_REFUSALS,
  );
}

/** One small read of OpenAI's costs with the OpenAI admin key kept now, by the control function. */
export function testAdminKey(): Promise<AdminKeyTested> {
  return apiPost(
    "/api/settings/connectors/openai-admin-key/test",
    {},
    (body): body is AdminKeyTested => isRecord(body) && typeof body.ok === "boolean" && typeof body.said === "string",
    CONNECTOR_REFUSALS,
  );
}

/** Which of the OpenAI account's keys, as listed, is the one Codex runs with. */
export function chooseOpenAIKey(id: string): Promise<ConnectorFieldSaved> {
  const request: ChooseOpenAIKeyRequest = { id };
  return apiPost("/api/settings/connectors/openai-admin-key/key", request, isFieldSaved("openai-admin-key"), CONNECTOR_REFUSALS);
}

const isRepositories = (body: unknown): body is RepositoriesData =>
  isRecord(body) &&
  Array.isArray(body.repositories) &&
  body.repositories.every(
    (one) => isRecord(one) && typeof one.owner === "string" && typeof one.name === "string" && typeof one.key === "string",
  ) &&
  typeof body.seeded === "boolean" &&
  (typeof body.revision === "string" || body.revision === null) &&
  typeof body.canSave === "boolean" &&
  typeof body.generatedAt === "string";

export const getRepositories = (signal?: AbortSignal) => apiGet(REPOSITORIES_KEY, isRepositories, signal);

/**
 * Saves the repositories, the whole list, over the version the page read. It answers the list as
 * kept now. A refusal is the server's own sentence, written for the person, shown as it is.
 */
export async function saveRepositories(repositories: RepoTarget[], revision: string | null): Promise<RepositoriesData> {
  const request: SaveRepositoriesRequest = { repositories, revision };
  try {
    return await apiPut(REPOSITORIES_KEY, request, isRepositories, {
      "Autopilot has no bucket to keep the setting in yet": "Repositories cannot be saved yet: Autopilot has no bucket to keep them in.",
    });
  } catch (cause) {
    if (cause instanceof ApiError && (cause.status === 400 || cause.status === 409) && cause.said) {
      throw new ApiError(cause.said, cause.status, cause.said);
    }
    throw cause;
  }
}
