import { describe, expect, it } from "vitest";
import { CONTEXT_LIMITS, RECORD_READS, readLinked, readOthers, readRunRecord, readRunRead, refWord, runReadIn, whyOf } from "../src";

/** What a run may find out beyond its own repository: the input's lists and the reads its record keeps. */
describe("run context", () => {
  it("keeps a reason as one line, cut to its limit", () => {
    expect(whyOf("  to find what\nthe members list   returns ")).toBe("to find what the members list returns");
    expect(whyOf("   ")).toBeNull();
    expect(whyOf(42)).toBeNull();
    expect(whyOf("x".repeat(500))!.length).toBe(CONTEXT_LIMITS.why);
  });

  it("reads the linked tickets and the other repositories as handed, leaving out what does not read", () => {
    expect(
      readLinked([
        { key: "ENG-12", title: "Members", how: "blocked_by", stands: "merged" },
        { key: "ENG-13", title: "x", how: "duplicate", stands: "merged" },
        { key: "ENG-14", title: "The feature", how: "parent", stands: "not_worked" },
        { key: "not a key", title: "x", how: "related", stands: "merged" },
        ...Array.from({ length: 20 }, (_, i) => ({ key: `ENG-${100 + i}`, title: "t", how: "related", stands: "not_worked" })),
      ]),
    ).toHaveLength(CONTEXT_LIMITS.linked);
    expect(readLinked([])).toBeUndefined();
    expect(readLinked("x")).toBeUndefined();
    expect(readOthers([{ name: "backend", kind: "backend", what: "the API" }, { name: "../x", kind: "web", what: "" }, { name: "web", kind: "desktop" }])).toEqual([
      { name: "backend", kind: "backend", what: "the API" },
    ]);
    expect(readOthers(undefined)).toBeUndefined();
  });

  it("keeps each read with the run's record, the newest few", () => {
    const read = { repo: "acme/api", ref: "main", why: "the members list", at: 1_800_000_000_000 };
    let record = runReadIn(null, "aaaa11112222", read)!;
    expect(record.reads).toEqual([read]);
    for (let i = 0; i < RECORD_READS + 5; i++) record = runReadIn(record, "aaaa11112222", { ...read, ref: refWord({ pull: i + 1 }) })!;
    expect(record.reads).toHaveLength(RECORD_READS);
    expect(readRunRecord(JSON.parse(JSON.stringify(record)), "aaaa11112222")?.reads).toEqual(record.reads);
    expect(runReadIn(null, "aaaa11112222", { ...read, repo: "no slash" })).toBeNull();
    expect(readRunRead({ ...read, why: "" })).toBeNull();
    // A record from before has none, and says nothing of them.
    expect(readRunRecord({ v: 1, runId: "aaaa11112222" }, "aaaa11112222")).not.toHaveProperty("reads");
  });
});
