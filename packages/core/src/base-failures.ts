import { isRecord } from "./hmac";

/**
 * What a repository's tests did on one base commit, as runs found it, kept so the next run on the
 * same commit need not find it again (the worker's steps/tests.ts, the control function's
 * base-failures.ts). When the full suite fails on a change, the failing tests run again on the
 * base commit to tell old failures from new; on a busy default branch the same old failures were
 * proven again on every pull request.
 *
 * A unit is a test file (Jest) or a package (Go), as TestFailure names it. For each, the record
 * says which of its tests were run on the base (`checked`, or null for all of it), and which of
 * those failed there (`failed`, "" for the unit as a whole). Nothing else: whether a test is flaky
 * is a fact about a change, not about the base, so it is decided afresh by every run.
 *
 * Who may write one: only the worker's runner, after it ran the units on the base commit itself,
 * in a copy and a home folder that nothing of the agent's had touched (see checkOnBase). The agent
 * holds no run token, so it cannot reach the control function. A record is used only for the same
 * repository (the run token's, never the body's) and the exact same commit, and can only ever
 * move a failure from "new" to "already failing" when that base run showed the same test failing.
 */

export const BASE_RECORD_LIMITS = {
  /** Units kept for one commit. More than any real suite fails at once. */
  units: 200,
  /** Test names kept for one unit, failed and checked each. */
  tests: 100,
  /** A unit's name, or a test's. */
  name: 400,
  /** The whole record, as JSON. */
  bytes: 64_000,
  /** The runs named as having written it. */
  by: 20,
} as const;

export interface BaseUnitVerdict {
  unit: string;
  /** It failed as a whole on the base: it did not load or build, or failed outside its tests. */
  whole: boolean;
  /** The tests of it that failed on the base. */
  failed: string[];
  /** The tests of it that ran on the base; null: all of them (the whole file or package ran). */
  checked: string[] | null;
}

export interface BaseRecord {
  v: 1;
  /** owner/name, from the run token. */
  repo: string;
  commit: string;
  units: BaseUnitVerdict[];
  /** The runs that wrote it, newest last. */
  by: string[];
}

const isName = (value: unknown): value is string =>
  typeof value === "string" && value.length <= BASE_RECORD_LIMITS.name && !/[\u0000-\u001f\u007f]/.test(value);

const names = (value: unknown, empty: boolean): string[] | null => {
  if (!Array.isArray(value) || value.length > BASE_RECORD_LIMITS.tests) return null;
  if (!value.every((one) => isName(one) && (empty || one !== ""))) return null;
  return [...new Set(value as string[])];
};

/** A unit's verdict, checked; null when it has any other shape. */
export function readBaseUnit(value: unknown): BaseUnitVerdict | null {
  if (!isRecord(value) || !isName(value.unit) || value.unit === "" || typeof value.whole !== "boolean") return null;
  const failed = names(value.failed, true);
  const checked = value.checked === null ? null : names(value.checked, false);
  if (failed === null || (value.checked !== null && checked === null)) return null;
  return { unit: value.unit, whole: value.whole, failed, checked };
}

/** Verdicts, checked: each must be one, the units each named once, within the limits. Null when they are not. */
export function readBaseUnits(value: unknown): BaseUnitVerdict[] | null {
  if (!Array.isArray(value) || value.length > BASE_RECORD_LIMITS.units) return null;
  const units: BaseUnitVerdict[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const unit = readBaseUnit(entry);
    if (unit === null || seen.has(unit.unit)) return null;
    seen.add(unit.unit);
    units.push(unit);
  }
  return units;
}

/** A kept record, checked against the repository and commit it is read for. Null when it is not one. */
export function readBaseRecord(value: unknown, repo: string, commit: string): BaseRecord | null {
  if (!isRecord(value) || value.v !== 1 || value.repo !== repo || value.commit !== commit) return null;
  const units = readBaseUnits(value.units);
  if (units === null) return null;
  const by = Array.isArray(value.by) ? value.by.filter((one): one is string => isName(one)).slice(-BASE_RECORD_LIMITS.by) : [];
  return { v: 1, repo, commit, units, by };
}

/**
 * The record with a run's verdicts added: a unit it ran takes the place of what was kept for it.
 * Units beyond the limits are left out: the kept ones stay first.
 */
export function addToBaseRecord(
  kept: BaseRecord | null,
  at: { repo: string; commit: string; runId: string },
  units: readonly BaseUnitVerdict[],
): BaseRecord {
  const byUnit = new Map((kept?.units ?? []).map((unit) => [unit.unit, unit]));
  for (const unit of units) {
    if (byUnit.has(unit.unit) || byUnit.size < BASE_RECORD_LIMITS.units) byUnit.set(unit.unit, unit);
  }
  const record: BaseRecord = {
    v: 1,
    repo: at.repo,
    commit: at.commit,
    units: [...byUnit.values()],
    by: [...(kept?.by ?? []).filter((one) => one !== at.runId), at.runId].slice(-BASE_RECORD_LIMITS.by),
  };
  // Within its size: the newest units are let go first.
  while (record.units.length > 0 && new TextEncoder().encode(JSON.stringify(record)).length > BASE_RECORD_LIMITS.bytes) {
    record.units.pop();
  }
  return record;
}

/**
 * Whether a run on the base showed this failure too: its test failed there (or a test it is part
 * of, Go's subtests), or the unit failed as a whole. Undefined when the record cannot say: the
 * unit was not run there, or not this test of it. Then the base must be asked.
 */
export function failedOnBase(verdict: BaseUnitVerdict | undefined, test: string): boolean | undefined {
  if (verdict === undefined) return undefined;
  if (verdict.whole) return true;
  const fails = (name: string) => name === test || (test !== "" && name !== "" && test.startsWith(`${name}/`));
  if (verdict.failed.some(fails)) return true;
  if (verdict.checked === null) return false;
  // Go's -run takes top-level tests: a subtest is checked when its top-level test was.
  const top = test.split("/")[0] ?? "";
  return test !== "" && verdict.checked.includes(top) ? false : undefined;
}
