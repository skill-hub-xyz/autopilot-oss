import {
  GitHubMerge,
  GitHubPulls,
  type PullsMerger,
  type PullsReader,
  type RepoTokens,
} from "@autopilot/connectors/github-pulls";
import { wholeBucket } from "@autopilot/connectors/file-store";
import type { PortBase } from "../../ports";
import type { ConditionalObjects } from "../settings/lease";
import { FeatureLinearClient, type FeatureLinear } from "./linear";

/**
 * Development, Feature detail and Home: what this area needs from outside that Deps does not
 * already give. GitHub's open pull requests, their checks and reviews, commits and merges;
 * Linear's tickets with all their comments. Change the interface and the factory
 * together, here. Tests replace the whole port.
 *
 * The tokens come from the control function's own: a kept token for each kind of read, and a
 * token made for each merge alone (see facts.ts).
 */
export interface DevelopmentPort {
  /** One repository, read with the tokens given: each kind of call with a token for it alone. */
  github(owner: string, name: string, tokens: RepoTokens): PullsReader;
  /** One repository, with a token made for one merge. */
  githubToMerge(owner: string, name: string, token: string): PullsMerger;
  linear(): Promise<FeatureLinear>;
  /**
   * The bucket's conditional writes: each post's record and the lease on a ticket's posts (see
   * posts.ts). Null without a bucket.
   */
  writes: ConditionalObjects | null;
  /**
   * A run's stream read line by line, never held whole (the Usage page's fill, usage-fill.ts).
   * Null without a bucket; left out in tests that need none.
   */
  lines?: StreamLines | null;
}

/** The bucket's objects read as lines (the connectors' ObjectStore.readLines). */
export interface StreamLines {
  readLines(key: string, onLine: (line: string) => void, options: { maxBytes: number; lineMax?: number }): Promise<{ bytes: number; cut: boolean } | null>;
}

export function developmentPort(base: PortBase): DevelopmentPort {
  return {
    github: (owner, name, tokens) => new GitHubPulls(tokens, owner, name),
    githubToMerge: (owner, name, token) => new GitHubMerge(token, owner, name),
    async linear() {
      return new FeatureLinearClient((await base.secrets()).linearApiKey);
    },
    writes: wholeBucket(base.objects),
    lines: wholeBucket(base.objects),
  };
}
