/**
 * Merge conflicts on Feature detail. A pull request conflicts when its branch and the branch it
 * merges into changed the same lines: GitHub cannot merge it until someone puts the two together.
 * Claude does that in a worker task. It merges the base branch into the pull request's branch (a
 * merge, never a rebase), resolves what conflicts, builds and tests, and the merge commit is
 * pushed to the same branch.
 *
 * Pressing Merge on a pull request that conflicts does that first, and then merges by itself once
 * the checks of the new commit allow it. "Fix conflicts only" stops after the push.
 *
 * Browser-safe: types and constants only.
 */
import type { ClaudeEffort, ClaudeModel } from "../claude";
import type { RepoKey } from "../web";
import type { FeaturePull } from "./development";

/** The model and effort a fix runs on. */
export interface ConflictsClaude {
  model: ClaudeModel;
  effort: ClaudeEffort;
}

/**
 * What a fix runs on unless the person picks: Sonnet 5.5 at high effort. Putting two changes
 * together is small work next to a ticket; Opus is there to pick when a conflict is hard.
 */
export const CONFLICTS_CLAUDE: Readonly<ConflictsClaude> = { model: "claude-sonnet-5-5", effort: "high" };

/**
 * How long each part of a fix's report may be, in characters, and how many entries it may have.
 * The server cuts a text that is longer and drops the entries past a count.
 */
export const CONFLICT_LIMITS = {
  summary: 1_200,
  /** One entry for each file the fix changed. */
  files: 60,
  note: 400,
  /** What was built and tested after. */
  checks: 12,
  command: 300,
  checkNote: 400,
} as const;

/** One file of a fix: one that conflicted, or one that changed with it. */
export interface ConflictFile {
  path: string;
  /** It had a conflict. False: it had none, and changed so that the merged code builds or passes its tests. */
  conflicted: boolean;
  /** How Claude says it was resolved, or why it changed, in a line or two. May be empty. */
  note: string;
  /**
   * What git finds of a file that conflicted, once resolved: it is the pull request's branch's
   * version as it was (`branch`), the base branch's as it was (`base`), or gone (`removed`).
   * Left out when it holds changes of both, as most do. Worth a look when set: one side's
   * change to the file is not in the result.
   */
  took?: "branch" | "base" | "removed";
}

/** One thing the fix built or tested after resolving, and how it went. */
export interface ConflictCheck {
  /** The command, as a person would type it. */
  command: string;
  /** `not_run`: it could not run in the worker, and `note` says why. */
  outcome: "passed" | "failed" | "not_run";
  /** What it showed, in a line. May be empty when it passed. */
  note: string;
}

/** What a fix did, once its merge commit is on the pull request's branch. */
export interface ConflictResult {
  /** The merge commit pushed: the pull request's head after the fix. */
  headSha: string;
  /** The branch merged in, and the commit of it that was. */
  base: string;
  baseSha: string;
  /** What the two sides changed and how they were put together, in a few sentences. */
  summary: string;
  /**
   * Every file that conflicted, then any other the fix changed. Empty when git merged the two
   * branches without a conflict and nothing else had to change.
   */
  files: ConflictFile[];
  /** What was built and tested after. Empty when nothing was. */
  checks: ConflictCheck[];
  /** ISO 8601: when it was pushed. */
  at: string;
}

/** The merge a fix was asked with: Merge was pressed on a pull request that conflicts. */
export interface ConflictMerge {
  /**
   * `waiting`: on the fix, then on the checks of the commit it pushed. `merged`: Autopilot merged
   * it. `stopped`: nothing more is merged, and `note` says why.
   */
  state: "waiting" | "merged" | "stopped";
  /** While it waits, what on; once it stopped, why. Null otherwise. */
  note: string | null;
  /** ISO 8601: when it merged or stopped. Null while it waits. */
  at: string | null;
}

/** The last fix asked for on one pull request. */
export interface ConflictFix {
  /**
   * `fixing`: the task is at work. `fixed`: its merge commit is on the branch. `failed`: nothing
   * was pushed, and `error` says why.
   */
  state: "fixing" | "fixed" | "failed";
  /** Who asked for it. */
  by: string;
  model: ClaudeModel;
  effort: ClaudeEffort;
  /** ISO 8601 */
  startedAt: string;
  endedAt: string | null;
  /** The id its log has on Runners (the run log's page). Null until its task has started. */
  log: string | null;
  /** The head commit it was asked on: the fix is made on that commit and no other. */
  fromSha: string;
  /** What it did. Null unless `fixed`. */
  result: ConflictResult | null;
  /** Why nothing was pushed, in plain words. Null unless `failed`. */
  error: string | null;
  /** The merge that follows it by itself. Null for a fix alone. */
  merge: ConflictMerge | null;
}

/** Where one of a ticket's pull requests stands with its base branch. */
export interface PullConflict {
  repo: RepoKey;
  /** owner/name, number, address and state, as on Feature detail's row. */
  pull: FeaturePull;
  /** The pull request's head commit now. */
  headSha: string;
  /** The branch it merges into. Null when GitHub did not say. */
  base: string | null;
  /** Whether GitHub says it conflicts with that branch. Null while GitHub has not worked it out. */
  conflicting: boolean | null;
  /**
   * Why Autopilot does not fix its conflicts: it is not open, or not one Autopilot opened. Null
   * when it may. The ticket itself is looked at when a fix is asked for.
   */
  blocked: string | null;
  /** The last fix asked for. Null when none was. */
  fix: ConflictFix | null;
}

/**
 * GET /api/features/:key/conflicts: where each of the ticket's pull requests stands with its base
 * branch, and with the last fix of its conflicts. The pull requests are the ones Feature detail's
 * rows show, in the same order. Nothing is started here.
 */
export interface FeatureConflicts {
  key: string;
  pulls: PullConflict[];
  /** False when the server has nowhere to keep a fix: none can be asked for. */
  canFix: boolean;
  /** ISO 8601 */
  generatedAt: string;
}

/** POST /api/features/:key/conflicts: fix one pull request's conflicts, and stop there. */
export interface FixConflictsRequest {
  /** owner/name */
  repo: string;
  number: number;
  /** The head commit the page showed. A pull request that has moved since is not touched. */
  sha: string;
  /** Left out: CONFLICTS_CLAUDE. */
  model?: ClaudeModel;
  effort?: ClaudeEffort;
}

/**
 * What that POST answers: the pull request as it stands, with the fix it started or joined.
 * `refused` says why nothing was started, in plain words; null when a fix is under way.
 */
export type FixConflictsAnswer = PullConflict & { refused: string | null };

/** What a conflicts task is handed (GET /runs/input): see apps/api/src/tasks/conflicts.ts. */
export interface ConflictsInput {
  kind: "conflicts";
  runId: string;
  /** The ticket, as Linear had it when the fix was asked for. */
  ticket: { key: string; title: string; description: string };
  repo: { key: RepoKey; owner: string; name: string; cloneUrl: string };
  pull: {
    number: number;
    title: string;
    body: string;
    /** Its branch: the merge commit is pushed there. Always one of Autopilot's. */
    branch: string;
    /** The branch it merges into: what is merged in. */
    base: string;
    /** The commit the fix is made on. A branch that has moved since is left alone. */
    headSha: string;
  };
  /** Reads that one repository. The token that pushes is asked for only once there is a commit to push. */
  github: { token: string; expiresAt: string };
  /** Whose name the merge commit carries: the GitHub App's own account, as on a run's commits. */
  author: { name: string; email: string };
}

/** What a conflicts task reports when it ends (POST /runs/result). `failed`: nothing was pushed. */
export type ConflictsOutcome =
  | {
      status: "fixed";
      /** The merge commit pushed. */
      headSha: string;
      /** The base branch's commit merged in. */
      baseSha: string;
      summary: string;
      files: ConflictFile[];
      checks: ConflictCheck[];
    }
  | { status: "failed"; summary: string };
