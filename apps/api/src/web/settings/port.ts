import {
  secretDates,
  TokenSecret,
  type SecretDates,
  type TokenRead,
  type TokenWrite,
} from "@autopilot/connectors/aws-sm";
import { requestJson, type FetchLike } from "@autopilot/connectors/http";
import { wholeBucket } from "@autopilot/connectors/file-store";
import type { PortBase } from "../../ports";
import type { ConditionalObjects } from "./lease";

/**
 * What Settings needs from outside beyond the shared ports: Secrets Manager for the MCP
 * servers' tokens and for when the worker's secret last changed, the bucket's conditional
 * writes for the lease on the servers, and Linear's webhooks. Tests put a fake in its place.
 */

export interface LinearWebhook {
  url: string;
  enabled: boolean;
  /** The team it is for. Null when it is for every public team. */
  teamKey: string | null;
  allPublicTeams: boolean;
}

/**
 * Where the MCP servers' tokens are kept, each under a key that starts with its server's id
 * (tools.ts, tokenKeyOf). A token goes in and never comes back out. Each read can name the
 * version to read (the latest one written), and each write says the version it made.
 */
export interface McpTokens {
  /** The keys that have a token. */
  keys(read?: TokenRead): Promise<string[]>;
  /** Keeps `token` under `key`, and forgets every other token of the server `id`, in one write. */
  set(id: string, key: string, token: string, read?: TokenRead): Promise<TokenWrite>;
  /**
   * Keeps the token of the server `id` that is under `from` under `to` instead, and forgets its
   * others, in one write. A token already under `to` stays. Null when there is none under
   * either: nothing was written.
   */
  move(id: string, from: string, to: string, read?: TokenRead): Promise<TokenWrite | null>;
  /** Forgets every token of the server `id`. Null when it had none: nothing was written. */
  remove(id: string, read?: TokenRead): Promise<TokenWrite | null>;
}

export interface SettingsPort {
  /** Null until the secret for MCP tokens exists (MCP_SECRET_ID). */
  tokens: McpTokens | null;
  /** The bucket's conditional writes, for the lease (lease.ts). Null without a bucket. */
  writes: ConditionalObjects | null;
  /** When the worker's secret last changed. Null when there is no worker secret to ask about. */
  workerSecret(): Promise<SecretDates | null>;
  /** Linear's webhooks, as the control function's key sees them. Throws when Linear refuses. */
  linearWebhooks(): Promise<LinearWebhook[]>;
}

export function settingsPort(base: PortBase): SettingsPort {
  const { mcpSecretId, workerSecretId } = base.env.ui;
  // Secrets Manager, or the secrets on the data volume (runtime.ts).
  const client = base.runtime?.secrets;
  return {
    tokens: mcpSecretId ? new TokenSecret(mcpSecretId, client) : null,
    writes: wholeBucket(base.objects),
    workerSecret: async () => (workerSecretId ? await secretDates(workerSecretId, client) : null),
    linearWebhooks: async () => await listWebhooks((await base.secrets()).linearApiKey),
  };
}

const LINEAR = "https://api.linear.app/graphql";
const WEBHOOKS_QUERY = `query AutopilotWebhooks {
  webhooks(first: 100) { nodes { url enabled allPublicTeams team { key } } }
}`;

interface RawWebhook {
  url?: string | null;
  enabled?: boolean | null;
  allPublicTeams?: boolean | null;
  team?: { key?: string | null } | null;
}

/** The workspace's webhooks. Linear lists them only for a key that may manage them. */
export async function listWebhooks(apiKey: string, fetchImpl?: FetchLike): Promise<LinearWebhook[]> {
  const answer = await requestJson<{
    data?: { webhooks?: { nodes?: RawWebhook[] | null } | null } | null;
    errors?: { message?: string }[];
  }>(
    "Linear",
    LINEAR,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: apiKey },
      body: JSON.stringify({ query: WEBHOOKS_QUERY }),
    },
    { fetchImpl },
  );
  if (answer.errors?.length) {
    throw new Error(`Linear: ${answer.errors.map((error) => error.message ?? "unknown error").join("; ")}`);
  }
  return (answer.data?.webhooks?.nodes ?? []).flatMap((raw) =>
    typeof raw.url === "string"
      ? [
          {
            url: raw.url,
            enabled: raw.enabled === true,
            teamKey: typeof raw.team?.key === "string" ? raw.team.key : null,
            allPublicTeams: raw.allPublicTeams === true,
          },
        ]
      : [],
  );
}
