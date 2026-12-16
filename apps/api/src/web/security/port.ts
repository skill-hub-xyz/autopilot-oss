import { randomBytes } from "node:crypto";
import type { SeenRepository } from "@autopilot/core/security";
import { readDependabotAlerts, type AlertsRead } from "@autopilot/connectors/github-alerts";
import { GitHubInstallations, branchHead } from "@autopilot/connectors/github-security";
import { wholeBucket } from "@autopilot/connectors/file-store";
import type { PortBase } from "../../ports";
import type { TaggedObjects } from "../ops/port";

/**
 * What Security needs from outside: the bucket, GitHub's word on which repositories the App can
 * see, GitHub's own alerts, and chance.
 *
 * Everything else Security uses is a port the control function already has: a repository token
 * from the GitHub App (`deps.githubApp()`), a worker task (`launchTask`), a ticket in Linear
 * (`deps.ui.ops.tickets`, `deps.linear()`), an alert (`deps.ui.alerts`).
 */

/** The bucket as Security uses it: conditional writes, reads larger than a setting, and what a worker uploaded. */
export interface SecurityObjects extends TaggedObjects {
  /** The JSON at a key and its ETag, read up to `maxBytes`. Null when there is nothing there. */
  getJsonTagged(
    key: string,
    options?: { signal?: AbortSignal; maxBytes?: number },
  ): Promise<{ value: unknown; etag: string } | null>;
  /** What is at a key, as it is, at most `maxBytes` of it. Null when there is nothing there. */
  getBytes(key: string, maxBytes: number): Promise<Uint8Array | null>;
  /** How many bytes the object at a key holds, without reading it. Null when there is nothing there. */
  sizeOf(key: string): Promise<number | null>;
  /** Writes whatever is there over. Only for what has one writer: an inventory, checked, in its place. */
  putJson(key: string, value: unknown): Promise<void>;
  /** An address a worker uploads exactly `bytes` to, for `seconds`. */
  uploadUrl(key: string, contentType: string, seconds: number, exact?: { bytes: number }): Promise<string>;
  /** An address a worker downloads one object from, for `seconds` (`reader: "service"`: see ObjectStorePort). */
  downloadUrl(key: string, seconds: number, options?: { contentType?: string; reader?: "browser" | "service" }): Promise<string>;
}

/** What one warm copy of the function remembers, to ask the bucket less. Nothing is wrong when it is empty. */
export interface SecurityMemory {
  /** The sidebar's count, and when it was read, in ms. */
  count?: { at: number; value: number | null };
}

export interface SecurityPort {
  /** Null until the bucket exists. */
  objects: SecurityObjects | null;
  /** Every repository the GitHub App can see, in every place it is installed. Asked of GitHub each time: see registry.ts. */
  repositories(): Promise<{ repositories: SeenRepository[]; more: boolean }>;
  /**
   * The commit a branch is at, read with a token that reads the repository. Null when there is
   * no such branch, or nothing on it: a scan is of the head of the branch scans read.
   */
  head(input: { token: string; owner: string; name: string; branch: string }): Promise<string | null>;
  /**
   * GitHub's own alerts for one repository, read with a token that may read them (the access
   * "alerts"). Built with the control function's side of Security.
   */
  alerts(input: { token: string; owner: string; name: string }): Promise<AlertsRead>;
  /** That many random bytes, in hex: the salt of the secrets' hashes is made of them, once. */
  randomHex(bytes: number): string;
  memory: SecurityMemory;
}

export function securityPort(base: PortBase): SecurityPort {
  return {
    objects: wholeBucket(base.objects),
    repositories: async () => {
      const secrets = await base.secrets();
      return await new GitHubInstallations(secrets.githubAppId, secrets.githubAppPrivateKey).repositories();
    },
    head: (input) => branchHead(input),
    alerts: (input) => readDependabotAlerts(input),
    randomHex: (bytes) => randomBytes(bytes).toString("hex"),
    memory: {},
  };
}
