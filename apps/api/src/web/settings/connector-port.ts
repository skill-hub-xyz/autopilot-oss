import { KeyedSecret, type CurrentVersion, type KeyedWrite, type TokenRead } from "@autopilot/connectors/aws-sm";
import { wholeBucket } from "@autopilot/connectors/file-store";
import type { PortBase } from "../../ports";
import { credentialChecks, type CredentialChecks } from "./connector-checks";
import type { ConditionalObjects } from "./lease";

/**
 * What Settings, Connectors needs from outside: the two secrets it changes, the bucket's
 * conditional writes for its record and the lease, and the providers' checks. Tests put a fake
 * in its place.
 */

/** A secret of credentials by name: see KeyedSecret in @autopilot/connectors. */
export interface CredentialSecret {
  change(
    values: Readonly<Record<string, string | null>>,
    options: TokenRead & { required: readonly string[]; onBefore?: (before: string | null) => void },
  ): Promise<KeyedWrite>;
  valuesAt(versionId: string, keys: readonly string[], signal?: AbortSignal): Promise<Record<string, string> | null>;
  current(keys: readonly string[], signal?: AbortSignal): Promise<CurrentVersion | null>;
}

export interface ConnectorsPort {
  /** The control function's own secret (CONTROL_SECRET_ID). */
  control: CredentialSecret | null;
  /** The worker's secret (WORKER_SECRET_ID). Null until it is named. */
  worker: CredentialSecret | null;
  /** The bucket's conditional writes. Null without a bucket. */
  writes: ConditionalObjects | null;
  checks: CredentialChecks;
  /**
   * The keys the worker's secret must keep after a change. Left out: both of the worker's keys,
   * as ECS's task definition names each. A runner that starts a worker with only what is set
   * names Claude's token alone, and Codex's key is then optional.
   */
  workerRequired?: readonly string[];
}

export function connectorsPort(base: PortBase): ConnectorsPort {
  const { controlSecretId, ui } = base.env;
  // Secrets Manager, or the secrets on the data volume (runtime.ts).
  const client = base.runtime?.secrets;
  return {
    control: controlSecretId ? new KeyedSecret(controlSecretId, client) : null,
    worker: ui.workerSecretId ? new KeyedSecret(ui.workerSecretId, client) : null,
    writes: wholeBucket(base.objects),
    checks: credentialChecks(),
  };
}
