import { describe, expect, it } from "vitest";
import {
  CHANGE_LIMITS,
  CHECK_EVERY_MS,
  COMPARISON_BYTES,
  DIFF_LIMITS,
  checkChangeLines,
  checkOf,
  compareCopies,
  diffLines,
  differenceText,
  dueChecks,
  dueForCheck,
  freshCheck,
  newerOf,
  readImportedDoc,
  readKeptChange,
  readNewerDoc,
  sourceKeyOf,
  textOf,
  watchOf,
  withQuiet,
  type ImportedSkillRecord,
  type NewerDoc,
  type ReadCopyFile,
} from "../src/screens";

const enc = (text: string) => new TextEncoder().encode(text);
const file = (path: string, text: string, program = false): ReadCopyFile => ({ path, program, data: enc(text), text });
const bin = (path: string, bytes: number[]): ReadCopyFile => ({ path, program: false, data: new Uint8Array(bytes), text: textOf(new Uint8Array(bytes)) });

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);
const H = (n: string) => n.repeat(64);

describe("comparing two texts line by line", () => {
  it("numbers each line on both sides, marks added and removed, and keeps three unchanged lines around a change", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n") + "\n";
    const after = ["a", "b", "c", "d", "e", "F", "g", "h", "i", "j"].join("\n") + "\n";
    const lines = diffLines(before, after)!;
    expect(lines).toEqual([
      { kind: "same", old: 3, new: 3, text: "c" },
      { kind: "same", old: 4, new: 4, text: "d" },
      { kind: "same", old: 5, new: 5, text: "e" },
      { kind: "del", old: 6, new: null, text: "f" },
      { kind: "add", old: null, new: 6, text: "F" },
      { kind: "same", old: 7, new: 7, text: "g" },
      { kind: "same", old: 8, new: 8, text: "h" },
      { kind: "same", old: 9, new: 9, text: "i" },
    ]);
  });

  it("puts a gap between two changes far apart", () => {
    const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const after = [...base];
    after[1] = "changed 2";
    after[25] = "changed 26";
    const lines = diffLines(base.join("\n"), after.join("\n"))!;
    expect(lines.filter((line) => line.kind === "gap")).toHaveLength(1);
    expect(lines.filter((line) => line.kind === "add").map((line) => (line as { text: string }).text)).toEqual(["changed 2", "changed 26"]);
  });

  it("finds the fewest lines added and removed", () => {
    const lines = diffLines("x\ny\nz\n", "w\nx\ny\nz\n")!;
    expect(lines.filter((line) => line.kind !== "same")).toEqual([{ kind: "add", old: null, new: 1, text: "w" }]);
  });

  it("says nothing changed of two equal texts, and takes \\r\\n as a line's end", () => {
    expect(diffLines("a\nb\n", "a\r\nb\r\n")).toEqual([]);
  });

  it("gives up on a text too long or two texts too different, in a bounded time", () => {
    const long = Array.from({ length: DIFF_LIMITS.lines + 1 }, (_, i) => `${i}`).join("\n");
    expect(diffLines(long, "x")).toBeNull();
    const a = Array.from({ length: 4000 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 4000 }, (_, i) => `b${i}`).join("\n");
    const began = Date.now();
    expect(diffLines(a, b)).toBeNull();
    expect(Date.now() - began).toBeLessThan(3000);
  });
});

describe("comparing two copies of a skill", () => {
  const from = [file("SKILL.md", "one\ntwo\n"), file("scripts/run.sh", "#!/bin/sh\necho a\n", true), file("old.md", "gone\n"), bin("logo.png", [0, 1, 2])];

  it("lists each file added, removed or changed, SKILL.md first, and leaves out the same", () => {
    const to = [file("SKILL.md", "one\nthree\n"), file("scripts/run.sh", "#!/bin/sh\necho a\n", true), file("new.md", "hello\n"), bin("logo.png", [0, 1, 2, 3])];
    const compared = compareCopies(from, to);
    expect(compared.files.map((one) => [one.path, one.status])).toEqual([
      ["SKILL.md", "changed"],
      ["logo.png", "changed"],
      ["new.md", "added"],
      ["old.md", "removed"],
    ]);
    const png = compared.files.find((one) => one.path === "logo.png")!;
    expect(png).toMatchObject({ text: false, lines: null, whole: null, bytes: { from: 3, to: 4 } });
    expect(compared.files.find((one) => one.path === "new.md")!.lines).toEqual([{ kind: "add", old: null, new: 1, text: "hello" }]);
    expect(compared.programsAdded).toEqual([]);
    expect(compared.programsChanged).toEqual([]);
  });

  it("says a program added, a file that became a program, and a program changed", () => {
    const to = [file("SKILL.md", "one\ntwo\n"), file("scripts/run.sh", "#!/bin/sh\necho b\n", true), file("old.md", "gone\n", true), file("scripts/x.sh", "#!/bin/sh\n", true), bin("logo.png", [0, 1, 2])];
    const compared = compareCopies(from, to);
    expect(compared.programsAdded).toEqual(["old.md", "scripts/x.sh"]);
    expect(compared.programsChanged).toEqual(["scripts/run.sh"]);
    expect(compared.files.find((one) => one.path === "old.md")).toMatchObject({ status: "changed", program: true, wasProgram: false, lines: [] });
  });

  it("shows every line of a removed text file however long, or says it is left out", () => {
    const long = Array.from({ length: DIFF_LIMITS.lines + 1 }, (_, i) => `step ${i}`).join("\n");
    const compared = compareCopies([file("SKILL.md", "a\n"), file("references/long.md", long)], [file("SKILL.md", "a\n")]);
    const removed = compared.files.find((one) => one.path === "references/long.md")!;
    expect(removed).toMatchObject({ status: "removed", whole: null });
    expect(removed.lines).toHaveLength(DIFF_LIMITS.lines + 1);
    expect(removed.lines![DIFF_LIMITS.lines]).toEqual({ kind: "del", old: DIFF_LIMITS.lines + 1, new: null, text: `step ${DIFF_LIMITS.lines}` });
    expect(differenceText(compared, 10_000_000)).toContain(`- step ${DIFF_LIMITS.lines}`);
    // Past the bound on the comparison's size, it is said as left out, never as shown whole.
    const bounded = compareCopies([file("SKILL.md", "a\n"), file("references/long.md", long)], [file("SKILL.md", "a\n")], 1_000);
    expect(bounded.files[0]).toMatchObject({ path: "references/long.md", left: true, lines: null, whole: null });
    expect(differenceText(bounded, 10_000_000)).toContain("(left out: the difference is longer than Autopilot shows;");
  });

  it("shows a file too large or too different whole, as it now is", () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join("\n");
    const compared = compareCopies([file("SKILL.md", a)], [file("SKILL.md", b)]);
    expect(compared.files[0]).toMatchObject({ lines: null, whole: b, text: true });
  });

  it("bounds the comparison as a whole: many files of short lines on both sides stay under its bound, every file and program still named", () => {
    const short = (seed: string) => Array.from({ length: 4_900 }, (_, i) => `${seed}${i % 10}`).join("\n");
    const before = Array.from({ length: 60 }, (_, i) => file(`old/${String(i).padStart(2, "0")}.md`, short("o")));
    const after = Array.from({ length: 60 }, (_, i) => file(`new/${String(i).padStart(2, "0")}.sh`, short("n"), true));
    const compared = compareCopies(before, after);
    expect(compared.files).toHaveLength(120);
    const size = new TextEncoder().encode(JSON.stringify(compared)).length;
    // The lines kept stay under the bound; past it each file is its name, status and sizes only.
    expect(size).toBeLessThanOrEqual(COMPARISON_BYTES + 120 * 300);
    const left = compared.files.filter((one) => one.left);
    expect(left.length).toBeGreaterThan(0);
    for (const one of left) expect(one).toMatchObject({ lines: null, whole: null });
    expect(compared.programsAdded).toEqual(after.map((one) => one.path));
    const text = differenceText(compared, 10_000_000);
    expect(text).toContain(`=== ${left[0]!.path}`);
    expect(text).toContain("(left out: the difference is longer than Autopilot shows;");
    // Under the bound nothing is left out.
    expect(compareCopies([file("SKILL.md", "a\n")], [file("SKILL.md", "b\n")]).files[0]!.left).toBeUndefined();
  });

  it("bounds the work of a comparison as a whole: many files too different to compare are left out once it is spent, SKILL.md first compared", () => {
    // Two copies of 200 files of about 2,500 short lines each, every line different.
    const lines = (seed: string) => Array.from({ length: 2_500 }, (_, i) => `${seed}${i}`).join("\n");
    const before = [file("SKILL.md", "one\ntwo\n"), ...Array.from({ length: 199 }, (_, i) => file(`refs/${String(i).padStart(3, "0")}.md`, lines("a")))];
    const after = [file("SKILL.md", "one\nthree\n"), ...Array.from({ length: 199 }, (_, i) => file(`refs/${String(i).padStart(3, "0")}.md`, lines("b")))];
    const began = Date.now();
    const compared = compareCopies(before, after);
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(compared.files).toHaveLength(200);
    expect(compared.files[0]).toMatchObject({ path: "SKILL.md", lines: expect.any(Array) });
    const left = compared.files.filter((one) => one.left);
    // The first few are compared (too different: shown whole), the rest left out, each still named.
    expect(left.length).toBeGreaterThan(150);
    for (const one of left) expect(one).toMatchObject({ status: "changed", lines: null, whole: null });
    expect(compared.files[1]).toMatchObject({ lines: null, whole: lines("b") });
    // One file at the limits is always compared whole.
    const edge = Array.from({ length: DIFF_LIMITS.lines }, (_, i) => `line ${i}`);
    const edited = edge.map((line, i) => (i % 4 === 0 && i < 4 * 700 ? `${line} changed` : line));
    expect(compareCopies([file("SKILL.md", edge.join("\n"))], [file("SKILL.md", edited.join("\n"))]).files[0]!.lines).not.toBeNull();
  });

  it("gives Codex the difference as plain marked lines, cut at its bound with a line that says so", () => {
    const compared = compareCopies(from, [file("SKILL.md", "one\nthree\n"), file("scripts/run.sh", "#!/bin/sh\necho a\n", true), bin("logo.png", [0, 1, 2])]);
    const text = differenceText(compared);
    expect(text).toContain("=== SKILL.md (changed)");
    expect(text).toContain("- two");
    expect(text).toContain("+ three");
    expect(text).toContain("=== old.md (removed)");
    expect(text).not.toContain("left out");
    const cut = differenceText(compared, 150);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(250);
    expect(cut).toContain("the rest of the difference is left out");
  });
});

describe("what Codex says changed", () => {
  it("takes one to twelve lines, each made one line and cut to its bound", () => {
    expect(checkChangeLines({ changed: ["A new step.\nOn two lines", "x".repeat(400)] })).toEqual(["A new step. On two lines", `${"x".repeat(CHANGE_LIMITS.chars - 1)}…`]);
    expect(checkChangeLines({ changed: [] })).toBe("changed says nothing");
    expect(checkChangeLines({ changed: Array.from({ length: 13 }, () => "a") })).toMatch(/more than 12/);
    expect(checkChangeLines({ changed: [1] })).toMatch(/must be text/);
    expect(checkChangeLines({ changed: ["a"], also: 1 })).toMatch(/fields/);
    expect(checkChangeLines("text")).toMatch(/not an object/);
  });

  it("reads a kept change strictly, for its own pair", () => {
    const kept = { v: 1, from: H("a"), to: H("b"), lines: ["One."], model: "gpt-x", effort: "high", at: "2026-12-10T00:00:00.000Z" };
    expect(readKeptChange(kept, H("a"), H("b"))?.lines).toEqual(["One."]);
    expect(readKeptChange(kept, H("b"), H("a"))).toBeNull();
    expect(readKeptChange({ ...kept, lines: [] }, H("a"), H("b"))).toBeNull();
  });
});

const record = (over: Partial<ImportedSkillRecord> = {}): ImportedSkillRecord => ({
  name: "safe-migrations",
  description: "Write a migration.",
  source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
  commit: C1,
  committedAt: "2026-11-14T00:00:00.000Z",
  licence: { name: "MIT", where: "repository" },
  asksToUse: null,
  counts: { files: 1, bytes: 10, programs: 0 },
  copy: H("a"),
  addedBy: "dev-lee",
  addedAt: "2026-11-15T00:00:00.000Z",
  ...over,
});

describe("when a skill is asked about, and its mark", () => {
  const NOW = Date.parse("2026-12-13T12:00:00.000Z");

  it("asks a branch's or the default branch's skill once a day, never one at a commit's id or a tag", () => {
    expect(dueForCheck(record(), undefined, null, NOW)).toBe(true);
    expect(dueForCheck(record({ source: { ...record().source, ref: null } }), undefined, null, NOW)).toBe(true);
    expect(dueForCheck(record({ source: { ...record().source, ref: C2 } }), undefined, null, NOW)).toBe(false);
    const asked = { ...freshCheck(record()), ref: "branch" as const, askedAt: new Date(NOW - CHECK_EVERY_MS + 60_000).toISOString() };
    expect(dueForCheck(record(), asked, null, NOW)).toBe(false);
    expect(dueForCheck(record(), { ...asked, askedAt: new Date(NOW - CHECK_EVERY_MS).toISOString() }, null, NOW)).toBe(true);
    expect(dueForCheck(record(), { ...asked, ref: "fixed", askedAt: null }, null, NOW)).toBe(false);
    expect(dueForCheck(record({ removed: { by: "dev-lee", at: "2026-12-01T00:00:00.000Z" } }), undefined, null, NOW)).toBe(false);
  });

  it("asks nothing while GitHub's rate limit lasts, and at most three a tick, the longest unasked first", () => {
    const paused: NewerDoc = { v: 1, pausedUntil: new Date(NOW + 60_000).toISOString(), checks: [] };
    expect(dueForCheck(record(), undefined, paused, NOW)).toBe(false);
    const records = ["a", "b", "c", "d", "e"].map((name) => record({ name, source: { ...record().source, path: `skills/${name}` } }));
    const doc: NewerDoc = {
      v: 1,
      pausedUntil: null,
      checks: [{ ...freshCheck(records[0]!), ref: "branch", askedAt: new Date(NOW - 2 * CHECK_EVERY_MS).toISOString() }],
    };
    expect(dueChecks(records, doc, NOW).map((one) => one.name)).toEqual(["b", "c", "d"]);
  });

  it("marks a newer commit, later than the kept one, until it is kept or known to change nothing", () => {
    const check = { ...freshCheck(record()), ref: "branch" as const, newest: { commit: C2, at: "2026-12-09T00:00:00.000Z" } };
    expect(newerOf(record(), check)).toEqual({ commit: C2, at: "2026-12-09T00:00:00.000Z" });
    expect(newerOf(record({ commit: C2 }), check)).toBeNull();
    expect(newerOf(record(), withQuiet(check, C2))).toBeNull();
    // The newest commit touching the folder is older than the commit kept: the kept one did not touch it.
    expect(newerOf(record(), { ...check, newest: { commit: C3, at: "2026-11-01T00:00:00.000Z" } })).toBeNull();
    // Another source by the same name is another check.
    const other = record({ source: { ...record().source, repo: "other" } });
    expect(checkOf({ v: 1, pausedUntil: null, checks: [check] }, other)).toBeUndefined();
    expect(sourceKeyOf(record().source)).toBe("example-org/agent-skills/skills/safe-migrations@main");
  });

  it("says a fixed version, and a source that could not be read", () => {
    expect(watchOf(record({ source: { ...record().source, ref: C2 } }), undefined)).toBe("fixed");
    expect(watchOf(record(), { ...freshCheck(record()), ref: "fixed" })).toBe("fixed");
    expect(watchOf(record(), { ...freshCheck(record()), ref: "branch", gone: "2026-12-12T00:00:00.000Z" })).toEqual({ goneOn: "2026-12-12T00:00:00.000Z" });
    expect(watchOf(record(), undefined)).toBeNull();
  });

  it("reads what the checks learned strictly, and not at all when anything is off", () => {
    const doc: NewerDoc = { v: 1, pausedUntil: null, checks: [{ ...freshCheck(record()), ref: "branch", etag: '"abc"', newest: { commit: C2, at: "2026-12-09T00:00:00.000Z" } }] };
    expect(readNewerDoc(structuredClone(doc))).toEqual(doc);
    expect(readNewerDoc({ ...doc, checks: [{ ...doc.checks[0], newest: { commit: "x", at: "y" } }] })).toBeNull();
    expect(readNewerDoc({ ...doc, v: 2 })).toBeNull();
  });
});

describe("the record after a move", () => {
  it("reads with who moved it, when, and from which commit; and as before without", () => {
    const moved = { ...record({ commit: C2 }), moved: { by: "sample-approver", at: "2026-12-13T00:00:00.000Z", from: C1 } };
    expect(readImportedDoc({ v: 1, skills: [moved] })?.skills[0]?.moved).toEqual({ by: "sample-approver", at: "2026-12-13T00:00:00.000Z", from: C1 });
    expect(readImportedDoc({ v: 1, skills: [record()] })?.skills[0]?.moved).toBeUndefined();
    expect(readImportedDoc({ v: 1, skills: [{ ...moved, moved: { by: "x y", at: "no", from: C1 } }] })).toBeNull();
  });
});
