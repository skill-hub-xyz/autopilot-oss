/**
 * Made-up data: Feature detail's Merge conflicts. ENG-902's pull request conflicts with main.
 * Merge fixes it, waits on the fix's checks and then merges, so each step the card draws can be
 * seen. Nothing here reaches a server. Each other state shows with `?sample=` in the address:
 * - `no-merge`: the page offers no merge (checks still run), and the card has Fix conflicts;
 * - `fixing`: a fix asked for alone is at work for a minute, Merge on offer (Merge when fixed);
 * - `fix-failed`: a fix asked for alone failed;
 * - `merge-stopped`: the merge after a fix stopped;
 * - `checks-failed`: no conflict, a check failed (Merge anyway).
 */
import { CONFLICTS_CLAUDE, currentClaudeModel } from "@autopilot/core/screens";
import type {
  ConflictFix,
  ConflictResult,
  ConflictWord,
  FeatureConflicts,
  FeatureDetail,
  FeatureRepoRow,
  FixConflictsAnswer,
  PullConflict,
} from "../api/types";

/** The sample ticket whose pull request conflicts. */
export const CONFLICTED = "ENG-902";
/** How long a fix asked for alone stays at work with `?sample=fixing`: long enough to press Merge meanwhile. */
const FIXING_MS = 60_000;
/** How long the sample's fix takes, and then the checks on its commit: long enough for the page to show each step. */
const FIX_MS = 12_000;
const CHECKS_MS = 12_000;

const iso = (ms: number) => new Date(ms).toISOString();

interface Started {
  at: number;
  /** How long the fix takes. */
  fixMs: number;
  merge: boolean;
  model: ConflictFix["model"];
  effort: ConflictFix["effort"];
}

/** The fix asked for in this page's life, by ticket. */
const started = new Map<string, Started>();

const RESULT: Omit<ConflictResult, "headSha" | "at"> = {
  base: "main",
  baseSha: "4f".repeat(20),
  summary:
    "main moved the audit log's query into a store of its own, and the pull request added paging to the old query. The paging now lives in the store: the route passes the cursor and the page size, and the store applies them.",
  files: [
    { path: "src/audit/routes.ts", conflicted: true, note: "Calls the store with the cursor and the page size, in place of the query it built itself." },
    { path: "src/audit/query.ts", conflicted: true, note: "Deleted on main. Its paging moved to the store.", took: "removed" },
    { path: "src/audit/store.ts", conflicted: false, note: "Takes a cursor and a page size, and returns the next cursor." },
  ],
  checks: [
    { command: "pnpm build", outcome: "passed", note: "" },
    { command: "pnpm test src/audit", outcome: "passed", note: "18 tests." },
    { command: "pnpm test:e2e", outcome: "not_run", note: "It needs the staging database." },
  ],
};

/** With `?sample=fixing`, a fix asked for alone is at work as the page opens. */
function seed(key: string, now: number, scenario: string | null): void {
  if (key === CONFLICTED && scenario === "fixing" && !started.has(key)) {
    started.set(key, { at: now, fixMs: FIXING_MS, merge: false, ...CONFLICTS_CLAUDE });
  }
}

/** What the sample's fix did, as the card shows it. */
const fixedResult = (at: number): ConflictResult => ({ ...RESULT, headSha: "9c".repeat(20), at: iso(at) });

function entryOf(detail: FeatureDetail, row: FeatureRepoRow, now: number, scenario: string | null): PullConflict {
  const pull = row.pull!;
  const base: PullConflict = {
    repo: row.repo,
    pull: { repo: pull.repo, number: pull.number, url: pull.url, state: pull.state },
    headSha: pull.headSha,
    base: "main",
    conflicting: false,
    blocked: null,
    fix: null,
  };
  // In `auto-merge` and `auto-record` it has none: it is the ticket Merge automatically leaves for a person.
  if (detail.key !== CONFLICTED || scenario === "checks-failed" || scenario === "auto-merge" || scenario === "auto-record") return base;
  seed(detail.key, now, scenario);
  const asked = started.get(detail.key);
  if (pull.state !== "open" && asked === undefined) return base;
  if (asked === undefined) {
    const before = now - 20 * 60_000;
    const failed: ConflictFix = {
      state: "failed",
      by: "sample-approver",
      model: "claude-sonnet-5-5",
      effort: "high",
      startedAt: iso(before),
      endedAt: iso(before + 6 * 60_000),
      log: "agent-0123abcd",
      fromSha: pull.headSha,
      result: null,
      error: "Claude could not put the two sides together, so nothing was pushed. Both sides rewrite how the audit log pages.",
      merge: null,
    };
    if (scenario === "fix-failed") return { ...base, conflicting: true, fix: failed };
    if (scenario === "merge-stopped") {
      const stopped: ConflictFix = {
        ...failed,
        state: "fixed",
        error: null,
        result: fixedResult(before + 6 * 60_000),
        merge: { state: "stopped", note: "A check the fix ran did not pass (pnpm test src/audit). Look at the fix, then press Merge.", at: iso(before + 9 * 60_000) },
      };
      return { ...base, conflicting: false, fix: stopped };
    }
    return { ...base, conflicting: true };
  }
  const fix: ConflictFix = {
    state: "fixing",
    by: "sample-approver",
    model: asked.model,
    effort: asked.effort,
    startedAt: iso(asked.at),
    endedAt: null,
    log: null,
    fromSha: pull.headSha,
    result: null,
    error: null,
    merge: asked.merge ? { state: "waiting", note: "Autopilot merges once the conflicts are fixed.", at: null } : null,
  };
  if (now - asked.at < asked.fixMs) return { ...base, conflicting: true, fix };
  const fixedAt = asked.at + asked.fixMs;
  const fixed: ConflictFix = { ...fix, state: "fixed", endedAt: iso(fixedAt), log: "agent-0123abcd", result: fixedResult(fixedAt) };
  // As right after the push: whether the new commit conflicts is not worked out yet.
  if (!asked.merge) return { ...base, conflicting: null, fix: fixed };
  if (now - fixedAt < CHECKS_MS) {
    const note = `${row.repo} #${pull.number}, on the fix's commit: Checks are still running: build.`;
    return { ...base, conflicting: null, fix: { ...fixed, merge: { state: "waiting", note, at: null } } };
  }
  return {
    ...base,
    pull: { ...base.pull, state: "merged" },
    conflicting: null,
    fix: { ...fixed, merge: { state: "merged", note: null, at: iso(fixedAt + CHECKS_MS) } },
  };
}

/** Whether the sample's merge after a fix has happened for the ticket: its pull request shows merged from then on. */
export function sampleMergedAfterFix(key: string, now: number): boolean {
  const asked = started.get(key);
  return key === CONFLICTED && asked !== undefined && asked.merge && now - asked.at >= asked.fixMs + CHECKS_MS;
}

/** The ticket's word while a fix of its conflicts goes, as the server gives it: the ticket is an agent's work then. Null otherwise. */
export function sampleFixWord(key: string, now: number, scenario: string | null): ConflictWord | null {
  seed(key, now, scenario);
  const asked = started.get(key);
  if (key !== CONFLICTED || asked === undefined) return null;
  if (now - asked.at < asked.fixMs) {
    return { state: "fixing", repo: "example-org/backend", number: 31, line: "Fixing merge conflicts in #31", at: iso(asked.at) };
  }
  if (asked.merge && now - asked.at < asked.fixMs + CHECKS_MS) {
    return { state: "merging", repo: "example-org/backend", number: 31, line: "Merging #31 once its checks pass", at: iso(asked.at + asked.fixMs) };
  }
  return null;
}

/** GET /api/features/:key/conflicts for a sample ticket. */
export function sampleConflicts(detail: FeatureDetail, now: number, scenario: string | null = null): FeatureConflicts {
  const pulls = detail.repos.filter((row) => row.pull !== null).map((row) => entryOf(detail, row, now, scenario));
  return { key: detail.key, pulls, canFix: true, generatedAt: iso(now) };
}

/** As the server takes a fix's pick: the default for what it leaves out, an earlier model as the one that took its place. */
const pickOf = (body: unknown): Pick<Started, "model" | "effort"> => {
  const asked = typeof body === "object" && body !== null ? (body as { model?: unknown; effort?: unknown }) : {};
  return {
    model: currentClaudeModel(asked.model) ?? CONFLICTS_CLAUDE.model,
    effort: typeof asked.effort === "string" ? (asked.effort as Started["effort"]) : CONFLICTS_CLAUDE.effort,
  };
};

/** POST /api/features/:key/conflicts for a sample ticket: the fix alone. Null when it has no such pull request. */
export function sampleFix(detail: FeatureDetail, body: unknown, now: number, scenario: string | null = null): FixConflictsAnswer | null {
  const asked = typeof body === "object" && body !== null ? (body as { repo?: unknown; number?: unknown }) : {};
  const row = detail.repos.find((each) => each.pull !== null && each.pull.repo === asked.repo && each.pull.number === asked.number);
  if (!row) return null;
  const entry = entryOf(detail, row, now, scenario);
  if (entry.conflicting !== true) return { ...entry, refused: "It has no conflicts with its base branch." };
  if (entry.fix === null || entry.fix.state === "failed") started.set(detail.key, { at: now, fixMs: FIX_MS, merge: false, ...pickOf(body) });
  return { ...entryOf(detail, row, now, scenario), refused: null };
}

/**
 * A Merge press on a sample ticket: the pull requests whose conflicts are fixed first. Empty
 * when none conflicts, and the merge goes on as it always did.
 */
export function sampleMergeFix(detail: FeatureDetail, body: unknown, now: number, scenario: string | null = null): { repo: string; number: number }[] {
  const pulls = sampleConflicts(detail, now, scenario).pulls;
  // A merge that stopped after its fix: Try again fixes it again, then merges.
  const conflicting = pulls.filter((pull) => pull.conflicting === true || pull.fix?.merge?.state === "stopped");
  if (conflicting.length === 0) return [];
  const was = started.get(detail.key);
  // A fix at work is joined, on its own model: the merge follows it.
  started.set(
    detail.key,
    was !== undefined && now - was.at < was.fixMs ? { ...was, merge: true } : { at: now, fixMs: FIX_MS, merge: true, ...pickOf(body) },
  );
  return conflicting.map((pull) => ({ repo: pull.pull.repo, number: pull.pull.number }));
}
