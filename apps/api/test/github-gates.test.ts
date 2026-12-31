import { describe, expect, it } from "vitest";
import { rulesOf, type BranchRules, type CheckEntry, type PullGates } from "@autopilot/connectors/github-pulls";
import { NO_RULES, needsOf } from "../src/web/development/gates";

/**
 * What GitHub's merge rules need of a pull request, worked out from its rulesets and its own
 * state, gate by gate. Every answer here is made up, in the shapes GitHub documents.
 */

const HEAD = "a".repeat(40);
const OLDER = "b".repeat(40);

const pull = (checkList: CheckEntry[] = []) => ({ headSha: HEAD, base: "main", checkList });

/** A pull request GitHub says nothing stands in the way of, on a branch with no rules. */
function gates(change: Partial<PullGates> = {}): PullGates {
  return {
    headSha: HEAD,
    mergeState: "clean",
    reviewDecision: null,
    reviews: [],
    asked: [],
    threads: { unresolved: 0, complete: true },
    checks: { list: [], complete: true },
    methods: { merge: true, squash: true, rebase: true },
    queue: false,
    refused: [],
    ...change,
  };
}

/** A branch whose rulesets ask for the given rules. */
function rules(change: Partial<BranchRules> = {}, pullRule: Partial<NonNullable<BranchRules["pull"]>> | null = null): BranchRules {
  return {
    ...rulesOf([]),
    ...(pullRule
      ? {
          pull: {
            approvals: 1,
            staleDismissed: false,
            codeOwners: false,
            lastPush: false,
            threadsResolved: false,
            methods: null,
            ...pullRule,
          },
        }
      : {}),
    ...change,
  };
}

const person = (login: string) => ({ login, bot: false });
const said = (needs: ReturnType<typeof needsOf>) => needs.needs.map((need) => `${need.state}: ${need.text}`);
const RULES_MET = "met: GitHub's merge rules are met";

describe("a branch without merge rules", () => {
  it("is one quiet line, and the merge as it was, where GitHub says it cannot have rules", () => {
    expect(needsOf(pull(), gates(), "none")).toEqual(NO_RULES);
    expect(NO_RULES).toEqual({ rules: "none", needs: [], blocks: null, method: "merge" });
  });

  it("is one quiet line where no ruleset applies and the pull request shows no protection", () => {
    expect(needsOf(pull(), gates(), rulesOf([]))).toEqual(NO_RULES);
    // A failed check nobody requires is no rule: the merge goes past it as before.
    expect(needsOf(pull([{ name: "lint", state: "failed", url: null }]), gates({ mergeState: "unstable" }), rulesOf([]))).toEqual(NO_RULES);
  });

  it("is not said when GitHub did not give what would show branch protection", () => {
    const unread = needsOf(pull(), null, rulesOf([]));
    expect(unread).toMatchObject({ rules: "unknown", needs: [], blocks: null, method: "merge" });
    expect(needsOf(pull(), null, null)).toMatchObject({ rules: "unknown", blocks: null });
  });
});

describe("GitHub's verdict on the merge", () => {
  const verdict = (mergeState: PullGates["mergeState"]) => needsOf(pull(), gates({ mergeState }), rulesOf([]));

  it("lets the merge go when clean, with hooks, or unstable, and leaves conflicts to the conflict fixer", () => {
    for (const state of ["clean", "has_hooks", "unstable", "dirty"] as const) expect(verdict(state).blocks, state).toBeNull();
  });

  it("does not block while GitHub is still working it out, nor when it did not say", () => {
    expect(verdict("unknown").blocks).toBeNull();
    expect(verdict(null).blocks).toBeNull();
  });

  it("blocks when behind, saying so", () => {
    expect(verdict("behind")).toMatchObject({ rules: "some", blocks: "Behind main: update the branch on GitHub." });
  });

  it("blocks for a rule no part shows, and says to look on GitHub", () => {
    expect(verdict("blocked")).toMatchObject({
      rules: "some",
      blocks: "GitHub blocks the merge for another rule of the branch: see it on GitHub.",
    });
  });
});

describe("reviews", () => {
  const one = rules({}, { approvals: 1 });

  it("waits on an approval with nobody asked, saying so", () => {
    const needs = needsOf(pull(), gates({ reviewDecision: "review_required" }), one);
    expect(needs.blocks).toBe("Waiting on an approval: nobody is asked to review yet.");
  });

  it("names the person asked, the team asked, and a code owner apart", () => {
    const asked = needsOf(pull(), gates({ reviewDecision: "review_required", asked: [{ kind: "person", name: "sample-teammate", codeOwner: false }] }), one);
    expect(asked.blocks).toBe("Waiting on a review from sample-teammate.");
    const team = needsOf(pull(), gates({ reviewDecision: "review_required", asked: [{ kind: "team", name: "platform", codeOwner: false }] }), one);
    expect(team.blocks).toBe("Waiting on a review from the platform team.");
    const owners = needsOf(
      pull(),
      gates({ reviewDecision: "review_required", asked: [{ kind: "team", name: "platform", codeOwner: true }] }),
      rules({}, { approvals: 1, codeOwners: true }),
    );
    expect(said(owners)).toEqual(["missing: Waiting on a code owner review from the platform team"]);
  });

  it("says who asked for changes", () => {
    const needs = needsOf(
      pull(),
      gates({ reviewDecision: "changes_requested", reviews: [{ author: person("sample-teammate"), state: "changes", sha: HEAD }] }),
      one,
    );
    expect(needs.blocks).toBe("Changes requested by sample-teammate.");
  });

  it("counts an approval of an earlier commit only where stale approvals are not dismissed", () => {
    const earlier = { reviews: [{ author: person("sample-approver"), state: "approved" as const, sha: OLDER }] };
    // GitHub's own word is left out here, so the parts are counted.
    const kept = needsOf(pull(), gates({ ...earlier, reviewDecision: undefined }), one);
    expect(said(kept)).toEqual(["met: Approved by sample-approver"]);
    expect(kept.blocks).toBeNull();
    const dismissed = needsOf(pull(), gates({ ...earlier, reviewDecision: undefined }), rules({}, { approvals: 1, staleDismissed: true }));
    expect(dismissed.blocks).toBe("Waiting on a new approval: sample-approver approved an earlier commit.");
  });

  it("counts approvals against the number the rules ask for", () => {
    const needs = needsOf(
      pull(),
      gates({
        reviewDecision: undefined,
        reviews: [{ author: person("sample-approver"), state: "approved", sha: HEAD }],
        asked: [{ kind: "person", name: "sample-teammate", codeOwner: false }],
      }),
      rules({}, { approvals: 2 }),
    );
    expect(needs.blocks).toBe("1 of 2 approvals. Waiting on a review from sample-teammate.");
  });

  it("takes GitHub's own decision over what the parts add up to", () => {
    // Nobody's approval is on the latest commit, yet GitHub says it is approved: it is.
    const needs = needsOf(
      pull(),
      gates({ reviewDecision: "approved", reviews: [{ author: person("sample-approver"), state: "approved", sha: OLDER }] }),
      rules({}, { approvals: 1, staleDismissed: true }),
    );
    expect(said(needs)).toEqual(["met: Approved by sample-approver"]);
    expect(needs.blocks).toBeNull();
  });

  it("never counts a bot's approval", () => {
    const needs = needsOf(
      pull(),
      gates({ reviewDecision: undefined, reviews: [{ author: { login: "example-autopilot", bot: true }, state: "approved", sha: HEAD }] }),
      one,
    );
    expect(needs.blocks).toBe("Waiting on an approval: nobody is asked to review yet.");
  });
});

describe("GitHub's word on the reviews where no ruleset asks for reviews", () => {
  // GitHub gives a review decision on branches with no rule about reviews too, and merges them all
  // the same: there the decision is a rule only as GitHub's verdict on the merge shows it.
  const ALL = ["clean", "unstable", "has_hooks", "blocked", "behind", "dirty", "unknown", null] as const;
  const LETS = ["clean", "unstable", "has_hooks"] as const;
  const UNSAID = ["behind", "dirty", "unknown", null] as const;
  /** No rules at all, rules not known, and a ruleset that asks for a pull request and no approval. */
  const BRANCHES: readonly [string, BranchRules | null][] = [
    ["no rules", rulesOf([])],
    ["rules not known", null],
    ["a ruleset with no approvals", rules({}, { approvals: 0 })],
  ];
  const changesBy = { reviewDecision: "changes_requested" as const, reviews: [{ author: person("sample-teammate"), state: "changes" as const, sha: HEAD }] };
  const approvedBy = { reviewDecision: "approved" as const, reviews: [{ author: person("sample-approver"), state: "approved" as const, sha: HEAD }] };
  const ownerAsked = { asked: [{ kind: "team" as const, name: "platform", codeOwner: true }] };
  const ANOTHER = "missing: GitHub blocks the merge for another rule of the branch: see it on GitHub";
  const BEHIND = "missing: Behind main: update the branch on GitHub";
  /** Where rules were read and nothing else is listed, GitHub letting the merge go says they are met. */
  const metWhere = (branch: string, mergeState: PullGates["mergeState"]) =>
    branch === "a ruleset with no approvals" && (LETS as readonly PullGates["mergeState"][]).includes(mergeState) ? [RULES_MET] : [];
  const reviewLines = (needs: ReturnType<typeof needsOf>) =>
    said(needs).filter((line) => !line.includes("another rule") && !line.includes("Behind main") && line !== RULES_MET);

  it("not given: as before, not known, holding nothing back", () => {
    for (const [branch, ruled] of BRANCHES) {
      for (const mergeState of ALL) {
        const needs = needsOf(pull(), gates({ mergeState, reviewDecision: undefined, refused: ["decision: refused"] }), ruled);
        expect(reviewLines(needs), `${branch}, ${mergeState}`).toEqual(["unknown: Reviews: GitHub did not say what it needs just now"]);
      }
    }
  });

  it("null: nothing, as before", () => {
    for (const [branch, ruled] of BRANCHES) {
      for (const mergeState of ALL) expect(reviewLines(needsOf(pull(), gates({ mergeState }), ruled)), `${branch}, ${mergeState}`).toEqual([]);
    }
  });

  it("review required: missing whatever the verdict, as before, a code owner named apart", () => {
    for (const [branch, ruled] of BRANCHES) {
      for (const mergeState of ALL) {
        const asked = needsOf(pull(), gates({ mergeState, reviewDecision: "review_required", asked: [{ kind: "person", name: "sample-teammate", codeOwner: false }] }), ruled);
        expect(reviewLines(asked), `${branch}, ${mergeState}`).toEqual(["missing: Waiting on a review from sample-teammate"]);
        expect(asked.blocks, `${branch}, ${mergeState}`).toBe("Waiting on a review from sample-teammate.");
        const owners = needsOf(pull(), gates({ mergeState, reviewDecision: "review_required", ...ownerAsked }), ruled);
        expect(reviewLines(owners), `${branch}, ${mergeState}`).toEqual(["missing: Waiting on a code owner review from the platform team"]);
      }
    }
  });

  it("changes requested and blocked: missing, naming who asked, and no code owner line", () => {
    for (const [branch, ruled] of BRANCHES) {
      const needs = needsOf(pull(), gates({ mergeState: "blocked", ...changesBy, ...ownerAsked }), ruled);
      expect(said(needs), branch).toEqual(["missing: Changes requested by sample-teammate"]);
      expect(needs.blocks, branch).toBe("Changes requested by sample-teammate.");
    }
  });

  it("changes requested and blocked, where another rule already holds the merge: not known if it blocks, and the other rule is the block", () => {
    const running = { checks: { list: [{ name: "build", state: "running" as const, required: true }], complete: true } };
    for (const [branch, ruled] of BRANCHES) {
      const needs = needsOf(pull(), gates({ mergeState: "blocked", ...changesBy, ...running }), ruled);
      expect(said(needs), branch).toEqual([
        "unknown: Changes requested by sample-teammate: not known if that blocks the merge",
        "missing: Required check still running: build",
      ]);
      // Merge waits all the same, for what GitHub certainly needs.
      expect(needs.blocks, branch).toBe("Required check still running: build.");
      // Once that is met and GitHub still blocks it, the request for changes is the block, as before.
      const passed = needsOf(pull(), gates({ mergeState: "blocked", ...changesBy, checks: { list: [{ name: "build", state: "passed", required: true }], complete: true } }), ruled);
      expect(passed.blocks, branch).toBe("Changes requested by sample-teammate.");
    }
    const queued = needsOf(pull(), gates({ mergeState: "blocked", ...changesBy, queue: true }), rulesOf([]));
    expect(said(queued)).toEqual([
      "missing: It merges through GitHub's merge queue: merge it on GitHub",
      "unknown: Changes requested by sample-teammate: not known if that blocks the merge",
    ]);
    // Where a ruleset asks for reviews, a request for changes is a rule: it blocks first, whatever else does.
    const asked = needsOf(pull(), gates({ mergeState: "blocked", ...changesBy, ...running }), rules({}, { approvals: 1 }));
    expect(asked.blocks).toBe("Changes requested by sample-teammate.");
    expect(said(asked)).toContain("missing: Required check still running: build");
  });

  it("changes requested where GitHub lets the merge go: nothing, as GitHub merges it", () => {
    for (const mergeState of LETS) {
      expect(needsOf(pull(), gates({ mergeState, ...changesBy, ...ownerAsked }), rulesOf([])), mergeState).toEqual(NO_RULES);
      for (const [branch, ruled] of BRANCHES) {
        const needs = needsOf(pull(), gates({ mergeState, ...changesBy, ...ownerAsked }), ruled);
        expect(said(needs), `${branch}, ${mergeState}`).toEqual(metWhere(branch, mergeState));
        expect(needs.blocks, `${branch}, ${mergeState}`).toBeNull();
      }
    }
  });

  it("changes requested where GitHub has not said whether it may merge: not known, holding nothing back", () => {
    for (const [branch, ruled] of BRANCHES) {
      for (const mergeState of UNSAID) {
        const needs = needsOf(pull(), gates({ mergeState, ...changesBy, ...ownerAsked }), ruled);
        expect(reviewLines(needs), `${branch}, ${mergeState}`).toEqual(["unknown: Changes requested by sample-teammate: not known if that blocks the merge"]);
        expect(needs.rules, `${branch}, ${mergeState}`).toBe("some");
        // Behind is GitHub's own word that a rule needs the branch up to date: that alone blocks.
        expect(needs.blocks, `${branch}, ${mergeState}`).toBe(mergeState === "behind" ? "Behind main: update the branch on GitHub." : null);
      }
    }
    const nobody = needsOf(pull(), gates({ mergeState: "unknown", reviewDecision: "changes_requested" }), rulesOf([]));
    expect(said(nobody)).toEqual(["unknown: Changes requested: not known if that blocks the merge"]);
  });

  it("approved and blocked: met, and something else blocks, as before", () => {
    for (const [branch, ruled] of BRANCHES) {
      const needs = needsOf(pull(), gates({ mergeState: "blocked", ...approvedBy, ...ownerAsked }), ruled);
      expect(said(needs), branch).toEqual(["met: Approved by sample-approver", ANOTHER]);
      expect(needs.blocks, branch).toBe("GitHub blocks the merge for another rule of the branch: see it on GitHub.");
    }
  });

  it("approved anywhere else: nothing, and a branch without rules says so", () => {
    for (const mergeState of ALL.filter((state) => state !== "blocked")) {
      for (const [branch, ruled] of BRANCHES) {
        const needs = needsOf(pull(), gates({ mergeState, ...approvedBy }), ruled);
        expect(said(needs), `${branch}, ${mergeState}`).toEqual(mergeState === "behind" ? [BEHIND] : metWhere(branch, mergeState));
      }
    }
    expect(needsOf(pull(), gates(approvedBy), rulesOf([]))).toEqual(NO_RULES);
  });

  it("changes nothing where a ruleset asks for reviews: changes requested blocks whatever GitHub's verdict", () => {
    for (const ruled of [rules({}, { approvals: 1 }), rules({}, { approvals: 0, codeOwners: true })]) {
      for (const mergeState of ALL) {
        const needs = needsOf(pull(), gates({ mergeState, ...changesBy }), ruled);
        expect(needs.blocks, String(mergeState)).toBe("Changes requested by sample-teammate.");
        expect(needs.rules).toBe("some");
      }
    }
    for (const mergeState of LETS) {
      expect(said(needsOf(pull(), gates({ mergeState, ...approvedBy }), rules({}, { approvals: 1 }))), mergeState).toEqual(["met: Approved by sample-approver"]);
    }
  });
});

describe("rules read, with nothing of theirs to list", () => {
  const pullOnly = rules({}, { approvals: 0 });
  const linearOnly = rules({ linear: true });
  const approvedBy = { reviewDecision: "approved" as const, reviews: [{ author: person("sample-approver"), state: "approved" as const, sha: HEAD }] };
  const SQUASHED = "met: Merge commits are off: it is squashed into one commit";

  it("are met where GitHub lets the merge go, and say so", () => {
    for (const mergeState of ["clean", "unstable", "has_hooks"] as const) {
      const needs = needsOf(pull(), gates({ mergeState }), pullOnly);
      expect(needs, mergeState).toMatchObject({ rules: "some", blocks: null, method: "merge" });
      expect(said(needs), mergeState).toEqual([RULES_MET]);
    }
    const approved = needsOf(pull(), gates(approvedBy), pullOnly);
    expect(approved).toMatchObject({ rules: "some", blocks: null });
    expect(said(approved)).toEqual([RULES_MET]);
    const linear = needsOf(pull(), gates(), linearOnly);
    expect(linear).toMatchObject({ rules: "some", blocks: null, method: "squash" });
    expect(said(linear)).toEqual([RULES_MET, SQUASHED]);
  });

  it("are not called met where GitHub has not said it would merge", () => {
    const unknown = { mergeState: "unknown" as const };
    expect(needsOf(pull(), gates(unknown), pullOnly)).toMatchObject({ rules: "unknown", needs: [], blocks: null });
    expect(needsOf(pull(), gates({ ...unknown, ...approvedBy }), pullOnly)).toMatchObject({ rules: "unknown", needs: [], blocks: null });
    const linear = needsOf(pull(), gates(unknown), linearOnly);
    expect(linear).toMatchObject({ rules: "unknown", blocks: null, method: "squash" });
    expect(said(linear)).toEqual([SQUASHED]);
    expect(needsOf(pull(), gates({ mergeState: null }), pullOnly)).toMatchObject({ rules: "unknown", needs: [] });
    expect(needsOf(pull(), null, pullOnly)).toMatchObject({ rules: "unknown", needs: [] });
  });

  it("leave a branch whose ruleset list is empty with no rules", () => {
    expect(needsOf(pull(), gates(), rulesOf([]))).toEqual(NO_RULES);
    expect(needsOf(pull(), gates(approvedBy), rulesOf([]))).toEqual(NO_RULES);
  });
});

describe("required checks", () => {
  const ruled = rules({ checks: { required: [{ name: "build", app: null }, { name: "test", app: null }], strict: false } });
  const checks = (build: CheckEntry["state"], test: CheckEntry["state"] | null): CheckEntry[] => [
    { name: "build", state: build, url: null },
    ...(test ? [{ name: "test", state: test, url: null }] : []),
    { name: "lint", state: "failed" as const, url: null },
  ];

  it("block when one failed, one still runs, or one never reported, naming it", () => {
    expect(needsOf(pull(checks("failed", "passed")), gates(), ruled).blocks).toBe("Required check failed: build.");
    expect(needsOf(pull(checks("running", "passed")), gates(), ruled).blocks).toBe("Required check still running: build.");
    expect(needsOf(pull(checks("passed", null)), gates(), ruled).blocks).toBe("Required check has not reported: test.");
  });

  it("are met when every required one passed, whatever a check nobody requires did", () => {
    const needs = needsOf(pull(checks("passed", "passed")), gates(), ruled);
    expect(said(needs)).toEqual(["met: Required checks passed: build and test"]);
    expect(needs.blocks).toBeNull();
  });

  it("are the ones GitHub marks required where no ruleset names them", () => {
    const marked = gates({ checks: { list: [{ name: "build", state: "failed", required: true }, { name: "lint", state: "failed", required: false }], complete: true } });
    expect(needsOf(pull([]), marked, rulesOf([])).blocks).toBe("Required check failed: build.");
  });
});

describe("a required check GitHub ties to the App that has to report it", () => {
  const CI = 15368;
  const OTHER = 4242;
  const tied = rules({ checks: { required: [{ name: "build", app: CI }], strict: false } });
  const build = (app: number | undefined, state: CheckEntry["state"], id: number): CheckEntry => ({ id: `run:${id}`, name: "build", state, url: null, ...(app === undefined ? {} : { app }) });
  /** A commit status named build: GitHub never says which App gave one. */
  const status = (state: CheckEntry["state"], id: number): CheckEntry => ({ id: `status:${id}`, name: "build", state, url: null });

  it("counts only that App's check of the name: another App's failing one blocks nothing", () => {
    const needs = needsOf(pull([build(CI, "passed", 1), build(OTHER, "failed", 2)]), gates(), tied);
    expect(said(needs)).toEqual(["met: Required check passed: build"]);
    expect(needs.blocks).toBeNull();
    expect(needsOf(pull([build(CI, "running", 1), build(OTHER, "passed", 2)]), gates(), tied).blocks).toBe("Required check still running: build.");
  });

  it("has not reported while only another App's check of the name has", () => {
    expect(needsOf(pull([build(OTHER, "passed", 2)]), gates(), tied).blocks).toBe("Required check has not reported: build.");
  });

  it("goes by the very check runs GitHub marks required, and the App that reported each", () => {
    // No ruleset to read (classic branch protection): GitHub's own word on each check run.
    const marked = gates({
      checks: {
        list: [
          { id: "run:1", name: "build", state: "passed", required: true },
          { id: "run:2", name: "build", state: "failed", required: false },
        ],
        complete: true,
      },
    });
    const needs = needsOf(pull([build(CI, "passed", 1), build(OTHER, "failed", 2)]), marked, rulesOf([]));
    expect(needs.blocks).toBeNull();
    expect(said(needs)).toContain("met: Required check passed: build");
  });

  it("goes by name, as before, where the rule names no App: a commit status counts for it", () => {
    const anyApp = rules({ checks: { required: [{ name: "build", app: null }], strict: false } });
    expect(needsOf(pull([build(CI, "passed", 1), build(OTHER, "failed", 2)]), gates(), anyApp).blocks).toBe("Required check failed: build.");
    expect(said(needsOf(pull([status("passed", 4)]), gates(), anyApp))).toEqual(["met: Required check passed: build"]);
    expect(needsOf(pull([status("failed", 4)]), gates(), anyApp).blocks).toBe("Required check failed: build.");
  });

  describe("a report of the name whose App is not known (a commit status never names one)", () => {
    const NOT_KNOWN = "unknown: Required check build: not known if the right App reported it";

    it("alone, neither satisfies nor fails the check: it is not known, and holds nothing back", () => {
      for (const state of ["passed", "failed", "running"] as const) {
        const needs = needsOf(pull([status(state, 4)]), gates(), tied);
        expect(said(needs), state).toEqual([NOT_KNOWN]);
        expect(needs).toMatchObject({ rules: "some", blocks: null });
        // A check run GitHub gave no App for is not known the same way.
        expect(said(needsOf(pull([build(undefined, state, 3)]), gates(), tied)), state).toEqual([NOT_KNOWN]);
      }
    });

    it("beside the right App's failing or running one, gives way to it", () => {
      expect(needsOf(pull([status("passed", 4), build(CI, "failed", 1)]), gates(), tied).blocks).toBe("Required check failed: build.");
      expect(said(needsOf(pull([status("passed", 4), build(CI, "failed", 1)]), gates(), tied))).toEqual(["missing: Required check failed: build"]);
      expect(needsOf(pull([status("passed", 4), build(CI, "running", 1)]), gates(), tied).blocks).toBe("Required check still running: build.");
    });

    it("beside the right App's passing one, fails nothing", () => {
      const needs = needsOf(pull([status("failed", 4), build(CI, "passed", 1)]), gates(), tied);
      expect(said(needs)).toEqual(["met: Required check passed: build"]);
      expect(needs.blocks).toBeNull();
    });

    it("leaves the right App's alone as it is", () => {
      expect(said(needsOf(pull([build(CI, "passed", 1)]), gates(), tied))).toEqual(["met: Required check passed: build"]);
      expect(needsOf(pull([build(CI, "failed", 1)]), gates(), tied).blocks).toBe("Required check failed: build.");
      // Another App's beside one not known: still not known, never "not reported".
      expect(said(needsOf(pull([build(OTHER, "passed", 2), status("passed", 4)]), gates(), tied))).toEqual([NOT_KNOWN]);
    });

    it("leaves GitHub's own word on the merge to rule: a merge it blocks is blocked", () => {
      const blocked = needsOf(pull([status("passed", 4)]), gates({ mergeState: "blocked" }), tied);
      expect(said(blocked)).toEqual([NOT_KNOWN, "missing: GitHub blocks the merge for another rule of the branch: see it on GitHub"]);
      expect(blocked.blocks).toBe("GitHub blocks the merge for another rule of the branch: see it on GitHub.");
      // Several not known are named together, and one known to have failed is said beside them.
      const both = rules({ checks: { required: [{ name: "build", app: CI }, { name: "test", app: CI }, { name: "lint", app: CI }], strict: false } });
      const named = (name: string, state: CheckEntry["state"], id: number): CheckEntry => ({ id: `status:${id}`, name, state, url: null });
      const needs = needsOf(pull([status("passed", 4), named("test", "passed", 5), { ...named("lint", "failed", 6), id: "run:6", app: CI }]), gates(), both);
      expect(said(needs)).toEqual(["missing: Required check failed: lint", "unknown: Required checks build and test: not known if the right App reported them"]);
    });

    it("is read from GitHub's rollup too, where the check list does not have it", () => {
      const rolled = gates({ checks: { list: [{ name: "build", state: "passed", required: false }], complete: true } });
      expect(said(needsOf(pull([]), rolled, tied))).toEqual([NOT_KNOWN]);
    });
  });

  it("holds both where one ruleset asks for the name from any App and another from one App", () => {
    const both = rules({ checks: { required: [{ name: "build", app: null }, { name: "build", app: CI }], strict: false } });
    expect(needsOf(pull([build(CI, "passed", 1), build(OTHER, "failed", 2)]), gates(), both).blocks).toBe("Required check failed: build.");
    expect(said(needsOf(pull([build(CI, "passed", 1)]), gates(), both))).toEqual(["met: Required check passed: build"]);
  });
});

describe("up to date, conversations, merge method, merge queue", () => {
  it("says up to date with the base branch where the rules need it", () => {
    const strict = rules({ checks: { required: [], strict: true } });
    expect(said(needsOf(pull(), gates(), strict))).toEqual(["met: Up to date with main"]);
    expect(needsOf(pull(), gates({ mergeState: "behind" }), strict).blocks).toBe("Behind main: update the branch on GitHub.");
  });

  it("counts conversations not resolved where a ruleset needs them resolved", () => {
    const resolve = rules({}, { approvals: 0, threadsResolved: true });
    expect(needsOf(pull(), gates({ threads: { unresolved: 2, complete: true } }), resolve).blocks).toBe("2 conversations not resolved.");
    expect(said(needsOf(pull(), gates(), resolve))).toEqual(["met: Conversations resolved"]);
  });

  it("squashes where merge commits are not allowed, else rebases, and says so", () => {
    const squash = needsOf(pull(), gates({ methods: { merge: false, squash: true, rebase: true } }), rulesOf([]));
    expect(squash).toMatchObject({ method: "squash", blocks: null });
    expect(said(squash)).toEqual(["met: Merge commits are off: it is squashed into one commit"]);
    const rebase = needsOf(pull(), gates({ methods: { merge: true, squash: false, rebase: true } }), rules({ linear: true }));
    expect(rebase).toMatchObject({ method: "rebase", blocks: null });
    const ruled = needsOf(pull(), gates(), rules({}, { approvals: 0, methods: ["squash"] }));
    expect(ruled.method).toBe("squash");
    expect(needsOf(pull(), gates({ methods: { merge: false, squash: false, rebase: true } }), rules({}, { approvals: 0, methods: ["squash"] })).blocks).toBe(
      "GitHub allows no way to merge it here: merge it on GitHub.",
    );
  });

  it("leaves a branch with a merge queue to GitHub", () => {
    expect(needsOf(pull(), gates({ queue: true }), rulesOf([])).blocks).toBe("It merges through GitHub's merge queue: merge it on GitHub.");
    expect(needsOf(pull(), gates(), rules({ queue: true })).blocks).toBe("It merges through GitHub's merge queue: merge it on GitHub.");
  });
});

describe("a part GitHub refused", () => {
  it("is not known, holds nothing back, and loses nothing else", () => {
    const one = rules({ checks: { required: [{ name: "build", app: null }], strict: true } }, { approvals: 1, threadsResolved: true });
    const refused = gates({ reviewDecision: undefined, reviews: null, asked: null, threads: null, mergeState: null, refused: ["decision: refused"] });
    const needs = needsOf(pull([{ name: "build", state: "passed", url: null }]), refused, one);
    expect(said(needs)).toEqual([
      "unknown: Approvals: not known just now",
      "met: Required check passed: build",
      "unknown: Up to date with main: not known just now",
      "unknown: Conversations: not known just now",
    ]);
    expect(needs.blocks).toBeNull();
  });

  it("still blocks for what is known", () => {
    const refused = gates({ reviewDecision: undefined, reviews: null, refused: ["reviews: refused"] });
    const needs = needsOf(pull([{ name: "build", state: "failed", url: null }]), refused, rules({ checks: { required: [{ name: "build", app: null }], strict: false } }));
    expect(needs.blocks).toBe("Required check failed: build.");
  });

  it("whole, leaves the reviews not known rather than missing", () => {
    expect(needsOf(pull(), null, rules({}, { approvals: 1 })).blocks).toBeNull();
  });
});

describe("the rules of a branch", () => {
  it("are every active ruleset's together, the strictest of each", () => {
    expect(
      rulesOf([
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 1,
            dismiss_stale_reviews_on_push: true,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: false,
            allowed_merge_methods: ["merge", "squash"],
          },
        },
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 2,
            dismiss_stale_reviews_on_push: false,
            require_code_owner_review: true,
            require_last_push_approval: false,
            required_review_thread_resolution: true,
            allowed_merge_methods: ["squash", "rebase"],
          },
        },
        { type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }], strict_required_status_checks_policy: false } },
        { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: 15368 }], strict_required_status_checks_policy: true } },
        { type: "required_linear_history" },
        { type: "deletion" },
        { type: "required_signatures" },
      ]),
    ).toEqual({
      pull: { approvals: 2, staleDismissed: true, codeOwners: true, lastPush: false, threadsResolved: true, methods: ["squash"] },
      checks: { required: [{ name: "build", app: null }, { name: "test", app: 15368 }], strict: true },
      linear: true,
      queue: false,
      other: ["required_signatures"],
    });
  });

  it("keep each required check with the App a rule ties it to, once, and a name asked of any App apart", () => {
    const checks = (list: unknown[]) => ({ type: "required_status_checks", parameters: { required_status_checks: list } });
    expect(
      rulesOf([
        checks([{ context: "build", integration_id: 15368 }, { context: "build" }]),
        checks([{ context: "build", integration_id: 15368 }, { context: "test", integration_id: "not a number" }, { context: "" }]),
      ])?.checks,
    ).toEqual({
      required: [
        { name: "build", app: 15368 },
        { name: "build", app: null },
        { name: "test", app: null },
      ],
      strict: false,
    });
  });
});
