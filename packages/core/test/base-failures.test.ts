import { describe, expect, it } from "vitest";
import { BASE_RECORD_LIMITS, addToBaseRecord, failedOnBase, readBaseRecord, type BaseUnitVerdict } from "../src/base-failures";

const at = { repo: "o/r", commit: "a".repeat(40), runId: "run000000001" };

describe("what a base commit's tests did, as runs kept it", () => {
  it("says a failure is old only when the base showed that test failing, or the whole unit", () => {
    const go: BaseUnitVerdict = { unit: "pkg/a", whole: false, failed: ["TestA"], checked: ["TestA", "TestB"] };
    expect(failedOnBase(go, "TestA")).toBe(true);
    // A subtest of a test that failed there.
    expect(failedOnBase(go, "TestA/case_1")).toBe(true);
    // Ran there and passed: the change's.
    expect(failedOnBase(go, "TestB")).toBe(false);
    expect(failedOnBase(go, "TestB/case_1")).toBe(false);
    // Not run there: the record cannot say.
    expect(failedOnBase(go, "TestC")).toBeUndefined();
    expect(failedOnBase(go, "")).toBeUndefined();
    expect(failedOnBase(undefined, "TestA")).toBeUndefined();
    expect(failedOnBase({ unit: "pkg/b", whole: true, failed: [""], checked: ["TestA"] }, "TestZ")).toBe(true);
    const file: BaseUnitVerdict = { unit: "src/a.test.js", whole: false, failed: [], checked: null };
    expect(failedOnBase(file, "anything")).toBe(false);
  });

  it("adds a run's units, newest in place of older, within its limits", () => {
    const one = addToBaseRecord(null, at, [{ unit: "a", whole: false, failed: ["x"], checked: null }]);
    const two = addToBaseRecord(one, { ...at, runId: "run000000002" }, [
      { unit: "a", whole: false, failed: [], checked: null },
      { unit: "b", whole: true, failed: [""], checked: null },
    ]);
    expect(two.units.map((unit) => [unit.unit, unit.failed])).toEqual([
      ["a", []],
      ["b", [""]],
    ]);
    expect(two.by).toEqual(["run000000001", "run000000002"]);
    const full = addToBaseRecord(
      null,
      at,
      Array.from({ length: BASE_RECORD_LIMITS.units + 5 }, (_, i) => ({ unit: `u${i}`, whole: false, failed: ["t".repeat(300)], checked: null })),
    );
    expect(full.units.length).toBeLessThanOrEqual(BASE_RECORD_LIMITS.units);
    expect(new TextEncoder().encode(JSON.stringify(full)).length).toBeLessThanOrEqual(BASE_RECORD_LIMITS.bytes);
    // Read back only for the repository and commit it is for.
    expect(readBaseRecord(two, at.repo, at.commit)?.units).toHaveLength(2);
    expect(readBaseRecord(two, "o/other", at.commit)).toBeNull();
    expect(readBaseRecord(two, at.repo, "b".repeat(40))).toBeNull();
  });
});
