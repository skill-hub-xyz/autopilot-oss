import { describe, expect, it } from "vitest";
import { urgentCount } from "../src/screens";
import { OSV, countFindings, needsDecision, readReportedFinding, readSummaryDoc, withTicket, type KeptFinding } from "../src/security";
import { mergeFindings } from "../src/security/node";

const AT = "2026-03-02T06:00:00.000Z";
const NOW = Date.parse("2026-03-04T12:00:00.000Z");
let made = 0;

function kept(severity: string, exploited = false): KeptFinding {
  made += 1;
  const reported = readReportedFinding({
    kind: "dependency",
    severity,
    title: `A problem in pkg-${made}`,
    detail: "",
    place: { path: "package-lock.json", line: made, commit: "1".repeat(40) },
    vulnerability: {
      id: `CVE-2024-${10_000 + made}`,
      aliases: [],
      cvss: [],
      exploited: exploited ? { since: "2024-01-02" } : false,
      package: { ecosystem: "npm", name: `pkg-${made}` },
      versions: ["1.0.0"],
      fixedIn: "1.0.1",
    },
    anchor: "",
    source: { key: OSV, ref: `CVE-2024-${10_000 + made}` },
  });
  if (typeof reported === "string") throw new Error(reported);
  const merged = mergeFindings([], { repoId: 4711, repo: "acme/shop", at: AT, commit: "1".repeat(40), scan: "0123456789ab", speaksFor: [OSV], findings: [reported] });
  return merged.findings[0]!;
}

describe("what waits on a decision", () => {
  it("is critical, or high and known exploited, with no ticket and not set aside", () => {
    const critical = kept("critical");
    expect(needsDecision(critical, "new")).toBe(true);
    expect(needsDecision(kept("high", true), "new")).toBe(true);
    expect(needsDecision(kept("high"), "new")).toBe(false);
    for (const state of ["ticket", "fixing", "fixed", "accepted", "dismissed"] as const) expect(needsDecision(critical, state)).toBe(false);
  });

  it("is counted once each, with the exploited part, and leaves a finding with a ticket out", () => {
    const ticketed = withTicket(kept("critical", true), { id: "t", key: "ENG-1", url: "https://linear.app/a/issue/ENG-1", at: AT, by: "ada", started: false }, NOW);
    if (typeof ticketed === "string") throw new Error(ticketed);
    const counts = countFindings([kept("critical", true), kept("critical"), kept("high", true), kept("high"), ticketed], NOW);
    expect(counts.undecided).toEqual({ count: 3, exploited: 2 });
  });

  it("is read back from the summary only as the engine writes it", () => {
    const counts = countFindings([kept("critical")], NOW);
    const entry = (undecided: unknown) => ({ v: 1, at: AT, repositories: { "4711": { repo: "acme/shop", counts: { ...counts, undecided } } } });
    expect(readSummaryDoc(entry({ count: 1, exploited: 0 })).repositories["4711"]?.counts?.undecided).toEqual({ count: 1, exploited: 0 });
    expect(readSummaryDoc(entry(undefined)).repositories["4711"]?.counts?.undecided).toBeUndefined();
    expect(readSummaryDoc(entry({ count: 1, exploited: 2 })).repositories["4711"]?.counts?.undecided).toBeUndefined();
    expect(readSummaryDoc(entry({ count: -1, exploited: 0 })).repositories["4711"]?.counts?.undecided).toBeUndefined();
  });
});

describe("what is with Autopilot, as the summary counts it", () => {
  const ticket = { id: "t", key: "ENG-1", url: "https://linear.app/a/issue/ENG-1", at: AT, by: "ada", started: true };
  const pull = (state: "open" | "merged" | "closed") => ({ repo: "acme/shop", number: 7, url: "https://github.com/acme/shop/pull/7", state, at: AT });
  const ticketed = (severity: "critical" | "high", extra: Partial<KeptFinding> = {}): KeptFinding => {
    const one = withTicket(kept(severity), ticket, NOW);
    if (typeof one === "string") throw new Error(one);
    return { ...one, ...extra };
  };

  it("counts a ticket at work, or a pull request open or merged, by severity; a done ticket waits on a person", () => {
    const counts = countFindings(
      [
        kept("critical"),
        ticketed("critical"),
        ticketed("high", { state: "fixing", pull: pull("open") }),
        ticketed("high", { state: "fixing", pull: pull("merged") }),
        // Merged, and the scan after still saw it: back with a person.
        ticketed("critical", { state: "ticket", pull: pull("merged") }),
      ],
      NOW,
    );
    expect(counts.open).toMatchObject({ critical: 3, high: 2 });
    expect(counts.sent).toMatchObject({ critical: 1, high: 2, medium: 0, low: 0, info: 0 });
    expect(urgentCount(counts)).toBe(2);
  });

  it("is read back from the summary only as the engine writes it; without it, every open one counts", () => {
    const counts = countFindings([kept("critical"), ticketed("critical")], NOW);
    const entry = (sent: unknown) => ({ v: 1, at: AT, repositories: { "4711": { repo: "acme/shop", counts: { ...counts, sent } } } });
    const read = (sent: unknown) => readSummaryDoc(entry(sent)).repositories["4711"]?.counts;
    expect(read(counts.sent)?.sent).toEqual(counts.sent);
    expect(urgentCount(read(counts.sent)!)).toBe(1);
    expect(read(undefined)?.sent).toBeUndefined();
    expect(urgentCount(read(undefined)!)).toBe(2);
    // More sent than open, or a count that is no count: not read.
    expect(read({ ...counts.sent, critical: 3 })?.sent).toBeUndefined();
    expect(read({ ...counts.sent, high: -1 })?.sent).toBeUndefined();
    expect(read("all")?.sent).toBeUndefined();
  });
});
