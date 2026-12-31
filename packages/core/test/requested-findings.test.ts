import { describe, expect, it } from "vitest";
import {
  CHANGES_HEAD_ROOM,
  REQUESTED_FINDINGS_LINE,
  REQUESTED_TEXT_MAX,
  fitRequested,
  isOpenFinding,
  pullFindingsOf,
  readRequestedFindings,
  requestedFindingText,
  requestedSizes,
  requestedParts,
  requestedMoreLine,
  REQUESTED_PARTS_MAX,
  REQUESTED_MORE,
  tickedAtFirst,
  type KeptPullReview,
  type SettledFinding,
} from "../src/screens";
import { MAX_REQUESTED, MAX_REQUESTED_CHARS, REQUESTED_WIDE } from "../src/types";
import { THREAD_POST_MAX } from "../src/screens/development";

const settled = (id: string, severity: SettledFinding["severity"], change: Partial<SettledFinding> = {}): SettledFinding => ({
  id,
  round: 1,
  severity,
  dimension: "bugs",
  title: `The ${id} title`,
  place: `src/${id.toLowerCase()}.ts:1`,
  why: `Why ${id}.`,
  fix: `Fix ${id}.`,
  outcome: "left",
  ...change,
});

/** A group as the server builds it: each finding with its text and size. */
const group = (repo: string, pull: number, findings: SettledFinding[]) => ({
  repo,
  pull,
  findings: findings.map((finding) => {
    const text = requestedFindingText(finding);
    return { id: finding.id, severity: finding.severity, size: text.length, text };
  }),
});

describe("findings a person may send back", () => {
  it("are those the review left open, ticked when critical or high", () => {
    expect(isOpenFinding({ outcome: "left" })).toBe(true);
    expect(isOpenFinding({ outcome: "fixed" })).toBe(false);
    expect(isOpenFinding({ outcome: "argued" })).toBe(false);
    expect(isOpenFinding({})).toBe(false);
    expect((["critical", "high", "medium", "low"] as const).map((severity) => tickedAtFirst({ severity }))).toEqual([true, true, false, false]);
  });

  it("are read from the browser by pull request and id only, each once", () => {
    const one = [{ repo: "example-org/web", pull: 14, ids: ["F2", "F3"] }];
    expect(readRequestedFindings(one)).toEqual(one);
    expect(readRequestedFindings([])).toEqual([]);
    expect(readRequestedFindings("F2")).toBeNull();
    expect(readRequestedFindings([{ repo: "example-org/web", pull: 14, ids: [] }])).toBeNull();
    expect(readRequestedFindings([{ repo: "example-org/web", pull: 14, ids: ["F2", "F2"] }])).toBeNull();
    expect(readRequestedFindings([{ repo: "example-org/web", pull: 14, ids: ["2"] }])).toBeNull();
    expect(readRequestedFindings([{ repo: "web", pull: 14, ids: ["F2"] }])).toBeNull();
    expect(readRequestedFindings([{ repo: "example-org/web", pull: 0, ids: ["F2"] }])).toBeNull();
    expect(readRequestedFindings([...one, { repo: "Example-Org/Web", pull: 14, ids: ["F4"] }])).toBeNull();
    // With the review the page read them from, by its run; a review named in another shape is no request.
    const named = [{ repo: "example-org/web", pull: 14, review: "0123456789ab", ids: ["F2"] }];
    expect(readRequestedFindings(named)).toEqual(named);
    expect(readRequestedFindings([{ ...named[0]!, review: "run 1" }])).toBeNull();
    expect(readRequestedFindings([{ ...named[0]!, review: 7 }])).toBeNull();
  });

  it("carry the size each takes in the text, for the open ones only", () => {
    const findings = [settled("F1", "high"), settled("F2", "medium", { outcome: "fixed" })];
    expect(requestedSizes(findings)).toEqual({ F1: requestedFindingText(findings[0]!).length });
    const kept: KeptPullReview = {
      v: 1,
      repo: "example-org/web",
      pull: 14,
      runId: "0123456789ab",
      sha: "a".repeat(40),
      at: "2026-12-13T10:00:00.000Z",
      by: "Codex · High effort",
      rubric: "ap-feature",
      rounds: 2,
      didNotRun: null,
      findings,
    };
    expect(pullFindingsOf(kept).sizes).toEqual(requestedSizes(findings));
    // And the run whose review it is, for the page to send back with the ticks.
    expect(pullFindingsOf(kept).review).toBe("0123456789ab");
  });
});

describe("the text a request for changes posts", () => {
  it("keeps room for the comment's first line within what a run reads of a comment", () => {
    expect(REQUESTED_TEXT_MAX + CHANGES_HEAD_ROOM).toBe(MAX_REQUESTED_CHARS);
    expect(REQUESTED_PARTS_MAX).toBe(MAX_REQUESTED);
    expect(`**Changes requested** by ${"a".repeat(39)} from the web app:\n\n`.length).toBeLessThanOrEqual(CHANGES_HEAD_ROOM);
  });

  it("is read whole by a worker that takes the wider shape: a whole note after the first line, and the newest ten with a request's earlier parts", () => {
    expect(REQUESTED_WIDE.chars).toBe(THREAD_POST_MAX + CHANGES_HEAD_ROOM);
    expect(REQUESTED_WIDE.texts).toBe(MAX_REQUESTED + REQUESTED_PARTS_MAX - 1);
    // The widest note the page sends, with the longest login GitHub allows.
    expect(`**Changes requested** by ${"a".repeat(39)} from the web app:\n\n${"n".repeat(THREAD_POST_MAX)}`.length).toBeLessThanOrEqual(REQUESTED_WIDE.chars);
    // Never narrower than what every worker takes.
    expect(REQUESTED_WIDE.chars).toBeGreaterThanOrEqual(MAX_REQUESTED_CHARS);
    expect(REQUESTED_WIDE.texts).toBeGreaterThanOrEqual(MAX_REQUESTED);
  });

  it("gives a finding whole, in markdown, without anything that breaks its lines", () => {
    expect(requestedFindingText(settled("F3", "high", { title: "A `code` **title**", why: "One\n\ntwo.", fix: "" }))).toBe(
      ["**F3 · High: A 'code' title**", "- Where: `src/f3.ts:1`", "- Why it matters: One two."].join("\n"),
    );
    expect(requestedFindingText(settled("F4", "low", { place: "", why: "", fix: "" }))).toBe("**F4 · Low: The F4 title**");
  });

  it("is the line and one finding, with no words of the person's", () => {
    const fit = fitRequested(0, [group("example-org/web", 14, [settled("F2", "critical")])]);
    expect(fit.left).toBe(0);
    expect(requestedParts("", fit.groups)).toEqual([
      [
        "Please fix these findings from the code review. I ticked each one myself, so fix it even if it was argued before:",
        "",
        "**F2 · Critical: The F2 title**",
        "- Where: `src/f2.ts:1`",
        "- Why it matters: Why F2.",
        "- Suggested fix: Fix F2.",
      ].join("\n"),
    ]);
  });

  it("puts the person's words first, then several findings the worst first", () => {
    const fit = fitRequested(5, [group("example-org/web", 14, [settled("F2", "critical"), settled("F4", "medium")])]);
    expect(requestedParts("  Also X.  ", fit.groups)).toEqual([
      [
        "Also X.",
        "",
        REQUESTED_FINDINGS_LINE,
        "",
        "**F2 · Critical: The F2 title**\n- Where: `src/f2.ts:1`\n- Why it matters: Why F2.\n- Suggested fix: Fix F2.",
        "",
        "**F4 · Medium: The F4 title**\n- Where: `src/f4.ts:1`\n- Why it matters: Why F4.\n- Suggested fix: Fix F4.",
      ].join("\n"),
    ]);
  });

  it("groups the findings under each pull request when there are two", () => {
    const fit = fitRequested(0, [group("example-org/backend", 35, [settled("F1", "high")]), group("example-org/web", 14, [settled("F2", "critical")])]);
    expect(requestedParts("", fit.groups)).toEqual([
      [
        REQUESTED_FINDINGS_LINE,
        "",
        "**In example-org/backend, pull request #35:**",
        "",
        "**F1 · High: The F1 title**\n- Where: `src/f1.ts:1`\n- Why it matters: Why F1.\n- Suggested fix: Fix F1.",
        "",
        "**In example-org/web, pull request #14:**",
        "",
        "**F2 · Critical: The F2 title**\n- Where: `src/f2.ts:1`\n- Why it matters: Why F2.\n- Suggested fix: Fix F2.",
      ].join("\n"),
    ]);
  });

  const long = (id: string, severity: SettledFinding["severity"]) => settled(id, severity, { why: "w".repeat(900), fix: "f".repeat(900) });

  it("goes as several comments when it does not fit in one, every finding whole and each comment readable alone", () => {
    const groups = [
      group("example-org/backend", 35, [long("F1", "high"), long("F2", "medium")]),
      group("example-org/web", 14, [long("F3", "critical"), long("F4", "high")]),
    ];
    const fit = fitRequested(10, groups);
    expect(fit.left).toBe(0);
    expect(fit.parts).toBe(3);
    const parts = requestedParts("Keep it.", fit.groups);
    expect(parts).toHaveLength(3);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(REQUESTED_TEXT_MAX);
    const [first, second, third] = parts as [string, string, string];
    expect(first.startsWith(`Keep it.\n\n${REQUESTED_FINDINGS_LINE}\n\n**In example-org/backend, pull request #35:**\n\n**F1 · High`)).toBe(true);
    // A later comment says which it is, and under which pull request its findings are.
    expect(second.startsWith(`${requestedMoreLine(2, 3)}\n\n**In example-org/backend, pull request #35:**\n\n**F2 · Medium`)).toBe(true);
    expect(third.startsWith(`${requestedMoreLine(3, 3)}\n\n**In example-org/web, pull request #14:**\n\n**F3 · Critical`)).toBe(true);
    expect(REQUESTED_MORE.test(second) && REQUESTED_MORE.test(third) && !REQUESTED_MORE.test(first)).toBe(true);
    // Every finding is in it, once and whole.
    for (const finding of fit.groups.flatMap((each) => each.findings)) expect(parts.filter((part) => part.includes(finding.text))).toHaveLength(1);
  });

  it("puts a long note in a comment of its own, and the findings after it", () => {
    const fit = fitRequested(3_500, [group("example-org/web", 14, [long("F3", "critical")])]);
    const parts = requestedParts("n".repeat(3_500), fit.groups);
    expect(parts.map((part) => part.slice(0, 20))).toEqual(["n".repeat(20), REQUESTED_FINDINGS_LINE.slice(0, 20)]);
  });

  it("leaves findings behind only past what a run reads, the worst going first, and counts them", () => {
    const many = Array.from({ length: 24 }, (_, i) => long(`F${i + 1}`, i < 4 ? "low" : i < 20 ? "medium" : "critical"));
    const fit = fitRequested(0, [group("example-org/web", 14, many)]);
    // Two findings of about 1,880 characters to a comment, ten comments.
    expect(fit.parts).toBe(REQUESTED_PARTS_MAX);
    expect(fit.left).toBe(4);
    const kept = fit.groups[0]!.findings.map((finding) => finding.id);
    for (const id of ["F21", "F22", "F23", "F24"]) expect(kept).toContain(id);
    for (const id of ["F1", "F2", "F3", "F4"]) expect(kept).not.toContain(id);
    expect(requestedParts("", fit.groups)).toHaveLength(REQUESTED_PARTS_MAX);
  });
});
