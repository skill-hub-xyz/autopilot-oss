/**
 * Made-up answers for what the merge rules set on the code host need of an open pull request
 * (Feature detail's list of them, and the Pull requests tab's Merge). Every person and team is
 * invented. The provider is named only where sign-in names it, so it is not named here.
 *
 * By default no branch has rules: one quiet line, and the merge as it always was. On ENG-911's
 * web pull request, `?sample=` shows each state: `github-review` (waits on a review),
 * `github-changes` (changes requested), `github-check` (a required check failed),
 * `github-changes-maybe` (changes requested where no rule is known to need reviews, while a
 * required check still runs), `github-check-app` (a required check tied to one App, reported
 * only by a commit status, whose App is never said: grey, and the merge offered) and `github-met`
 * (everything met, squashed as the repository allows no merge commits).
 */
import type { FeatureRepoRow } from "../api/types";

type Needs = NonNullable<FeatureRepoRow["github"]>;

/** The ticket whose web pull request shows the rules' states. */
export const RULED = "ENG-911";

const NONE: Needs = { rules: "none", needs: [], blocks: null, method: "merge" };

const CHECKS_MET = { kind: "checks", state: "met", text: "Required checks passed: test and typecheck" } as const;
const UP_TO_DATE = { kind: "behind", state: "met", text: "Up to date with main" } as const;
const RESOLVED = { kind: "conversations", state: "met", text: "Conversations resolved" } as const;

const STATES: Readonly<Record<string, Needs>> = {
  "github-review": {
    rules: "some",
    needs: [
      { kind: "approvals", state: "missing", text: "Waiting on a review from sample-teammate and the platform team" },
      CHECKS_MET,
      UP_TO_DATE,
      RESOLVED,
    ],
    blocks: "Waiting on a review from sample-teammate and the platform team.",
    method: "merge",
  },
  "github-changes": {
    rules: "some",
    needs: [
      { kind: "changes", state: "missing", text: "Changes requested by sample-teammate" },
      CHECKS_MET,
      UP_TO_DATE,
      { kind: "conversations", state: "missing", text: "2 conversations not resolved" },
    ],
    blocks: "Changes requested by sample-teammate.",
    method: "merge",
  },
  "github-changes-maybe": {
    rules: "some",
    needs: [
      { kind: "changes", state: "unknown", text: "Changes requested by sample-teammate: not known if that blocks the merge" },
      { kind: "checks", state: "missing", text: "Required check still running: typecheck" },
      UP_TO_DATE,
    ],
    blocks: "Required check still running: typecheck.",
    method: "merge",
  },
  "github-check": {
    rules: "some",
    needs: [
      { kind: "approvals", state: "met", text: "Approved by sample-approver" },
      { kind: "checks", state: "missing", text: "Required check failed: typecheck" },
      UP_TO_DATE,
    ],
    blocks: "Required check failed: typecheck.",
    method: "merge",
  },
  "github-check-app": {
    rules: "some",
    needs: [
      { kind: "approvals", state: "met", text: "Approved by sample-approver" },
      { kind: "checks", state: "unknown", text: "Required check build: not known if the right App reported it" },
      UP_TO_DATE,
    ],
    blocks: null,
    method: "merge",
  },
  "github-met": {
    rules: "some",
    needs: [
      { kind: "approvals", state: "met", text: "Approved by sample-approver" },
      CHECKS_MET,
      UP_TO_DATE,
      RESOLVED,
      { kind: "method", state: "met", text: "Merge commits are off: it is squashed into one commit" },
    ],
    blocks: null,
    method: "squash",
  },
};

/** What the rules need of a sample ticket's open pull request in one repository. */
export function sampleRules(key: string, repo: string, scenario: string | null): Needs {
  return (key === RULED && repo === "web" && scenario !== null && STATES[scenario]) || NONE;
}

/** The sample whose required check failed: its row's checks say so too. */
export const sampleCheckFailed = (key: string, repo: string, scenario: string | null) => key === RULED && repo === "web" && scenario === "github-check";
