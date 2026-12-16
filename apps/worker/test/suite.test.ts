import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunInput } from "@autopilot/core";
import { exec, type Exec, type ExecOptions } from "../src/exec";
import { RunLog } from "../src/log";
import { pullBody, type AgentReport, type ReviewNote } from "../src/prompt";
import type { StepKit } from "../src/steps/kit";
import {
  GoReport,
  INSTALL,
  MIGRATIONS,
  OWN_DATABASE,
  SUITE,
  failedAsWhole,
  OWN_DATABASE_FILE,
  classify,
  ownDatabaseFlags,
  ownDatabaseProgram,
  readJestReport,
  testTheChange,
  testsFixPrompt,
  testsLine,
  withOwnDatabase,
  type BaseVerdict,
  type TestFailure,
  type TestsOutcome,
} from "../src/steps/tests";

/**
 * Autopilot's own run of a repository's whole test suite (steps/tests.ts): how Jest's and Go's
 * results are read, which failures are old, and what the pull request, the ticket and Claude
 * Code are told. The runs themselves, the fix loop and the screen are in runner.test.ts.
 */

const failure = (unit: string, test: string, output = ""): TestFailure => ({ unit, test, output });
const verdict = (whole: boolean, ...failed: string[]): BaseVerdict => ({ whole, failed: new Set(failed) });

describe("which failures are old", () => {
  it("calls a failure old only when the base fails the same test, a test it is part of, or the whole unit", () => {
    const base = new Map<string, BaseVerdict>([
      ["src/a.test.js", verdict(false, "group renders")],
      ["src/broken.test.js", verdict(true, "")],
      ["github.com/x/pkg", verdict(false, "TestA")],
      [INSTALL, verdict(true, "")],
      [MIGRATIONS, verdict(false)],
    ]);
    const failures = [
      failure("src/a.test.js", "group renders"),
      failure("src/a.test.js", "group links"),
      // The file would not load with the change, but it ran on the base: the change broke it.
      failure("src/a.test.js", ""),
      failure("src/broken.test.js", ""),
      failure("src/broken.test.js", "anything in it"),
      failure("github.com/x/pkg", "TestA/case_one"),
      failure("github.com/x/pkg", "TestAB"),
      failure("github.com/x/pkg", "TestB"),
      // Not on the base at all, or never run there.
      failure("src/new.test.js", "new"),
      failure("github.com/x/other", ""),
      failure(INSTALL, ""),
      failure(MIGRATIONS, ""),
    ];
    const { added, old } = classify(failures, base);
    expect(old.map((one) => [one.unit, one.test])).toEqual([
      ["src/a.test.js", "group renders"],
      ["src/broken.test.js", ""],
      ["src/broken.test.js", "anything in it"],
      ["github.com/x/pkg", "TestA/case_one"],
      [INSTALL, ""],
    ]);
    expect(added.map((one) => [one.unit, one.test])).toEqual([
      ["src/a.test.js", "group links"],
      ["src/a.test.js", ""],
      ["github.com/x/pkg", "TestAB"],
      ["github.com/x/pkg", "TestB"],
      ["src/new.test.js", "new"],
      ["github.com/x/other", ""],
      [MIGRATIONS, ""],
    ]);
  });
});

describe("Jest's report", () => {
  const root = "/work/run-1/agent/repo";
  const report = {
    numPassedTests: 1,
    numFailedTests: 1,
    testResults: [
      {
        name: `${root}/src/a.test.js`,
        status: "failed",
        message: "",
        assertionResults: [
          { ancestorTitles: ["group"], fullName: "group renders", title: "renders", status: "passed", failureMessages: [] },
          {
            ancestorTitles: ["group"],
            fullName: "group links",
            title: "links",
            status: "failed",
            failureMessages: ["\u001b[31mError: expected 2\u001b[39m\n    at src/a.test.js:4:1"],
          },
        ],
      },
      {
        name: `${root}/src/broken.test.js`,
        status: "failed",
        message: "  ● Test suite failed to run\n\n    SyntaxError: Unexpected token (3:1)",
        assertionResults: [],
      },
      {
        name: `${root}/src/later.test.js`,
        status: "passed",
        message: "",
        assertionResults: [
          { fullName: "later one", title: "one", status: "pending", failureMessages: [] },
          { fullName: "later two", title: "two", status: "todo", failureMessages: [] },
        ],
      },
    ],
  };

  it("names each failed test by its file and full name, and a file that would not load as a whole", () => {
    const read = readJestReport(JSON.stringify(report), root)!;
    expect(read.counts).toEqual({ passed: 1, failed: 2, skipped: 2 });
    expect(read.failed).toEqual([
      failure("src/a.test.js", "group links", "Error: expected 2\n    at src/a.test.js:4:1"),
      failure("src/broken.test.js", "", "  ● Test suite failed to run\n\n    SyntaxError: Unexpected token (3:1)"),
    ]);
    // How each file fared, for a run on the base.
    expect(read.units.get("src/a.test.js")).toEqual(verdict(false, "group links"));
    expect(read.units.get("src/broken.test.js")).toEqual(verdict(true, ""));
    expect(read.units.get("src/later.test.js")).toEqual(verdict(false));
  });

  it("cleans what the tests printed, and reads nothing that is not a report", () => {
    const read = readJestReport(JSON.stringify(report), root, (text) => text.replace("expected 2", "[cleaned]"))!;
    expect(read.failed[0]!.output).toContain("[cleaned]");
    for (const text of ["", "not json", "[]", '{"testResults": 3}']) expect(readJestReport(text, root)).toBeNull();
  });

  it("says whether Jest found the run as a whole a success: not when it says so, though no test failed", () => {
    expect(readJestReport(JSON.stringify(report), root)!.success).toBe(true);
    const passing = { ...report, testResults: [report.testResults[2]] };
    const missed = readJestReport(JSON.stringify({ ...passing, success: false }), root)!;
    expect(missed.success).toBe(false);
    expect(missed.failed).toEqual([]);
  });
});

describe("a suite that fails as a whole", () => {
  const passed = { counts: { passed: 3, failed: 0, skipped: 0 }, failed: [], units: new Map([["src/a.test.js", verdict(false)]]) };
  const said = 'No test failed, but Jest ended with status 1. It said:\nJest: "global" coverage threshold for lines (80%) not met: 52.5%';

  it("fails, in the suite's own words, when no test failed and the suite did not succeed", () => {
    const read = failedAsWhole(passed, true, said);
    expect(read.failed).toEqual([failure(SUITE, "", said)]);
    expect(read.counts).toEqual({ passed: 3, failed: 1, skipped: 0 });
    expect(read.units.get(SUITE)).toEqual(verdict(true, ""));
    expect(read.units.get("src/a.test.js")).toEqual(verdict(false));
  });

  it("stays as it is when it succeeded, or when a failing test explains why it did not", () => {
    expect(failedAsWhole(passed, false, said)).toBe(passed);
    const broken = { ...passed, counts: { passed: 2, failed: 1, skipped: 0 }, failed: [failure("src/a.test.js", "renders")] };
    expect(failedAsWhole(broken, true, said)).toBe(broken);
  });

  it("is said to the ticket and to Claude Code by what the suite said", () => {
    const whole = failure(SUITE, "", said);
    expect(testsLine(outcome({ counts: { passed: 3, failed: 1, skipped: 0 }, added: [whole] }))).toBe(
      "Tests: 1 fails because of the change: (the suite as a whole).",
    );
    const prompt = testsFixPrompt(INPUT, "npm test", [whole], "0123456789ab");
    expect(prompt).toContain('unit="(the suite as a whole)" test=""');
    expect(prompt).toContain("coverage threshold for lines (80%) not met: 52.5%");
  });
});

describe("go test -json", () => {
  // As go test printed it for a module of five packages (Go 1.26, in the worker image).
  const events = [
    { ImportPath: "example.com/m/bad [example.com/m/bad.test]", Action: "build-output", Output: "# example.com/m/bad [example.com/m/bad.test]\n" },
    { ImportPath: "example.com/m/bad [example.com/m/bad.test]", Action: "build-output", Output: "bad/bad.go:2:23: undefined: undefinedThing\n" },
    { ImportPath: "example.com/m/bad [example.com/m/bad.test]", Action: "build-fail" },
    { Action: "start", Package: "example.com/m/bad" },
    { Action: "output", Package: "example.com/m/bad", Output: "FAIL\texample.com/m/bad [build failed]\n" },
    { Action: "fail", Package: "example.com/m/bad", Elapsed: 0.003, FailedBuild: "example.com/m/bad [example.com/m/bad.test]" },
    { Action: "start", Package: "example.com/m/broken" },
    { Action: "start", Package: "example.com/m/ok" },
    { Action: "output", Package: "example.com/m/broken", Output: "exit status 3\n" },
    { Action: "output", Package: "example.com/m/broken", Output: "FAIL\texample.com/m/broken\t0.017s\n" },
    { Action: "fail", Package: "example.com/m/broken", Elapsed: 0.019 },
    { Action: "run", Package: "example.com/m/ok", Test: "TestPass" },
    { Action: "output", Package: "example.com/m/ok", Test: "TestPass", Output: "=== RUN   TestPass\n" },
    { Action: "output", Package: "example.com/m/ok", Test: "TestPass", Output: "--- PASS: TestPass (0.00s)\n" },
    { Action: "pass", Package: "example.com/m/ok", Test: "TestPass", Elapsed: 0 },
    { Action: "run", Package: "example.com/m/ok", Test: "TestFail" },
    { Action: "output", Package: "example.com/m/ok", Test: "TestFail", Output: "=== RUN   TestFail\n" },
    { Action: "run", Package: "example.com/m/ok", Test: "TestFail/first_case" },
    { Action: "output", Package: "example.com/m/ok", Test: "TestFail/first_case", Output: "=== RUN   TestFail/first_case\n" },
    { Action: "output", Package: "example.com/m/ok", Test: "TestFail/first_case", Output: "    ok_test.go:5: boom\n" },
    { Action: "output", Package: "example.com/m/ok", Test: "TestFail/first_case", Output: "--- FAIL: TestFail/first_case (0.00s)\n" },
    { Action: "fail", Package: "example.com/m/ok", Test: "TestFail/first_case", Elapsed: 0 },
    { Action: "run", Package: "example.com/m/ok", Test: "TestFail/second" },
    { Action: "pass", Package: "example.com/m/ok", Test: "TestFail/second", Elapsed: 0 },
    { Action: "output", Package: "example.com/m/ok", Test: "TestFail", Output: "--- FAIL: TestFail (0.00s)\n" },
    { Action: "fail", Package: "example.com/m/ok", Test: "TestFail", Elapsed: 0 },
    { Action: "run", Package: "example.com/m/ok", Test: "TestSkip" },
    { Action: "output", Package: "example.com/m/ok", Test: "TestSkip", Output: "    ok_test.go:8: TEST_DATABASE_URL not set\n" },
    { Action: "skip", Package: "example.com/m/ok", Test: "TestSkip", Elapsed: 0 },
    { Action: "output", Package: "example.com/m/ok", Output: "FAIL\texample.com/m/ok\t0.026s\n" },
    { Action: "fail", Package: "example.com/m/ok", Elapsed: 0.028 },
    { Action: "start", Package: "example.com/m/panicky" },
    { Action: "run", Package: "example.com/m/panicky", Test: "TestBoom" },
    { Action: "output", Package: "example.com/m/panicky", Test: "TestBoom", Output: "--- FAIL: TestBoom (0.00s)\n" },
    { Action: "output", Package: "example.com/m/panicky", Test: "TestBoom", Output: "panic: assignment to entry in nil map [recovered, repanicked]\n" },
    { Action: "fail", Package: "example.com/m/panicky", Test: "TestBoom", Elapsed: 0 },
    { Action: "output", Package: "example.com/m/panicky", Output: "FAIL\texample.com/m/panicky\t0.030s\n" },
    { Action: "fail", Package: "example.com/m/panicky", Elapsed: 0.033 },
    { Action: "start", Package: "example.com/m/none" },
    { Action: "output", Package: "example.com/m/none", Output: "?   \texample.com/m/none\t[no test files]\n" },
    { Action: "skip", Package: "example.com/m/none", Elapsed: 0 },
  ];
  const text = `go: downloading example.com/dep v1.0.0\n${events.map((event) => JSON.stringify(event)).join("\n")}\n`;

  it("reads each test and each package that failed outside its tests, as the lines come in any pieces", () => {
    const report = new GoReport();
    const bytes = Buffer.from(text, "utf8");
    for (let at = 0; at < bytes.length; at += 37) report.push(bytes.subarray(at, at + 37));
    const read = report.finish();

    expect(report.packages).toBe(5);
    // Subtests count; a parent failed by its subtest is not a failure of its own.
    expect(read.counts).toEqual({ passed: 2, failed: 4, skipped: 1 });
    expect(read.failed.map((one) => [one.unit, one.test])).toEqual([
      ["example.com/m/bad", ""],
      ["example.com/m/broken", ""],
      ["example.com/m/ok", "TestFail/first_case"],
      ["example.com/m/panicky", "TestBoom"],
    ]);
    const output = (unit: string) => read.failed.find((one) => one.unit === unit)!.output;
    expect(output("example.com/m/bad")).toContain("bad/bad.go:2:23: undefined: undefinedThing");
    expect(output("example.com/m/broken")).toContain("exit status 3");
    expect(output("example.com/m/ok")).toContain("ok_test.go:5: boom");
    expect(output("example.com/m/panicky")).toContain("panic: assignment to entry in nil map");
    expect(read.units.get("example.com/m/bad")).toEqual(verdict(true, ""));
    expect(read.units.get("example.com/m/ok")).toEqual(verdict(false, "TestFail/first_case"));
    expect(read.units.get("example.com/m/none")).toEqual(verdict(false));
    // The screen gets what failed, as go says it, and the count.
    expect(read.tail.split("\n")).toEqual([
      "FAIL\texample.com/m/bad [build failed]",
      "FAIL\texample.com/m/broken\t0.017s",
      "--- FAIL: TestFail/first_case (0.00s)",
      "--- FAIL: TestFail (0.00s)",
      "FAIL\texample.com/m/ok\t0.026s",
      "--- FAIL: TestBoom (0.00s)",
      "panic: assignment to entry in nil map [recovered, repanicked]",
      "FAIL\texample.com/m/panicky\t0.030s",
      "2 passed, 4 failed, 1 skipped, in 5 packages",
    ]);
  });

  it("shows what go said when it tested nothing at all", () => {
    const report = new GoReport();
    report.push(Buffer.from("go: go.work requires go >= 1.99 (running go 1.26.11)\n"));
    const read = report.finish();
    expect(report.packages).toBe(0);
    expect(read.tail).toBe("go: go.work requires go >= 1.99 (running go 1.26.11)\n0 passed, 0 failed, 0 skipped, in 0 packages");
  });

  it("keeps what go said outside any test, for a run that fails with no test failing", () => {
    const report = new GoReport();
    report.push(Buffer.from(`${JSON.stringify({ Action: "start", Package: "example.com/m/ok" })}\n`));
    report.push(Buffer.from(`${JSON.stringify({ Action: "pass", Package: "example.com/m/ok", Test: "TestPass" })}\n`));
    report.push(Buffer.from("go: open /cover/profile.out: permission denied\n"));
    const read = report.finish();
    expect(read.failed).toEqual([]);
    expect(report.printed).toBe("go: open /cover/profile.out: permission denied");
  });
});

const INPUT: RunInput = {
  runId: "run12345",
  issue: {
    id: "issue-uuid-1",
    key: "ENG-42",
    title: "[FE-web] Replace manifest placeholders",
    description: "Set short_name and name to Acme.",
    url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
  },
  repo: { owner: "acme", name: "site", cloneUrl: "https://github.com/acme/site.git", defaultBranch: "main" },
  branch: "autopilot/eng-42-replace-manifest-placeholders",
  github: { token: "ghs_x", expiresAt: "2030-01-01T00:00:00Z" },
  author: { name: "bot", email: "bot@example.com" },
};

const outcome = (change: Partial<Omit<TestsOutcome, "line">> = {}): TestsOutcome => {
  const result = {
    command: "npm test -- --ci --forceExit",
    counts: { passed: 5249, failed: 4, skipped: 0 },
    added: [],
    old: [],
    flaky: [],
    fixes: 0,
    baseName: "main",
    ...change,
  };
  return { ...result, line: testsLine(result) };
};

describe("what is said of the tests", () => {
  const old = [
    failure("__tests__/hooks/search/useSearch.test.ts", "useSearch recovery failed (terminal) tap regenerates"),
    failure("__tests__/utils/sessionRsvp.test.ts", "sessionRsvp words accepted tag shows the deadline"),
  ];

  it("gives the ticket one line: passed, old failures apart, or what the change broke", () => {
    expect(outcome({ counts: { passed: 823, failed: 0, skipped: 0 } }).line).toBe("Tests: all 823 tests passed.");
    expect(outcome({ counts: { passed: 823, failed: 0, skipped: 0 }, fixes: 1 }).line).toBe("Tests: all 823 tests passed after 1 fix.");
    expect(outcome({ old }).line).toBe("Tests: none fails because of the change; 2 already fail on main.");
    expect(outcome({ added: [failure("pkg", "TestA")], old: old.slice(0, 1), fixes: 2, note: "Still failing after 2 fixes." }).line).toBe(
      "Tests: 1 fails because of the change after 2 fixes: pkg: TestA. 1 already fails on main. Still failing after 2 fixes.",
    );
    expect(outcome({ added: [failure("pkg", "TestA")], fixes: 1, untested: true, note: "No time was left." }).line).toBe(
      "Tests: 1 fails because of the change before the last fix: pkg: TestA. No time was left.",
    );
    const many = Array.from({ length: 12 }, (_, i) => failure(`f${i}.test.js`, ""));
    expect(outcome({ added: many }).line).toBe(
      `Tests: 12 fail because of the change: ${many.slice(0, 10).map((one) => one.unit).join("; ")}; and 2 more.`,
    );
    expect(outcome({ counts: null, note: "No time was left to run them." }).line).toBe("Tests: not run. No time was left to run them.");
    // A test that failed in the full run and passed alone is said apart, and is not the change's.
    const flaky = [failure("src/pages/__tests__/phone.test.jsx", "verifies the code")];
    expect(outcome({ flaky }).line).toBe("Tests: none fails because of the change; 1 failed in the full run but passed when run again alone.");
    expect(outcome({ old, flaky }).line).toBe(
      "Tests: none fails because of the change; 2 already fail on main; 1 failed in the full run but passed when run again alone.",
    );
    expect(outcome({ added: [failure("pkg", "TestA")], old: old.slice(0, 1), flaky }).line).toBe(
      "Tests: 1 fails because of the change: pkg: TestA. 1 already fails on main. 1 failed in the full run but passed when run again alone.",
    );
  });

  const report: AgentReport = { outcome: "done", summary: "Changed the tag.", checks: "npm test: passed", questions: [] };
  const review: ReviewNote = { ran: false, reason: "later" };
  const clean = (text: string, max: number) => text.slice(-max);

  it("gives the pull request a Tests part: the command, the counts, and old failures listed apart", () => {
    const body = pullBody(INPUT, report, review, clean, [], [], outcome({ old, counts: { passed: 5249, failed: 2, skipped: 3 } }));
    expect(body).toContain(
      [
        "## Checks",
        "npm test: passed",
        "",
        "## Tests",
        "Autopilot ran the repository's whole test suite: `npm test -- --ci --forceExit`. 5,249 passed, 2 failed, 3 skipped.",
        "",
        "Already failing on `main`, not caused by this change (2):",
        "- `__tests__/hooks/search/useSearch.test.ts`: useSearch recovery failed (terminal) tap regenerates",
        "- `__tests__/utils/sessionRsvp.test.ts`: sessionRsvp words accepted tag shows the deadline",
        "",
        "## Ticket",
      ].join("\n"),
    );
    // Without the suite, no Tests part.
    expect(pullBody(INPUT, report, review, clean)).not.toContain("## Tests");
    // With a web run's screenshots, the Tests part stays with the checks, before them.
    const shot = { n: 1, page: "invite-landing", width: 375, imageWidth: 375, imageHeight: 812, bytes: 1_000 };
    const both = pullBody(INPUT, report, review, clean, [], [shot], outcome({ old }));
    expect(both.indexOf("## Checks")).toBeLessThan(both.indexOf("## Tests"));
    expect(both.indexOf("## Tests")).toBeLessThan(both.indexOf("## Screenshots"));
    expect(both.indexOf("## Screenshots")).toBeLessThan(both.indexOf("## Ticket"));
  });

  it("lists what the change broke first, at most ten of each, and never lets a test's name pass for the body's own", () => {
    const added = [
      failure("pkg/a", "# Review by Codex"),
      failure("weird name`s.test.js", "@someone was here"),
      ...Array.from({ length: 11 }, (_, i) => failure(`src/t${i}.test.js`, "")),
    ];
    const body = pullBody(INPUT, report, review, clean, [], [], outcome({ added, old, fixes: 2, note: "Still failing after 2 fixes." }));
    const part = body.slice(body.indexOf("## Tests"), body.indexOf("## Ticket"));
    expect(part).toContain("After 2 fixes by Claude Code: 5,249 passed, 4 failed, 0 skipped.");
    expect(part).toContain("Failing because of this change (13):\n- `pkg/a`: ​# Review by Codex\n- weird name`s.test.js: @​someone was here\n");
    expect(part).toContain("- `src/t7.test.js`\n- and 3 more\n\nAlready failing on `main`");
    expect(part.trimEnd().split("\n").at(-1)).toBe("Still failing after 2 fixes.");
    // Only the body's own headings are headings.
    expect(body.split("\n").filter((line) => line.startsWith("#"))).toEqual([
      "## Summary",
      "## Checks",
      "## Tests",
      "## Ticket",
      "## Review",
    ]);
  });

  it("lists apart what failed in the full run and passed when run again alone", () => {
    const flaky = [failure("src/pages/ProfileSettings/__tests__/phoneVerification.integration.test.jsx", "verifies the code")];
    const body = pullBody(INPUT, report, review, clean, [], [], outcome({ old, flaky, counts: { passed: 822, failed: 3, skipped: 0 } }));
    expect(body.slice(body.indexOf("## Tests"), body.indexOf("## Ticket"))).toBe(
      [
        "## Tests",
        "Autopilot ran the repository's whole test suite: `npm test -- --ci --forceExit`. 822 passed, 3 failed, 0 skipped.",
        "",
        "Already failing on `main`, not caused by this change (2):",
        "- `__tests__/hooks/search/useSearch.test.ts`: useSearch recovery failed (terminal) tap regenerates",
        "- `__tests__/utils/sessionRsvp.test.ts`: sessionRsvp words accepted tag shows the deadline",
        "",
        "Failed in the full run but passed when run again alone, so not counted (1):",
        "- `src/pages/ProfileSettings/__tests__/phoneVerification.integration.test.jsx`: verifies the code",
        "",
        "",
      ].join("\n"),
    );
  });

  it("says which database the tests had, when the suite has one", () => {
    const tested = (database: TestsOutcome["database"]) => {
      const body = pullBody(INPUT, report, review, clean, [], [], outcome({ command: "go test -p 2 ./...", database, counts: { passed: 1780, failed: 0, skipped: 1 } }));
      return body.slice(body.indexOf("## Tests"), body.indexOf("## Ticket")).split("\n")[1];
    };
    expect(tested({ migrations: "pkg/auth/migrations", each: "package" })).toBe(
      "Autopilot ran the repository's whole test suite: `go test -p 2 ./...`, each package with a fresh database of its own, migrated from `pkg/auth/migrations`. 1,780 passed, 0 failed, 1 skipped.",
    );
    expect(tested({ migrations: "db/migrations", each: "run" })).toBe(
      "Autopilot ran the repository's whole test suite: `go test -p 2 ./...`, with a fresh database, migrated from `db/migrations`. 1,780 passed, 0 failed, 1 skipped.",
    );
    expect(tested(undefined)).toBe("Autopilot ran the repository's whole test suite: `go test -p 2 ./...`. 1,780 passed, 0 failed, 1 skipped.");
  });

  it("says so when the suite gave no result", () => {
    const body = pullBody(INPUT, report, review, clean, [], [], outcome({ counts: null, note: "No time was left to run them." }));
    expect(body).toContain(
      "## Tests\nAutopilot ran the repository's whole test suite: `npm test -- --ci --forceExit`. It gave no result. No time was left to run them.\n",
    );
  });

  it("shows Claude Code what its change broke, as data, with the rules of a fix", () => {
    const mark = "0123456789ab";
    const failures = Array.from({ length: 12 }, (_, i) => failure(`src/t${i}.test.js`, `case "${i}"`, i === 0 ? "Error: expected 1" : ""));
    const prompt = testsFixPrompt(INPUT, "CI=true npm test", failures, mark);
    expect(prompt).toContain("Autopilot then ran the repository's whole test suite on it (CI=true npm test)");
    expect(prompt).toContain(
      `<failed-test-${mark} unit="src/t0.test.js" test="case '0'">\n<output-${mark} note="the end only">\nError: expected 1\n</output-${mark}>\n</failed-test-${mark}>`,
    );
    expect(prompt).toContain(`<failed-test-${mark} unit="src/t1.test.js" test="case '1'">\n(it printed nothing)\n</failed-test-${mark}>`);
    // Ten shown in full; the rest by name.
    expect(prompt.match(new RegExp(`<failed-test-${mark} `, "g"))).toHaveLength(10);
    expect(prompt).toContain("2 more failed as well:\n- src/t10.test.js: case '10'\n- src/t11.test.js: case '11'");
    expect(prompt).toContain("Do not skip, delete or weaken a test");
    expect(prompt).toContain("Tests that also fail without your change are not yours to fix.");
    expect(prompt).toContain("- outcome: done, or cannot_do.");
  });
});

describe("the go test Claude Code runs", () => {
  const PSQL = "/usr/lib/postgresql/16/bin/psql";
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  /** A folder of the runner's, as the run's own is: open to pass through, written only by its owner. */
  function runnerFolder(prefix = path.join(tmpdir(), "apo-")): string {
    const folder = mkdtempSync(prefix);
    chmodSync(folder, 0o755);
    folders.push(folder);
    return folder;
  }
  /** What ownDatabaseFlags needs of the runner, with go answering as `go` says. */
  function kitWith(go: (options: ExecOptions) => Promise<{ code: number; stdout: string }>) {
    const calls: { command: string; args: readonly string[]; options: ExecOptions }[] = [];
    const log = new RunLog(() => 0, () => undefined);
    const exec: Exec = async (command, args, options) => {
      calls.push({ command, args, options });
      const said = await go(options);
      return { signal: null, raw: Buffer.from(said.stdout), stderr: "", timedOut: false, truncated: false, ...said };
    };
    const kit = {
      ctx: { exec, log, path: "/usr/local/bin:/usr/bin:/bin", agent: { uid: 1001, gid: 1001, home: "/home/agent" } },
      within: (ms: number) => ms,
      describe: (error: unknown) => (error instanceof Error ? error.message : "unknown"),
    } as unknown as StepKit;
    return { kit, calls, log };
  }

  it("adds its -exec to the flags GOFLAGS held, in place of an -exec of theirs", () => {
    const program = "/work/run-abc123/autopilot-own-database";
    expect(withOwnDatabase("", program)).toBe(`-exec=${program}`);
    expect(withOwnDatabase("  -mod=mod\t-count=1 \n", program)).toBe(`-mod=mod -count=1 -exec=${program}`);
    expect(withOwnDatabase("-exec=/usr/local/bin/other -race --exec=/x -executor=kept", program)).toBe(`-race -executor=kept -exec=${program}`);
    expect(withOwnDatabase(`-exec=${program}`, program)).toBe(`-exec=${program}`);
  });

  it("is OWN_DATABASE as a program of its own, which runs anything but a package's tests as it is", () => {
    const program = ownDatabaseProgram(PSQL);
    const lines = program.split("\n");
    expect(lines[0]).toBe("#!/bin/bash");
    // go run takes GOFLAGS' -exec too; go test names a package's tests NAME.test.
    expect(lines[2]).toBe('case $1 in *.test) ;; *) exec "$@" ;; esac');
    // psql is named in the program: Claude Code's environment needs no more than GOFLAGS.
    expect(lines[3]).toBe(`AUTOPILOT_PSQL='${PSQL}'`);
    expect(program.endsWith(`\n${OWN_DATABASE}\n`)).toBe(true);
    expect(ownDatabaseProgram("/opt/it's/psql")).toContain("AUTOPILOT_PSQL='/opt/it'\\''s/psql'");
  });

  it("writes the program in the runner's folder, and keeps the flags Go's settings give the agent", async () => {
    const folder = runnerFolder();
    const { kit, calls } = kitWith(async () => ({ code: 0, stdout: "-mod=mod\n" }));
    const program = path.join(folder, OWN_DATABASE_FILE);
    expect(await ownDatabaseFlags(kit, PSQL, folder)).toBe(`-mod=mod -exec=${program}`);
    expect(readFileSync(program, "utf8")).toBe(ownDatabaseProgram(PSQL));
    // Anyone may read it and run it; only its owner, the runner, may change it.
    expect(statSync(program).mode & 0o777).toBe(0o755);
    // Go's settings, as the agent reads them: outside any module, with no GOFLAGS of the environment.
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect([call!.command, ...call!.args]).toEqual(["go", "env", "GOFLAGS"]);
    expect(call!.options).toMatchObject({ cwd: "/", uid: 1001, gid: 1001 });
    expect(call!.options.env).toEqual({ PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/home/agent", LANG: "C.UTF-8", GOTOOLCHAIN: "local" });
  });

  it("gives the -exec alone when Go cannot say what its settings hold", async () => {
    for (const go of [
      async () => ({ code: 1, stdout: "-mod=mod" }),
      async (): Promise<never> => {
        throw Object.assign(new Error("spawn go ENOENT"), { code: "ENOENT" });
      },
    ]) {
      const folder = runnerFolder();
      const { kit } = kitWith(go);
      expect(await ownDatabaseFlags(kit, PSQL, folder)).toBe(`-exec=${path.join(folder, OWN_DATABASE_FILE)}`);
    }
  });

  it("gives none when GOFLAGS could not name the program, or the program is there already", async () => {
    const spaced = runnerFolder(path.join(tmpdir(), "apo with space-"));
    const { kit, calls, log } = kitWith(async () => ({ code: 0, stdout: "" }));
    expect(await ownDatabaseFlags(kit, PSQL, spaced)).toBeUndefined();
    expect(existsSync(path.join(spaced, OWN_DATABASE_FILE))).toBe(false);
    expect(log.tail(2_000)).toContain(`Claude Code's tests share one database: GOFLAGS cannot name ${path.join(spaced, OWN_DATABASE_FILE)}`);
    // Never written over: whatever is there stays, and is not named.
    const folder = runnerFolder();
    writeFileSync(path.join(folder, OWN_DATABASE_FILE), "left here\n");
    expect(await ownDatabaseFlags(kit, PSQL, folder)).toBeUndefined();
    expect(readFileSync(path.join(folder, OWN_DATABASE_FILE), "utf8")).toBe("left here\n");
    expect(calls).toHaveLength(0);
  });
});

/**
 * A suite as testTheChange runs it, with a stand-in for Jest and for go that says what the
 * test asks it to (mode.txt). The run's clock jumps once the suite has run, so nothing after it
 * (the base, a fix) has time: each test sees one run of the suite, and what follows it.
 */
describe("a run of the suite", () => {
  let dir = "";
  const strays: number[] = [];
  afterEach(() => {
    for (const pid of strays.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ended already.
      }
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const FAKE_JEST = String.raw`
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const mode = readFileSync(path.join(here, "mode.txt"), "utf8").trim();
const out = process.argv.find((arg) => arg.startsWith("--outputFile=")).slice("--outputFile=".length);
if (mode.startsWith("stray")) {
  // A watcher the tests leave behind, still writing in the copy.
  const child = spawn(process.execPath, ["-e", "setInterval(() => require('fs').appendFileSync('stray.txt', 'x'), 10)"], { detached: true, stdio: "ignore" });
  child.unref();
  writeFileSync(path.join(here, "stray.pid"), String(child.pid));
}
const failing = mode.endsWith("fail");
const coverage = mode === "coverage";
const testResults = [{
  name: path.join(process.cwd(), "src/a.test.js"),
  status: failing ? "failed" : "passed",
  message: "",
  assertionResults: [{ fullName: "a works", title: "a works", status: failing ? "failed" : "passed", failureMessages: failing ? ["Error: a broke"] : [] }],
}];
writeFileSync(out, JSON.stringify({ success: !failing && !coverage, testResults }));
process.stderr.write("Tests: " + (failing ? 1 : 0) + " failed\n");
if (coverage) process.stderr.write('Jest: "global" coverage threshold for lines (80%) not met: 52.5%\n');
process.exit(failing || coverage ? 1 : 0);
`;

  const FAKE_GO = [
    "#!/bin/bash",
    'if [ "$1" = list ]; then echo example.com/m; exit 0; fi',
    `echo '${JSON.stringify({ Action: "start", Package: "example.com/m/ok" })}'`,
    `echo '${JSON.stringify({ Action: "pass", Package: "example.com/m/ok", Test: "TestPass" })}'`,
    `echo '${JSON.stringify({ Action: "pass", Package: "example.com/m/ok" })}'`,
    "echo 'go: writing coverage profile: open /cover/out: permission denied'",
    "exit 1",
    "",
  ].join("\n");

  function tester(mode: string, runner: "jest" | "go" = "jest") {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-suite-run-")));
    const repo = path.join(dir, "repo");
    const bin = path.join(dir, "bin");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(path.join(dir, "mode.txt"), mode);
    writeFileSync(path.join(dir, "fake-jest.mjs"), FAKE_JEST);
    writeFileSync(path.join(bin, "go"), FAKE_GO);
    chmodSync(path.join(bin, "go"), 0o755);
    let clock = Date.parse("2026-12-11T10:00:00Z");
    const order: string[] = [];
    const events: { title?: string; note?: string; bad?: boolean }[] = [];
    const log = new RunLog(() => clock, () => undefined);
    const run: Exec = async (command, args, options) => {
      const script = command === "bash" ? (args[1] ?? "") : "";
      const suite = script.includes("--outputFile") || script.includes("go test");
      if (suite) order.push("suite");
      const result = await exec(command, args, options);
      // Once the suite has run, no time is left for anything after it.
      if (suite) clock += 60 * 60_000;
      return result;
    };
    const kit = {
      ctx: { exec: run, log, path: `${bin}:${process.env.PATH ?? ""}`, agent: { home: dir, uid: undefined, gid: undefined }, now: () => clock },
      events: { emit: (event: { title?: string }) => events.push(event), phase: () => undefined },
      within: (ms: number) => ms,
      checkpoint: () => undefined,
      describe: (error: unknown) => String(error),
      // The runner's pkill of every process of the agent's: here, the stray the tests left.
      stopUser: async () => {
        order.push("stop");
        const file = path.join(dir, "stray.pid");
        if (!existsSync(file)) return;
        const pid = Number(readFileSync(file, "utf8"));
        strays.push(pid);
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Ended already.
        }
      },
    } as unknown as StepKit;
    const suite =
      runner === "jest"
        ? { runner: "jest" as const, command: `node ${path.join(dir, "fake-jest.mjs")}`, install: "true", minutes: 1 }
        : { runner: "go" as const, flags: "-p 2", minutes: 1 };
    const tested = () =>
      testTheChange(kit, {
        input: INPUT,
        suite,
        trusted: repo,
        agentRepo: repo,
        base: "0".repeat(40),
        baseName: "main",
        folder: path.join(dir, "tests"),
        database: null,
        until: clock + 60_000,
      });
    return { repo, order, events, tested };
  }

  it("fails a Jest run whose tests all passed but which ended with an error, in Jest's own words", async () => {
    const t = tester("coverage");
    const outcome = await t.tested();
    expect(outcome.added).toEqual([failure(SUITE, "", expect.stringContaining('coverage threshold for lines (80%) not met: 52.5%'))]);
    expect(outcome.added[0]!.output).toMatch(/^No test failed, but Jest ended with status 1\. It said:\n/);
    expect(outcome.line).toMatch(/^Tests: 1 fails because of the change: \(the suite as a whole\)\./);
    expect(t.events.map((event) => event.title)).not.toContain("All tests passed");
    expect(t.events.find((event) => event.title === "1 test fails because of the change")).toMatchObject({ bad: true });
  });

  it("fails a go test run whose tests all passed but which ended with an error, in go's own words", async () => {
    const t = tester("pass", "go");
    const outcome = await t.tested();
    expect(outcome.counts).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(outcome.added).toEqual([
      failure(SUITE, "", "No test failed, but go test ended with status 1. It said:\ngo: writing coverage profile: open /cover/out: permission denied"),
    ]);
    expect(t.events.map((event) => event.title)).not.toContain("All tests passed");
  });

  it("still passes a run that passed, and stops what it left running before the change is looked at again", async () => {
    const t = tester("stray-pass");
    const outcome = await t.tested();
    expect(outcome.added).toEqual([]);
    expect(t.events.map((event) => event.title)).toContain("All tests passed");
    await expectStrayStopped(t);
  });

  it("stops what a failing run left running too", async () => {
    const t = tester("stray-fail");
    const outcome = await t.tested();
    expect(outcome.added.map((one) => one.unit)).toEqual(["src/a.test.js"]);
    await expectStrayStopped(t);
  });

  /** Whether a process is gone, a zombie (ended, not yet reaped), or still running. */
  function stateOf(pid: number): "gone" | "zombie" | "alive" {
    try {
      process.kill(pid, 0);
    } catch {
      return "gone";
    }
    try {
      // Linux: the state follows the name, which is in parentheses and may hold spaces.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return "zombie";
    } catch {
      // No /proc (a Mac): an orphan there is reaped at once, so it would be gone.
    }
    return "alive";
  }

  async function expectStrayStopped(t: ReturnType<typeof tester>) {
    // Stopped once the suite ended, before testTheChange gave its outcome.
    expect(t.order).toEqual(["suite", "stop"]);
    const pid = Number(readFileSync(path.join(dir, "stray.pid"), "utf8"));
    // Gone, or a zombie: killed, and waiting for a parent to reap it. In a container whose first
    // process reaps no orphans, a killed orphan stays a zombie, and signal 0 still reaches it.
    let state = stateOf(pid);
    for (const until = Date.now() + 2_000; state === "alive" && Date.now() < until; state = stateOf(pid)) {
      await new Promise((done) => setTimeout(done, 20));
    }
    expect(state, `process ${pid} is still running after the stop`).not.toBe("alive");
    // And the copy no longer changes under the runner.
    const file = path.join(t.repo, "stray.txt");
    const size = existsSync(file) ? statSync(file).size : 0;
    await new Promise((done) => setTimeout(done, 100));
    expect(existsSync(file) ? statSync(file).size : 0).toBe(size);
  }
});
