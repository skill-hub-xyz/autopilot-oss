/**
 * A reviewer's answer, its findings, and what became of each: the contract between a library
 * skill's rubric (`skills/<name>/reviewers/*.md`), the worker that runs the review, the author
 * that answers the findings, the pull request that lists them, and the pages that show them.
 * docs/design/README.md, "Skills: the library, roles and reviews", says how they are used.
 *
 * A rubric ends by asking for exactly one block, the last thing in the answer:
 *
 *   <autopilot-review>
 *   {"verdict": "approve" | "request_changes", "findings": [ReviewFinding, …]}
 *   </autopilot-review>
 *
 * readReviewAnswer takes it strictly: anything it cannot read is "no verdict", as a review
 * without its verdict line is today, and never a pass.
 *
 * Browser-safe.
 */

import { bucketKeyPartWithin } from "./bucket";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/* ------------------------------------------------------------------ the block */

export const REVIEW_BLOCK_OPEN = "<autopilot-review>";
export const REVIEW_BLOCK_CLOSE = "</autopilot-review>";

/**
 * How bad a finding is, the worst first. What each means is written in the rubrics, and what the
 * run does with it in the design: critical and high go back to the author; medium and low are
 * listed for the person.
 */
export const FINDING_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const SEVERITY_NAMES: Readonly<Record<FindingSeverity, string>> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
};

/** The severities that go back to the author, and that Merge's confirm counts while they are open. */
export const isSevere = (severity: FindingSeverity): boolean => severity === "critical" || severity === "high";

/** The five dimensions of a review. */
export const FINDING_DIMENSIONS = ["security", "architecture", "bugs", "business_flow", "delivery"] as const;
export type FindingDimension = (typeof FINDING_DIMENSIONS)[number];

export const DIMENSION_NAMES: Readonly<Record<FindingDimension, string>> = {
  security: "Security",
  architecture: "Architecture",
  bugs: "Bugs",
  business_flow: "Business flow",
  delivery: "Delivery",
};

/** "approve" or "request_changes" as the block says it; "none" when there is no block to read. */
export type ReviewVerdictSaid = "approve" | "request_changes" | "none";

/** Codex's word on a pull request, as Autopilot keeps it: the last review's verdict, or that none ran. */
export type CodexWordVerdict = ReviewVerdictSaid | "did_not_run";

export const CODEX_WORD_VERDICTS: readonly CodexWordVerdict[] = ["approve", "request_changes", "none", "did_not_run"];

/** One finding, as the reviewer wrote it. */
export interface ReviewFinding {
  severity: FindingSeverity;
  dimension: FindingDimension;
  title: string;
  /** `path:line`, `path`, or a plan's step. May be empty. */
  place: string;
  why: string;
  fix: string;
  /** In a review after a round of fixes: the id of the earlier finding this one still is. */
  same?: string;
}

/** The most of each, in characters, and the most findings one answer is taken with. */
export const FINDING_LIMITS = {
  answer: 50_000,
  block: 40_000,
  findings: 30,
  title: 160,
  place: 200,
  why: 1_000,
  fix: 1_000,
  prose: 3_000,
  reason: 300,
} as const;

/** A finding's id, given by Autopilot in the order findings come, across the run's reviews: F1, F2, … */
export const REVIEW_FINDING_ID = /^F[1-9]\d{0,3}$/;

export interface ReviewAnswer {
  /**
   * What the reviewer decided. "approve" with a critical or high finding is read as
   * "request_changes": the run goes by the findings, not by the word.
   */
  verdict: ReviewVerdictSaid;
  findings: ReviewFinding[];
  /** Findings past FINDING_LIMITS.findings, left out. */
  more: number;
  /** What the reviewer wrote before the block, trimmed and cut. All of it when there is no block. */
  prose: string;
  /** With "none": why the answer could not be read, in a few words for the run's page. */
  unread?: string;
}

const cut = (text: string, max: number): string => {
  const clean = text.replace(/\r\n?/g, "\n").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

const oneLine = (text: string, max: number): string => cut(text.replace(/\s+/g, " "), max);

const among = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

const none = (text: string, unread: string): ReviewAnswer => ({
  verdict: "none",
  findings: [],
  more: 0,
  prose: cut(text, FINDING_LIMITS.prose),
  unread,
});

/** One finding of a block, or null when it is not one. Texts too long are cut; a wrong kind of value is no finding. */
function readFinding(value: unknown): ReviewFinding | null {
  if (!isRecord(value)) return null;
  const { severity, dimension, title, place, why, fix, same } = value;
  if (!among(FINDING_SEVERITIES, severity) || !among(FINDING_DIMENSIONS, dimension)) return null;
  if (typeof title !== "string" || title.trim() === "") return null;
  if (place !== undefined && typeof place !== "string") return null;
  if (why !== undefined && typeof why !== "string") return null;
  if (fix !== undefined && typeof fix !== "string") return null;
  if (same !== undefined && (typeof same !== "string" || !REVIEW_FINDING_ID.test(same))) return null;
  return {
    severity,
    dimension,
    title: oneLine(title, FINDING_LIMITS.title),
    place: oneLine(place ?? "", FINDING_LIMITS.place),
    why: cut(why ?? "", FINDING_LIMITS.why),
    fix: cut(fix ?? "", FINDING_LIMITS.fix),
    ...(same === undefined ? {} : { same }),
  };
}

/**
 * A reviewer's answer, read strictly. Only a block that ends the answer counts: one earlier may
 * be quoted from what the reviewer read (the ticket, the diff), and is not its answer. The block
 * must hold JSON with a known verdict and a list of findings, each well formed. Anything else is
 * "no verdict", with what the reviewer wrote kept as prose.
 */
export function readReviewAnswer(text: string): ReviewAnswer {
  if (text.length > FINDING_LIMITS.answer) return none(text.slice(0, FINDING_LIMITS.prose), "the answer is too long");
  const trimmed = text.replace(/\r\n?/g, "\n").trimEnd();
  if (!trimmed.endsWith(REVIEW_BLOCK_CLOSE)) return none(trimmed, "the answer does not end with its block");
  const open = trimmed.lastIndexOf(REVIEW_BLOCK_OPEN);
  if (open === -1) return none(trimmed, "the block has no start");
  const inner = trimmed.slice(open + REVIEW_BLOCK_OPEN.length, trimmed.length - REVIEW_BLOCK_CLOSE.length);
  const prose = trimmed.slice(0, open);
  if (inner.length > FINDING_LIMITS.block) return none(prose, "the block is too long");
  let value: unknown;
  try {
    value = JSON.parse(inner);
  } catch {
    return none(prose, "the block is not JSON");
  }
  if (!isRecord(value) || !among(["approve", "request_changes"] as const, value.verdict)) return none(prose, "the block has no verdict");
  if (!Array.isArray(value.findings)) return none(prose, "the block has no list of findings");
  const findings: ReviewFinding[] = [];
  for (const entry of value.findings.slice(0, FINDING_LIMITS.findings)) {
    const finding = readFinding(entry);
    if (finding === null) return none(prose, "a finding cannot be read");
    findings.push(finding);
  }
  const severe = findings.some((finding) => isSevere(finding.severity));
  return {
    verdict: severe ? "request_changes" : value.verdict,
    findings,
    more: Math.max(0, value.findings.length - FINDING_LIMITS.findings),
    prose: cut(prose, FINDING_LIMITS.prose),
  };
}

/** A finding with the id Autopilot gave it, and the review it came from. */
export interface NumberedFinding extends ReviewFinding {
  id: string;
  /** Which review of its kind, from 1. */
  round: number;
}

/**
 * The findings of one review, numbered on from `after` (the last number given in the run so far).
 * Given `shown`, the earlier findings the reviewer was shown, a `same` stands only when it names
 * one of them that no finding before it in this review already named: any other is dropped, and
 * its finding stands as its own.
 */
export function numberFindings(
  findings: readonly ReviewFinding[],
  round: number,
  after: number,
  shown?: readonly Pick<NumberedFinding, "id">[],
): NumberedFinding[] {
  const open = new Set(shown?.map((finding) => finding.id));
  return findings.map((finding, i) => {
    const numbered: NumberedFinding = { ...finding, id: `F${after + i + 1}`, round };
    if (shown === undefined || finding.same === undefined) return numbered;
    if (open.delete(finding.same)) return numbered;
    delete numbered.same;
    return numbered;
  });
}

/**
 * A finding as the author is given it, and as a person reads it in plain text:
 *
 *   F2 · High · Bugs · src/orders/cancel.ts:42
 *   The refund is sent twice when the request is retried
 *   Why: …
 *   Suggested fix: …
 */
export function findingText(finding: NumberedFinding): string {
  const head = [finding.id, SEVERITY_NAMES[finding.severity], DIMENSION_NAMES[finding.dimension], finding.place].filter((part) => part !== "").join(" · ");
  return [head, finding.title, ...(finding.why ? [`Why: ${finding.why}`] : []), ...(finding.fix ? [`Suggested fix: ${finding.fix}`] : [])].join("\n");
}

/* ------------------------------------------------------------------ the author's answers */

/** How the author answered a finding sent back to it. */
export interface AuthorAnswer {
  id: string;
  outcome: "fixed" | "argued";
  /** Why it argued, or how it fixed it, in a line or two. Required when it argued. */
  reason: string;
}

/**
 * The author's answers to the findings it was sent, as its report gives them: each by an id it
 * was sent, once. An answer that cannot be read is left out, and its finding counts as not
 * answered.
 */
export function readAuthorAnswers(value: unknown, sent: readonly string[]): AuthorAnswer[] {
  if (!Array.isArray(value)) return [];
  const answers: AuthorAnswer[] = [];
  for (const entry of value.slice(0, FINDING_LIMITS.findings * 3)) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !sent.includes(entry.id)) continue;
    if (answers.some((answer) => answer.id === entry.id)) continue;
    if (entry.outcome !== "fixed" && entry.outcome !== "argued") continue;
    const reason = typeof entry.reason === "string" ? oneLine(entry.reason, FINDING_LIMITS.reason) : "";
    if (entry.outcome === "argued" && reason === "") continue;
    answers.push({ id: entry.id, outcome: entry.outcome, reason });
  }
  return answers;
}

/* ------------------------------------------------------------------ what became of each */

/** What became of a finding: fixed, argued with a reason, or left as it is. */
export type FindingOutcome = "fixed" | "argued" | "left";

export const OUTCOME_NAMES: Readonly<Record<FindingOutcome, string>> = { fixed: "Fixed", argued: "Argued", left: "Left" };

export interface SettledFinding extends NumberedFinding {
  outcome: FindingOutcome;
  /** For "argued": the author's reason. For "left": why, when there is more to say than its severity. */
  reason?: string;
  /** The author answered it, and no review after could check: the review did not run. */
  unchecked?: true;
}

/** One code review of a run, in order: whether it ran, and its findings, numbered. */
export interface ReviewRound {
  ran: boolean;
  findings: NumberedFinding[];
}

/**
 * What became of every finding of a run's reviews, one row per finding, in the order they came.
 * `answers[i]` are the author's answers to round i's findings (empty when it was not asked).
 * A finding a later review reports again (`same`) is the same row: its last report decides.
 * - Medium and low: left. They are the person's to weigh.
 * - Critical and high, not answered: left.
 * - Answered, and the next review reports it again: left, with what the author said.
 * - Answered, and the next review does not: as the author said (fixed, or argued).
 * - Answered, and no review came after, or it did not run: as the author said, unchecked.
 */
export function settleFindings(rounds: readonly ReviewRound[], answers: readonly (readonly AuthorAnswer[])[]): SettledFinding[] {
  // A repeat counts only when it names a finding of the review just before (the reviewer was
  // shown those), and only the first to name it: any other stands as a finding of its own.
  const repeatOf = new Map<string, NumberedFinding>();
  const repeats = new Set<NumberedFinding>();
  rounds.forEach((round, i) => {
    const before = new Set(rounds[i - 1]?.findings.map((finding) => finding.id));
    for (const finding of round.findings) {
      if (finding.same === undefined || !before.has(finding.same) || repeatOf.has(finding.same)) continue;
      repeatOf.set(finding.same, finding);
      repeats.add(finding);
    }
  });
  const settled: SettledFinding[] = [];
  rounds.forEach((round) => {
    for (const root of round.findings) {
      if (repeats.has(root)) continue;
      // The chain of reports of this one finding: the last decides.
      let last = root;
      for (let next = repeatOf.get(last.id); next !== undefined; next = repeatOf.get(last.id)) last = next;
      const shown: NumberedFinding = { ...last, id: root.id, round: root.round };
      delete shown.same;
      if (!isSevere(last.severity)) {
        settled.push({ ...shown, outcome: "left" });
        continue;
      }
      const answer = answers[last.round - 1]?.find((said) => said.id === last.id);
      if (answer === undefined) {
        const again = last !== root ? { reason: "The review found it again after the author answered it." } : {};
        settled.push({ ...shown, outcome: "left", ...again });
        continue;
      }
      const after = rounds[last.round];
      if (after === undefined || !after.ran) {
        settled.push({ ...shown, outcome: answer.outcome, ...(answer.reason ? { reason: answer.reason } : {}), unchecked: true });
        continue;
      }
      // The next review did not report it again: it is no longer there.
      settled.push({ ...shown, outcome: answer.outcome, ...(answer.reason ? { reason: answer.reason } : {}) });
    }
  });
  return settled;
}

/** The critical and high findings still open: what Merge's confirm counts. */
export const openSevere = (findings: readonly Pick<SettledFinding, "severity" | "outcome">[]): number =>
  findings.filter((finding) => isSevere(finding.severity) && finding.outcome === "left").length;

/** The line Merge's confirm adds while critical or high findings are open. Null when none is. */
export function openFindingsLine(open: number): string | null {
  if (open <= 0) return null;
  return open === 1
    ? "1 critical or high finding from the code review is still open."
    : `${open} critical or high findings from the code review are still open.`;
}

/** What became of a finding, as the table and the cards say it. */
export function outcomeText(finding: Pick<SettledFinding, "outcome" | "reason" | "unchecked">): string {
  const base = OUTCOME_NAMES[finding.outcome];
  const said = finding.reason ? `${base}: ${finding.reason}` : base;
  return finding.unchecked ? `${said} (not checked again: the next review did not run)` : said;
}

/** Text from an agent or a reviewer, safe in a markdown table cell: one line, no pipe, no mention, no comment. */
const cell = (text: string, max: number): string =>
  oneLine(text, max)
    .replace(/\|/g, "\\|")
    .replace(/@(?=[A-Za-z0-9])/g, "@​")
    .replace(/<!--/g, "<​!--")
    .replace(/-->/g, "--​>")
    .replace(/`/g, "'");

/**
 * The findings as the pull request lists them: one row per finding, the worst first, then in the
 * order they came. With none, a sentence that says so.
 */
export function findingsTable(findings: readonly SettledFinding[]): string {
  if (findings.length === 0) return "The review found nothing to report.";
  const order = (finding: SettledFinding) => FINDING_SEVERITIES.indexOf(finding.severity);
  const rows = [...findings]
    .map((finding, i) => ({ finding, i }))
    .sort((a, b) => order(a.finding) - order(b.finding) || a.i - b.i)
    .map(({ finding }) =>
      [
        finding.id,
        SEVERITY_NAMES[finding.severity],
        DIMENSION_NAMES[finding.dimension],
        finding.place ? `\`${cell(finding.place, FINDING_LIMITS.place)}\`` : "",
        cell(finding.title, FINDING_LIMITS.title),
        cell(outcomeText(finding), FINDING_LIMITS.reason + 80),
      ].join(" | "),
    )
    .map((row) => `| ${row} |`);
  return ["| # | Severity | Area | Where | Finding | What became of it |", "| --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}

/* ------------------------------------------------------------------ what the pages show */

/** A finding as a page shows it: its row, without the reviewer's long texts. */
export interface ShownFinding {
  id: string;
  severity: FindingSeverity;
  dimension: FindingDimension;
  title: string;
  place: string;
  /** Left out while the run has not settled it. */
  outcome?: FindingOutcome;
  reason?: string;
  unchecked?: true;
}

export const shownFinding = (finding: NumberedFinding & Partial<Pick<SettledFinding, "outcome" | "reason" | "unchecked">>): ShownFinding => ({
  id: finding.id,
  severity: finding.severity,
  dimension: finding.dimension,
  title: finding.title,
  place: finding.place,
  ...(finding.outcome === undefined ? {} : { outcome: finding.outcome }),
  ...(finding.reason === undefined ? {} : { reason: finding.reason }),
  ...(finding.unchecked ? { unchecked: true as const } : {}),
});

/** A ShownFinding, when the value is one. Null otherwise. */
export function readShownFinding(value: unknown, limits: { title: number; place: number; reason: number } = FINDING_LIMITS): ShownFinding | null {
  if (!isRecord(value)) return null;
  const { id, severity, dimension, title, place, outcome, reason, unchecked } = value;
  if (typeof id !== "string" || !REVIEW_FINDING_ID.test(id)) return null;
  if (!among(FINDING_SEVERITIES, severity) || !among(FINDING_DIMENSIONS, dimension)) return null;
  if (typeof title !== "string" || title === "" || title.length > limits.title) return null;
  if (typeof place !== "string" || place.length > limits.place) return null;
  if (outcome !== undefined && !among(["fixed", "argued", "left"] as const, outcome)) return null;
  if (reason !== undefined && (typeof reason !== "string" || reason.length > limits.reason)) return null;
  if (unchecked !== undefined && unchecked !== true) return null;
  return {
    id,
    severity,
    dimension,
    title,
    place,
    ...(outcome === undefined ? {} : { outcome }),
    ...(reason === undefined ? {} : { reason }),
    ...(unchecked ? { unchecked: true as const } : {}),
  };
}

/**
 * Where a pull request's code review is kept for its ticket's page: the newest run's that
 * reviewed it, written over by the next (the worker's POST /runs/review).
 */
export const pullReviewKey = (repo: { owner: string; name: string }, pull: number): string =>
  `config/skills/reviews/${bucketKeyPartWithin(repo.owner, 60)}/${bucketKeyPartWithin(repo.name, 80)}/${pull}.json`;

/** What is kept of a pull request's code review. */
export interface KeptPullReview {
  v: 1;
  /** owner/name */
  repo: string;
  pull: number;
  runId: string;
  /** The commit the last review read. */
  sha: string;
  /** ISO 8601: when the run settled it. */
  at: string;
  /** The reviewer as people say it: "Codex · High effort" (bindingName). */
  by: string;
  /** The library skill whose rubric it used. */
  rubric: string;
  /** How many reviews ran, from 0 to 3. */
  rounds: number;
  /** Null when at least one review ran; otherwise why none did, in a sentence. */
  didNotRun: string | null;
  findings: SettledFinding[];
  /**
   * The last review's verdict, as the mark of the run's comment on the pull request says it, of
   * the commit `sha`; "did_not_run" when none ran. The API keeps it as Codex's word on the pull
   * request (auto-merge.ts). Left out by a worker from before: then no word is kept.
   */
  verdict?: CodexWordVerdict;
}

/** The most findings kept for a pull request: three reviews' worth. */
export const MAX_KEPT_FINDINGS = FINDING_LIMITS.findings * 3;

const RUN_ID = /^[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const REPO_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

/** A kept review, when it is one. Null otherwise: the page shows none. */
export function readKeptPullReview(value: unknown): KeptPullReview | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const { repo, pull, runId, sha, at, by, rubric, rounds, didNotRun, findings, verdict } = value;
  if (verdict !== undefined && !CODEX_WORD_VERDICTS.includes(verdict as CodexWordVerdict)) return null;
  if (typeof repo !== "string" || !REPO_NAME.test(repo)) return null;
  if (typeof pull !== "number" || !Number.isInteger(pull) || pull < 1) return null;
  if (typeof runId !== "string" || !RUN_ID.test(runId) || typeof sha !== "string" || !SHA.test(sha)) return null;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  if (typeof by !== "string" || by === "" || by.length > 80 || typeof rubric !== "string" || !/^ap-[a-z0-9-]{1,40}$/.test(rubric)) return null;
  if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 0 || rounds > 3) return null;
  if (didNotRun !== null && (typeof didNotRun !== "string" || didNotRun.length > 500)) return null;
  if (!Array.isArray(findings) || findings.length > MAX_KEPT_FINDINGS) return null;
  const read: SettledFinding[] = [];
  for (const entry of findings) {
    const shown = readShownFinding(entry);
    if (shown === null || shown.outcome === undefined || !isRecord(entry)) return null;
    const { round, why, fix } = entry;
    if (typeof round !== "number" || !Number.isInteger(round) || round < 1 || round > 3) return null;
    if (typeof why !== "string" || why.length > FINDING_LIMITS.why || typeof fix !== "string" || fix.length > FINDING_LIMITS.fix) return null;
    read.push({ ...shown, outcome: shown.outcome, round, why, fix });
  }
  return { v: 1, repo, pull, runId, sha, at, by, rubric, rounds, didNotRun, findings: read, ...(verdict === undefined ? {} : { verdict: verdict as CodexWordVerdict }) };
}

/** A pull request's code review on its ticket's page (FeatureRepoRow.evidence.findings). */
export interface PullFindings {
  by: string;
  rubric: string;
  rounds: number;
  didNotRun: string | null;
  findings: ShownFinding[];
  /** The critical and high findings still open (openSevere). */
  open: number;
  /** ISO 8601 */
  at: string;
  /** The commit the last review read. The page says when the pull request has moved on since. */
  sha: string;
  /**
   * The run whose review this is (KeptPullReview.runId). Each run numbers its findings from F1, so
   * a request for changes names it beside the ids it ticks (RequestedFindings.review). Left out
   * by an older API.
   */
  review?: string;
  /**
   * How many characters each open finding takes in a request for changes, by id (requestedSizes):
   * the page says before the press how many of those ticked do not fit. Left out by an older API.
   */
  sizes?: Record<string, number>;
}

export const pullFindingsOf = (kept: KeptPullReview): PullFindings => ({
  by: kept.by,
  rubric: kept.rubric,
  rounds: kept.rounds,
  didNotRun: kept.didNotRun,
  findings: kept.findings.map(shownFinding),
  open: openSevere(kept.findings),
  at: kept.at,
  sha: kept.sha,
  review: kept.runId,
  sizes: requestedSizes(kept.findings),
});

/* ------------------------------------------------------------------ sent back with Request changes */

/**
 * A finding a person may send back with the ticket page's Request changes: one the review left
 * open, as Merge's confirm counts them (fixed and argued ones were settled by the run).
 */
export const isOpenFinding = (finding: Pick<ShownFinding, "outcome">): boolean => finding.outcome === "left";

/** Ticked to begin with: critical and high, the product's own rule for what goes back to the author. */
export const tickedAtFirst = (finding: Pick<ShownFinding, "severity">): boolean => isSevere(finding.severity);

/** The findings of one pull request a person ticked, by their ids: what the browser sends. */
export interface RequestedFindings {
  /** owner/name */
  repo: string;
  pull: number;
  /**
   * The run whose review the page read the ids from (PullFindings.review): the same id in another
   * run's review is another finding. A page from before pages named it sends none, and the
   * server reads that as a review that changed since.
   */
  review?: string;
  ids: string[];
}

/** The most pull requests, and findings of each, one request names. */
export const REQUESTED_FINDINGS_LIMITS = { pulls: 10, ids: MAX_KEPT_FINDINGS } as const;

/** RequestedFindings[], when the value is that: well formed, each pull request once, each id once. Null otherwise. */
export function readRequestedFindings(value: unknown): RequestedFindings[] | null {
  if (!Array.isArray(value) || value.length > REQUESTED_FINDINGS_LIMITS.pulls) return null;
  const read: RequestedFindings[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const { repo, pull, review, ids } = entry;
    if (typeof repo !== "string" || !REPO_NAME.test(repo)) return null;
    if (typeof pull !== "number" || !Number.isInteger(pull) || pull < 1) return null;
    if (review !== undefined && (typeof review !== "string" || !RUN_ID.test(review))) return null;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > REQUESTED_FINDINGS_LIMITS.ids) return null;
    if (!ids.every((id): id is string => typeof id === "string" && REVIEW_FINDING_ID.test(id)) || new Set(ids).size !== ids.length) return null;
    if (read.some((each) => each.repo.toLowerCase() === repo.toLowerCase() && each.pull === pull)) return null;
    read.push({ repo, pull, ...(review === undefined ? {} : { review }), ids: [...ids] });
  }
  return read;
}

/** The line that tells the author the person asks for these findings to be fixed. */
export const REQUESTED_FINDINGS_LINE =
  "Please fix these findings from the code review. I ticked each one myself, so fix it even if it was argued before:";

/** Over each pull request's findings when a request names several: "**In example-org/web, pull request #14:**". */
export const requestedPullHeading = (repo: string, pull: number): string => `**In ${repo}, pull request #${pull}:**`;

/** Reviewer text on one line, safe inside a bold line or a list item. */
const plainLine = (text: string, max: number): string => oneLine(text, max).replace(/`/g, "'");

/**
 * A finding as a request for changes gives it, whole, in markdown that reads well in Linear:
 *
 *   **F3 · High: A locked account is not told when it may try again**
 *   - Where: `src/auth/limits/messages.ts:9`
 *   - Why it matters: …
 *   - Suggested fix: …
 */
export function requestedFindingText(finding: Pick<NumberedFinding, "id" | "severity" | "title" | "place" | "why" | "fix">): string {
  return [
    `**${finding.id} · ${SEVERITY_NAMES[finding.severity]}: ${plainLine(finding.title, FINDING_LIMITS.title).replace(/\*/g, "")}**`,
    ...(finding.place ? [`- Where: \`${plainLine(finding.place, FINDING_LIMITS.place)}\``] : []),
    ...(finding.why ? [`- Why it matters: ${plainLine(finding.why, FINDING_LIMITS.why)}`] : []),
    ...(finding.fix ? [`- Suggested fix: ${plainLine(finding.fix, FINDING_LIMITS.fix)}`] : []),
  ].join("\n");
}

/**
 * Room kept for the comment's first line, "**Changes requested** by <login> from the web app:",
 * with the longest login GitHub allows: a run reads at most MAX_REQUESTED_CHARS of a comment, and
 * a finding must reach it whole.
 */
export const CHANGES_HEAD_ROOM = 100;

/**
 * The most characters of one comment of a request for changes that carries findings: what every
 * worker reads of one comment (MAX_REQUESTED_CHARS in types.ts, 4,000, which is not imported
 * here: that file reaches code the browser cannot load), less the comment's first line. The
 * comments are laid out once, as they are posted, before any worker reads them, so a worker of
 * any version reads each whole. Only the person's own words may be longer, up to a whole note
 * (THREAD_POST_MAX): they stand alone, and a worker that takes the wider shape (REQUESTED_WIDE,
 * types.ts) reads them whole. A test holds these together.
 */
export const REQUESTED_TEXT_MAX = 4_000 - CHANGES_HEAD_ROOM;

/**
 * The most comments one request for changes is posted as: a run that adds to the pull request is
 * given the newest MAX_REQUESTED (10, types.ts) comments after Autopilot's note on it, so more
 * would not reach a worker of every version; one that takes the wider shape is given the whole
 * of a request whose first parts are older than those ten. A test holds the two together.
 */
export const REQUESTED_PARTS_MAX = 10;

/** How each comment after the first begins, so it reads alone: "More findings from the code review to fix, part 2 of 3:". */
export const requestedMoreLine = (part: number, of: number): string => `More findings from the code review to fix, part ${part} of ${of}:`;

/** A later comment of a request for changes, as the thread reads it back: it joins the one before. */
export const REQUESTED_MORE = /^More findings from the code review to fix, part ([2-9]|10) of ([2-9]|10):/;

/** Room for the longest "More findings" line. */
const MORE_ROOM = requestedMoreLine(REQUESTED_PARTS_MAX, REQUESTED_PARTS_MAX).length;

/** One pull request's findings in a request, the worst first, each with its text or only its size. */
export interface RequestedGroup<F> {
  repo: string;
  pull: number;
  findings: F[];
}

type Sized = { id: string; severity: FindingSeverity; size: number };

/** A piece of one comment of the request. */
type Piece<F> = { kind: "words" } | { kind: "line" } | { kind: "more" } | { kind: "heading"; group: RequestedGroup<F> } | { kind: "finding"; finding: F };

/**
 * The request laid out in comments, each within REQUESTED_TEXT_MAX and no finding cut: the
 * person's words and the asking line first, then the findings in the groups' order, each group
 * under its pull request when there are several (again at the top of a comment that goes on with
 * it). A comment after the line opens with the "More findings" line. Words longer than a comment
 * stand alone, as they always did: a worker that takes the wider shape reads them whole.
 */
function layOut<F extends Sized>(words: number, groups: readonly RequestedGroup<F>[]): Piece<F>[][] {
  const several = groups.length > 1;
  const sizeOf = (piece: Piece<F>): number =>
    piece.kind === "words"
      ? words
      : piece.kind === "line"
        ? REQUESTED_FINDINGS_LINE.length
        : piece.kind === "more"
          ? MORE_ROOM
          : piece.kind === "heading"
            ? requestedPullHeading(piece.group.repo, piece.group.pull).length
            : piece.finding.size;
  const parts: Piece<F>[][] = [];
  let part: Piece<F>[] = [];
  let length = 0;
  let lined = false;
  const unitLength = (unit: Piece<F>[]) => unit.reduce((sum, piece) => sum + sizeOf(piece), 0) + 2 * (unit.length - 1);
  const add = (unit: Piece<F>[], reopen: () => Piece<F>[]) => {
    if (part.length > 0 && length + 2 + unitLength(unit) > REQUESTED_TEXT_MAX) {
      parts.push(part);
      part = [];
      length = 0;
      unit = [...(lined ? [{ kind: "more" } as Piece<F>] : []), ...reopen()];
    }
    length += (part.length > 0 ? 2 : 0) + unitLength(unit);
    part.push(...unit);
  };
  if (words > 0) add([{ kind: "words" }], () => [{ kind: "words" }]);
  // The asking line goes with the first finding, so a comment never ends on it.
  const line: Piece<F>[] = [{ kind: "line" }];
  if (groups.every((group) => group.findings.length === 0)) add(line, () => line);
  for (const group of groups) {
    group.findings.forEach((finding, i) => {
      const heading: Piece<F>[] = several ? [{ kind: "heading", group }] : [];
      const first = lined ? [] : line;
      add([...first, ...(i === 0 ? heading : []), { kind: "finding", finding }], () => [...first, ...heading, { kind: "finding", finding }]);
      lined = true;
    });
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

/**
 * The ticked findings a request carries beside the person's words (`words` characters): all of
 * them whenever they fit in REQUESTED_PARTS_MAX comments, which is every ordinary case. Past that,
 * the worst first across every pull request, then in the order given, until the next would need
 * one comment more. `left` counts those that stay behind; `parts`, the comments it takes. Groups
 * keep their order; an emptied one goes.
 */
export function fitRequested<F extends Sized>(
  words: number,
  groups: readonly RequestedGroup<F>[],
): { groups: RequestedGroup<F>[]; left: number; parts: number } {
  const take = (chosen: ReadonlySet<F>) =>
    groups
      .map((group) => ({ ...group, findings: group.findings.filter((finding) => chosen.has(finding)) }))
      .filter((group) => group.findings.length > 0);
  const every = new Set(groups.flatMap((group) => group.findings));
  const whole = layOut(words, take(every));
  if (whole.length <= REQUESTED_PARTS_MAX) return { groups: take(every), left: 0, parts: whole.length };
  const all = groups
    .flatMap((group, g) => group.findings.map((finding, i) => ({ finding, g, i })))
    .sort((a, b) => FINDING_SEVERITIES.indexOf(a.finding.severity) - FINDING_SEVERITIES.indexOf(b.finding.severity) || a.g - b.g || a.i - b.i);
  const chosen = new Set<F>();
  for (const { finding } of all) {
    chosen.add(finding);
    if (layOut(words, take(chosen)).length > REQUESTED_PARTS_MAX) {
      chosen.delete(finding);
      break;
    }
  }
  return { groups: take(chosen), left: all.length - chosen.size, parts: layOut(words, take(chosen)).length };
}

/**
 * The comments a request for changes posts when findings are ticked, in order: the person's words
 * when there are any; the line that asks for the findings to be fixed; each finding whole, grouped
 * under its pull request when there are several. One comment when it fits, which is the usual
 * case; otherwise each later one opens with the "More findings" line, so it reads alone. The
 * groups are what fitRequested kept.
 */
export function requestedParts(words: string, groups: readonly RequestedGroup<{ id: string; severity: FindingSeverity; text: string }>[]): string[] {
  const said = words.trim();
  const sized = groups.map((group) => ({ ...group, findings: group.findings.map((finding) => ({ ...finding, size: finding.text.length })) }));
  const parts = layOut(said.length, sized);
  return parts.map((part, n) =>
    part
      .map((piece) =>
        piece.kind === "words"
          ? said
          : piece.kind === "line"
            ? REQUESTED_FINDINGS_LINE
            : piece.kind === "more"
              ? requestedMoreLine(n + 1, parts.length)
              : piece.kind === "heading"
                ? requestedPullHeading(piece.group.repo, piece.group.pull)
                : piece.finding.text,
      )
      .join("\n\n"),
  );
}

/** How many characters each open finding takes in a request for changes, by id: what the page fits before the press. */
export const requestedSizes = (findings: readonly SettledFinding[]): Record<string, number> =>
  Object.fromEntries(findings.filter(isOpenFinding).map((finding) => [finding.id, requestedFindingText(finding).length]));
