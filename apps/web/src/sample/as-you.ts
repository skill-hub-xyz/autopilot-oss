/**
 * Made-up answers for merges and pull requests in each person's own name (docs/design/README.md,
 * "Ticket page: merges in your name"). Every open sample pull request says whose name it carries
 * on the code host: by default the person who sent the ticket. On ENG-911's web pull request,
 * `?sample=` shows the rest:
 *
 * - `opened-as-app`: opened in Autopilot's own name, as nobody's permission was on hand.
 * - `github-behind`: behind main where the code host needs it up to date: Update branch, after
 *   which it is up to date and its required checks run again.
 * - `sign-in-to-merge`: Autopilot no longer holds the reader's permission: Merge is not offered,
 *   and Sign in again is (on every ticket waiting on a merge).
 */
import { MERGE_AS_WORDS, type ActAsWhy } from "@autopilot/core/screens";
import type { FeatureRepoRow, UpdateBranchResult } from "../api/types";
import { RULED } from "./github-rules";

type Needs = NonNullable<FeatureRepoRow["github"]>;

/** The made-up person who sent the sample tickets, whose name their pull requests carry. */
const SENDER = "sample-dev";

/** The scenario where ENG-911's web pull request is behind main, and the ones updated since. */
const BEHIND = "github-behind";
const updated = new Set<string>();
const pullKeyOf = (repo: string, number: number) => `${repo}#${number}`;

/** Whose name an open sample pull request carries on the code host. */
export function sampleOpenedAs(key: string, repo: string, scenario: string | null): NonNullable<FeatureRepoRow["openedAs"]> {
  return key === RULED && repo === "web" && scenario === "opened-as-app" ? { as: "app" } : { as: "person", login: SENDER };
}

/**
 * What the rules need of ENG-911's web pull request in the behind sample: behind main, or, once
 * Update branch was pressed, up to date with its required checks running again. Null elsewhere.
 */
export function sampleBehind(key: string, repo: string, pull: { repo: string; number: number } | null, scenario: string | null): Needs | null {
  if (key !== RULED || repo !== "web" || scenario !== BEHIND || !pull) return null;
  const approved = { kind: "approvals", state: "met", text: "Approved by sample-approver" } as const;
  if (updated.has(pullKeyOf(pull.repo, pull.number))) {
    return {
      rules: "some",
      needs: [
        approved,
        { kind: "checks", state: "missing", text: "Required checks still running: test and typecheck" },
        { kind: "behind", state: "met", text: "Up to date with main" },
      ],
      blocks: "Required checks still running: test and typecheck.",
      method: "merge",
    };
  }
  return {
    rules: "some",
    needs: [
      approved,
      { kind: "checks", state: "met", text: "Required checks passed: test and typecheck" },
      { kind: "behind", state: "missing", text: "Behind main" },
    ],
    blocks: "Behind main.",
    method: "merge",
  };
}

/** The row as the server gives it: whose name it carries, and Update branch where it is offered. */
export function withAsYou(row: FeatureRepoRow, key: string, scenario: string | null): FeatureRepoRow {
  if (row.pull?.state !== "open") return row;
  const shown: FeatureRepoRow = { ...row, openedAs: sampleOpenedAs(key, row.repo, scenario) };
  if (sampleBehind(key, row.repo, row.pull, scenario) === null) return shown;
  if (!updated.has(pullKeyOf(row.pull.repo, row.pull.number))) return { ...shown, update: true };
  // Updated: its checks run again on the new head.
  return {
    ...shown,
    checks: "running",
    checksNote: "0 of 2 passed, 2 running",
    ...(shown.evidence ? { evidence: { ...shown.evidence, checks: shown.evidence.checks.map((check) => ({ ...check, state: "running" as const })) } } : {}),
  };
}

/** Why Autopilot cannot merge in the reader's name in this sample; null where it can. */
export const sampleCannotAct = (scenario: string | null): Exclude<ActAsWhy, "no_access"> | null =>
  scenario === "sign-in-to-merge" ? "sign_in_again" : null;

/** The words the Pull requests tab's Merge gets where Autopilot cannot act as the reader. */
export function sampleMergeAsYou(scenario: string | null): { merged: false; reason: string } | null {
  const why = sampleCannotAct(scenario);
  return why === null ? null : { merged: false, reason: MERGE_AS_WORDS[why] };
}

/** Update branch, as the server answers it: the branch brought up to date while it is still what the page showed. */
export function sampleUpdateBranch(
  key: string,
  body: unknown,
  rows: readonly FeatureRepoRow[],
  scenario: string | null,
): { status: number; body: UpdateBranchResult | { error: string } } {
  const ask = typeof body === "object" && body !== null ? (body as { repo?: unknown; number?: unknown; sha?: unknown }) : {};
  if (typeof ask.repo !== "string" || typeof ask.number !== "number" || typeof ask.sha !== "string") {
    return { status: 400, body: { error: "name a pull request and its head commit" } };
  }
  const row = rows.find((each) => each.pull?.repo === ask.repo && each.pull?.number === ask.number);
  if (!row?.pull || row.pull.state !== "open") return { status: 200, body: { updated: false, said: "It is not open." } };
  if (row.pull.headSha !== ask.sha) {
    return { status: 200, body: { updated: false, said: "It changed since this page read it. Look again before updating it." } };
  }
  // The code host refuses a branch that has nothing new to bring in, as one that moved.
  if (sampleBehind(key, row.repo, row.pull, scenario) === null || row.update !== true) {
    return { status: 200, body: { updated: false, said: "It changed since this page read it. Look again before updating it." } };
  }
  updated.add(pullKeyOf(row.pull.repo, row.pull.number));
  return { status: 200, body: { updated: true, said: `${row.repo} #${row.pull.number} is being brought up to date with main. Its checks run again.` } };
}
