import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EVENT_LIMITS,
  EVENT_LINE_BYTES,
  ANSWERS_HEADING,
  PHASES,
  MAX_CHANGED_FILES,
  answersIn,
  canStart,
  changedFiles,
  fitRunEvent,
  isFigmaApi,
  isFigmaMcp,
  isFigmaServer,
  judge,
  parseRunEventLine,
  readRunEvent,
  runNames,
  runSources,
  signRunToken,
  signTaskToken,
  startedByForTask,
  verifyRunToken,
  verifyTaskToken,
  type RunClaims,
  type RunEvent,
  type TaskClaims,
  RESUME_LIMITS,
  readKeptSession,
} from "../src";

const KEY = "k".repeat(40);
const NOW = 1_800_000_000;

const event = (change: Partial<RunEvent> = {}): RunEvent => ({
  v: 1,
  seq: 12,
  ts: "2026-12-05T10:00:00.000Z",
  runId: "3f9a1c2b7d4e",
  phase: 3,
  kind: "run",
  title: "TypeScript check found 2 errors",
  meta: "failed",
  code: "$ npx tsc --noEmit\nsrc/a.ts(1,1): error",
  bad: true,
  doing: "Reading the two errors",
  ...change,
});

describe("a live run's events", () => {
  it("reads a line the worker printed, as it was printed", () => {
    const line = JSON.stringify(event());
    expect(parseRunEventLine(line)).toEqual(event());
  });

  it("names seven phases, in the order the phase bar shows them", () => {
    expect(PHASES).toEqual([
      "Intake",
      "Clarify",
      "Plan review",
      "Implement",
      "CI checks",
      "Code review",
      "Merge",
    ]);
  });

  it("leaves out what a task printed that is not an event", () => {
    expect(parseRunEventLine("10:00:01 Cloned main at 0123456789ab")).toBeNull();
    expect(parseRunEventLine('{"v":1,"seq":1')).toBeNull();
    expect(parseRunEventLine(JSON.stringify({ ...event(), v: 2 }))).toBeNull();
    expect(parseRunEventLine(" " + JSON.stringify(event()))).toBeNull();
    expect(parseRunEventLine(JSON.stringify(event()).padEnd(EVENT_LINE_BYTES + 1, " "))).toBeNull();
  });

  it("refuses an event with a field it cannot show", () => {
    const bad: Partial<Record<keyof RunEvent, unknown>>[] = [
      { seq: 0 },
      { seq: 1.5 },
      { runId: "ENG-1" },
      { phase: 7 },
      { phase: -1 },
      { kind: "exec" },
      { title: "x".repeat(EVENT_LIMITS.title + 1) },
      { doing: undefined },
      { meta: 5 },
      { add: -1 },
      { bad: "yes" },
      { ts: "yesterday" },
      { pr: "https://evil.example.com/pull/1" },
      { pr: "javascript:alert(1)" },
    ];
    for (const change of bad) {
      expect(readRunEvent({ ...event(), ...change }), JSON.stringify(change)).toBeNull();
    }
  });

  it("asks each kind for what it must carry", () => {
    expect(readRunEvent(event({ kind: "plan" }))).toBeNull();
    expect(readRunEvent(event({ kind: "review" }))).toBeNull();
    expect(readRunEvent(event({ kind: "end" }))).toBeNull();
    const plan = event({
      kind: "plan",
      items: [
        { text: "Find the handler", status: "done" },
        { text: "Return 404", status: "active" },
      ],
    });
    expect(readRunEvent(plan)).toEqual(plan);
    expect(readRunEvent(event({ kind: "review", verdict: "approved", round: 1 }))).not.toBeNull();
    const end = event({
      kind: "end",
      status: "done",
      pr: "https://github.com/acme/site/pull/42",
    });
    expect(readRunEvent(end)).toEqual(end);
  });

  it("drops a field this version does not know, and keeps the rest", () => {
    expect(readRunEvent({ ...event(), colour: "red" })).toEqual(event());
  });

  it("keeps the names of what a run works on, and drops a bad name rather than the event", () => {
    const names = { ticket: "ENG-616", repo: "acme/site", branch: "autopilot/eng-616-fix-login" };
    const named = event(names);
    expect(parseRunEventLine(JSON.stringify(named))).toEqual(named);
    const bad: Partial<Record<keyof RunEvent, unknown>>[] = [
      { ticket: "eng-616" },
      { ticket: "ENG-616 " },
      { ticket: 616 },
      { ticket: "ENG-1234567" },
      { repo: "site" },
      { repo: "acme/site/pulls" },
      { repo: "<b>/x" },
      { branch: "" },
      { branch: "fix login" },
      { branch: "main\n" },
      { branch: `autopilot/${"x".repeat(200)}` },
    ];
    for (const change of bad) {
      expect(readRunEvent({ ...event(), ...change }), JSON.stringify(change)).toEqual(event());
    }
    // An end still ends the run, whatever it names.
    const end = event({ kind: "end", status: "done" });
    expect(readRunEvent({ ...end, ticket: "ENG-616", branch: "fix login" })).toEqual({ ...end, ticket: "ENG-616" });
    expect(runNames({ ticket: "ENG-1", repo: null, branch: ["main"] })).toEqual({ ticket: "ENG-1" });
  });

  it("keeps what a run works from, and drops a bad account of it rather than the event", () => {
    const from = { answers: 1, comments: 2, rules: "CLAUDE.md", figma: "not_ui" } as const;
    const cloned = event({ phase: 0, title: "Cloned web", from });
    expect(parseRunEventLine(JSON.stringify(cloned))).toEqual(cloned);
    expect(readRunEvent({ ...event(), from: { ...from, rules: null, figma: "design" } })?.from).toEqual({
      ...from,
      rules: null,
      figma: "design",
    });
    expect(runSources({ ...from, rules: ".claude/CLAUDE.md" })?.rules).toBe(".claude/CLAUDE.md");
    // However many the description holds: it is anyone's to fill.
    expect(runSources({ ...from, answers: 100, comments: 250 })).toEqual({ ...from, answers: 100, comments: 250 });
    const bad: unknown[] = [
      "CLAUDE.md",
      null,
      { ...from, answers: -1 },
      { ...from, answers: 1.5 },
      { ...from, comments: Number.MAX_SAFE_INTEGER + 1 },
      { ...from, comments: Number.POSITIVE_INFINITY },
      { ...from, comments: "2" },
      { ...from, rules: "" },
      { ...from, rules: "../CLAUDE.md" },
      { ...from, rules: "/etc/passwd" },
      { ...from, rules: "<b>.md" },
      { ...from, figma: "maybe" },
      { answers: 1, comments: 2, rules: "CLAUDE.md" },
    ];
    for (const value of bad) {
      expect(readRunEvent({ ...event(), from: value }), JSON.stringify(value)).toEqual(event());
    }
  });

  it("keeps every file of a collected change, and drops a bad or partial list rather than the event", () => {
    const files = [
      { file: "__tests__/utils/joinCode.test.ts", add: 44, del: 0 },
      { file: "logo.png" },
    ];
    const collected = event({ title: "Collected the change: 2 files", files });
    expect(parseRunEventLine(JSON.stringify(collected))).toEqual(collected);
    expect(changedFiles([])).toEqual([]);
    // As many as a change may touch, and no more.
    expect(EVENT_LIMITS.files).toBe(MAX_CHANGED_FILES);
    const many = Array.from({ length: EVENT_LIMITS.files + 1 }, (_, index) => ({ file: `f${index}.ts`, add: 1, del: 0 }));
    expect(changedFiles(many.slice(0, EVENT_LIMITS.files))).toHaveLength(EVENT_LIMITS.files);
    const bad: unknown[] = [
      "a.ts",
      { file: "a.ts" },
      [{ file: "" }],
      [{ file: 7 }],
      [{ file: "a.ts", add: -1 }],
      [{ file: "a.ts", del: 1.5 }],
      [{ file: "a.ts", add: "3" }],
      [{ file: "x".repeat(EVENT_LIMITS.file + 1) }],
      [files[0], null],
      many,
    ];
    for (const value of bad) {
      expect(readRunEvent({ ...event(), files: value }), JSON.stringify(value).slice(0, 80)).toEqual(event());
    }
    // Cut to the limits, a list says every file by its whole path, or nothing: a part of it would
    // mislead, and two long paths cut to the same end would read as one file.
    expect(fitRunEvent(event({ files: many }))).not.toHaveProperty("files");
    const end = `${"d/".repeat(160)}end.ts`;
    const twoLong = [{ file: `a/${end}`, add: 1 }, { file: `b/${end}`, add: 2 }];
    expect(fitRunEvent(event({ files: twoLong }))).not.toHaveProperty("files");
    const short = [{ file: "a/end.ts", add: 1 }, { file: "b/end.ts", add: 2 }];
    expect(fitRunEvent(event({ files: short })).files).toEqual(short);
  });

  it("keeps the id a command's start and end share, and the end's word on whether it was cut short", () => {
    const started = event({ meta: "running", call: "c12" });
    expect(parseRunEventLine(JSON.stringify(started))).toEqual(started);
    for (const call of ["", "12", "c", "c1234567890", "C1", "c1 ", 7]) {
      expect(readRunEvent({ ...event(), call }), JSON.stringify(call)).toEqual(event());
    }
    const end = event({ kind: "end", status: "done", title: "Opened a pull request, then was stopped", cutShort: true });
    expect(parseRunEventLine(JSON.stringify(end))).toEqual(end);
    expect(readRunEvent({ ...end, cutShort: false })?.cutShort).toBe(false);
    // Only an end says it, and only as true or false.
    expect(readRunEvent({ ...end, cutShort: "yes" })).not.toHaveProperty("cutShort");
    expect(readRunEvent({ ...event(), cutShort: true })).not.toHaveProperty("cutShort");
  });

  it("keeps the mark of a command the worker ran itself, and only as true", () => {
    const ours = event({ meta: "running", call: "c900000001", code: "$ npm test", worker: true });
    expect(parseRunEventLine(JSON.stringify(ours))).toEqual(ours);
    for (const worker of [false, "true", 1]) {
      expect(readRunEvent({ ...event(), worker }), JSON.stringify(worker)).toEqual(event());
    }
  });

  it("counts the answers a description holds by their heading, and tells Figma's server", () => {
    const answer = (who: string) => [ANSWERS_HEADING, "", `From ${who}, in Autopilot, 7 Dec. Claude asked: ...`].join("\n");
    expect(answersIn("Fix the login.")).toBe(0);
    expect(answersIn(`Fix the login.\n\n${answer("a")}`)).toBe(1);
    expect(answersIn(`Fix the login.\n\n${answer("a")}\n\n${answer("b")}`)).toBe(2);
    // The heading as a line of its own, not words that quote it.
    expect(answersIn(`See "${ANSWERS_HEADING}" below.`)).toBe(0);
    expect(isFigmaServer({ id: "design", url: "https://mcp.figma.com/mcp" })).toBe(true);
    expect(isFigmaServer({ id: "figma", url: "https://example.com/mcp" })).toBe(true);
    expect(isFigmaServer({ id: "linear", url: "https://mcp.linear.app/mcp" })).toBe(false);
    expect(isFigmaServer({ id: "x", url: "https://mcp.figma.com.example.com/mcp" })).toBe(false);
    expect(isFigmaServer({ id: "x", url: "not a url" })).toBe(false);
    expect(isFigmaServer({ id: "design", url: "https://api.figma.com/" })).toBe(true);
    expect(isFigmaApi("https://api.figma.com/")).toBe(true);
    expect(isFigmaApi("https://api.figma.com/v1")).toBe(true);
    for (const url of ["https://mcp.figma.com/mcp", "http://api.figma.com/", "https://api.figma.com.example.com/", "not a url"]) {
      expect(isFigmaApi(url), url).toBe(false);
    }
    expect(isFigmaMcp("https://mcp.figma.com/mcp")).toBe(true);
    for (const url of ["https://api.figma.com/", "http://mcp.figma.com/mcp", "https://mcp.figma.com.example.com/mcp", "not a url"]) {
      expect(isFigmaMcp(url), url).toBe(false);
    }
  });

  it("is cut to the limits before it is printed: a command keeps its end", () => {
    const long = fitRunEvent(
      event({
        title: "t".repeat(500),
        code: `$ npm test\n${"x".repeat(10_000)}\nFAIL the last line`,
        items: Array.from({ length: 60 }, (_, i) => ({ text: `item ${i}`, status: "todo" as const })),
      }),
    );
    expect(long.title).toHaveLength(EVENT_LIMITS.title);
    expect(long.title.endsWith("…")).toBe(true);
    expect(long.code).toHaveLength(EVENT_LIMITS.code);
    expect(long.code?.endsWith("FAIL the last line")).toBe(true);
    expect(long.items).toHaveLength(EVENT_LIMITS.items);
    expect(readRunEvent(long)).not.toBeNull();
  });

  it("is checked in files the web app can import: nothing from Node, nothing at all", () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
    const files = [
      "events.ts",
      "ask.ts",
      "ansi.ts",
      "readiness.ts",
      "repos.ts",
      "web.ts",
      "claude.ts",
      "codex-models.ts",
      "skills.ts",
      "screenshots.ts",
      "usage.ts",
      "usage-rollup.ts",
      "plan-limit.ts",
      "weekly-ledger.ts",
      "usage-page.ts",
      "skill-library.ts",
      "review-findings.ts",
      "skill-events.ts",
      "skill-import.ts",
      "skill-reading.ts",
      "skill-newer.ts",
      "bucket.ts",
      "openai-billing.ts",
      "repo-settings.ts",
      "claude-plan.ts",
      "usage-people.ts",
      "whose.ts",
      "github-person.ts",
      ...readdirSync(path.join(src, "screens")).map((name) => `screens/${name}`),
    ];
    for (const file of files) {
      const text = readFileSync(path.join(src, file), "utf8");
      const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
      for (const name of imports) {
        expect(name, `${file} imports ${name}`).toMatch(/^\.\.?\/(?:web|events|ask|ansi|readiness|repos|screenshots|claude|skills|usage|usage-rollup|plan-limit|weekly-ledger|usage-page|usage-view|usage-plans|usage-people|whose|shell|runs|development|conflicts|search|tickets|settings|ops|security|skill-library|codex-models|review-findings|skill-events|skill-import|skill-reading|skill-newer|bucket|insights|openai-billing|team|repo-settings|claude-plan|github-person|setup|runner-check|reviews|models|queue|screens\/models)$/);
      }
    }
  });
});

describe("whether a session can start a ticket", () => {
  const LONG = "The user sees the project name on the invite page, and the page links to the store. ".repeat(3);
  const judged = (title: string, description: string, more: { stateType?: string; children?: number; figma?: boolean | null } = {}) =>
    judge({ title, description, stateType: more.stateType ?? "unstarted", children: more.children ?? 0, figma: more.figma });

  it("starts a ticket that lacks details: Claude asks for them on the session page", () => {
    const lacking = [
      judged("Show the project name", ""),
      judged("Why is the admin dashboard slow?", LONG),
      judged("Show the project name", "Show it."),
      judged("Show the project name", "x".repeat(6_001)),
      judged("Show the project name", Array.from({ length: 16 }, (_, i) => `- task ${i}`).join("\n") + `\n${LONG}`),
      judged("Show the project name", LONG),
      judged("[FE-RN] Show the project name", `${LONG}\nhttps://www.figma.com/design/abc/Orders\nAcceptance criteria: it shows`, { figma: false }),
    ];
    expect(lacking.map((one) => [one.readiness, one.reason])).toEqual([
      ["needs_input", "No description"],
      ["needs_input", "Asks a question"],
      ["needs_input", "Too short to act on"],
      ["needs_input", "Too long for one run"],
      ["needs_input", "Many tasks: split it"],
      ["needs_input", "No acceptance criteria"],
      ["needs_input", "Has Figma links, but Figma is not connected"],
    ]);
    for (const one of lacking) expect(canStart(one), one.reason).toBe(true);
    expect(canStart(judged("Show the project name", `${LONG}\nAcceptance criteria: it shows`))).toBe(true);
  });

  it("holds back a ticket a person has in progress, one split into parts, and infrastructure", () => {
    const held = [
      judged("Show the project name", LONG, { stateType: "started" }),
      judged("Show the project name", LONG, { children: 3 }),
      judged("Move the API behind the new load balancer", LONG),
    ];
    expect(held.map((one) => one.reason)).toEqual(["In progress in Linear", "Split into 3 tickets", "Infrastructure work"]);
    for (const one of held) expect(canStart(one), one.reason).toBe(false);
    // A readiness a newer server sends, which this version does not know, does not start.
    expect(canStart({ readiness: "later" })).toBe(false);
  });
});

describe("a task's token", () => {
  const draft: TaskClaims = {
    v: 1,
    kind: "draft",
    runId: "0123456789ab",
    repos: ["acme/site", "acme/api"],
    exp: NOW + 600,
  };
  const review: TaskClaims = {
    v: 1,
    kind: "review",
    runId: "0123456789ab",
    repo: "acme/site",
    pull: 42,
    exp: NOW + 600,
  };
  const explain: TaskClaims = {
    v: 1,
    kind: "explain",
    runId: "0123456789ab",
    repo: "acme/api",
    pull: 7,
    exp: NOW + 600,
  };
  const conflicts: TaskClaims = {
    v: 1,
    kind: "conflicts",
    runId: "0123456789ab",
    repo: "acme/api",
    pull: 120,
    exp: NOW + 600,
  };
  const test: TaskClaims = { v: 1, kind: "mcp-test", runId: "0123456789ab", server: "figma", exp: NOW + 600 };
  const run: RunClaims = {
    v: 1,
    runId: "0123456789ab",
    issueId: "issue-1",
    issueKey: "ENG-1",
    repo: "acme/site",
    branch: "autopilot/eng-1-a",
    exp: NOW + 600,
  };

  it("opens its own kind's door and never a run's", () => {
    for (const claims of [draft, review, explain, conflicts, test]) {
      const token = signTaskToken(claims, KEY);
      expect(verifyTaskToken(token, KEY, NOW)).toEqual(claims);
      expect(verifyRunToken(token, KEY, NOW)).toBeNull();
      expect(verifyTaskToken(token, KEY, NOW + 601)).toBeNull();
      expect(verifyTaskToken(token, "x".repeat(40), NOW)).toBeNull();
    }
    expect(verifyTaskToken(signRunToken(run, KEY), KEY, NOW)).toBeNull();
  });

  it("is no token at all when it mixes kinds", () => {
    const mixed: Record<string, unknown>[] = [
      { ...draft, issueKey: "ENG-1" },
      { ...draft, repos: [] },
      { ...draft, repos: ["a/b", "a/b"] },
      { ...draft, repos: ["a/b", "c/d", "e/f", "g/h"] },
      { ...draft, pull: 1 },
      { ...review, pull: 0 },
      { ...review, branch: "main" },
      { ...review, repos: ["a/b"] },
      { ...explain, pull: 0 },
      { ...explain, pull: 1.5 },
      { ...explain, repo: "site" },
      { ...explain, repos: ["a/b"] },
      { ...explain, server: "figma" },
      { ...conflicts, pull: 0 },
      { ...conflicts, repo: "api" },
      { ...conflicts, repos: ["a/b"] },
      { ...conflicts, branch: "autopilot/eng-1-a" },
      { ...conflicts, server: "figma" },
      { ...test, server: "Figma Server" },
      { ...test, repo: "a/b" },
      { ...draft, kind: "plan" },
      { ...draft, runId: "ENG-1" },
    ];
    for (const claims of mixed) {
      const token = signTaskToken(claims as unknown as TaskClaims, KEY);
      expect(verifyTaskToken(token, KEY, NOW), JSON.stringify(claims)).toBeNull();
      expect(verifyRunToken(token, KEY, NOW), JSON.stringify(claims)).toBeNull();
    }
  });

  it("is started by its kind, which is never a ticket's name in ECS", () => {
    expect(startedByForTask("draft")).toBe("autopilot/task-draft");
    expect(startedByForTask("explain")).toBe("autopilot/task-explain");
    expect(startedByForTask("conflicts")).toBe("autopilot/task-conflicts");
    expect(startedByForTask("mcp-test")).toBe("autopilot/task-mcp-test");
    expect(() => startedByForTask("ENG-1")).toThrow();
  });
});

describe("a run token that continues a pull request", () => {
  const code = {
    v: 1 as const,
    runId: "0123456789ab",
    issueId: "issue-1",
    issueKey: "ENG-1",
    repo: "acme/site",
    branch: "autopilot/eng-1-fix-the-thing",
    exp: NOW + 600,
  };

  it("names the pull request by its number, and by nothing else", () => {
    const token = signRunToken({ ...code, continues: 7 }, KEY);
    expect(verifyRunToken(token, KEY, NOW)).toMatchObject({ continues: 7 });
    for (const continues of [0, -1, 1.5, "7", null]) {
      const bad = signRunToken({ ...code, continues } as unknown as RunClaims, KEY);
      expect(verifyRunToken(bad, KEY, NOW), String(continues)).toBeNull();
    }
    // A planning run works on no branch, so it continues nothing.
    const { repo: _repo, branch: _branch, ...base } = code;
    const plan = signRunToken({ ...base, kind: "plan", continues: 7 } as unknown as RunClaims, KEY);
    expect(verifyRunToken(plan, KEY, NOW)).toBeNull();
  });

  it("names the run whose session it picks up by that run's id, and never its own", () => {
    const token = signRunToken({ ...code, resumes: "ba9876543210" }, KEY);
    expect(verifyRunToken(token, KEY, NOW)).toMatchObject({ resumes: "ba9876543210" });
    for (const resumes of ["", "run12345", "BA9876543210", code.runId, 7, null]) {
      const bad = signRunToken({ ...code, resumes } as unknown as RunClaims, KEY);
      expect(verifyRunToken(bad, KEY, NOW), String(resumes)).toBeNull();
    }
    // A planning run is not a session.
    const { repo: _repo, branch: _branch, ...base } = code;
    const plan = signRunToken({ ...base, kind: "plan", resumes: "ba9876543210" } as unknown as RunClaims, KEY);
    expect(verifyRunToken(plan, KEY, NOW)).toBeNull();
  });
});

describe("what a run keeps of a session that stopped with Claude's questions", () => {
  const kept = {
    sessionId: "0f1e2d3c-4b5a-4968-8776-655443322110",
    base: "a".repeat(40),
    folder: "run-Ab12cd",
    session: { bytes: 2_000, sha256: "b".repeat(64) },
    patch: { bytes: 300, sha256: "c".repeat(64) },
  };

  it("takes a session id, a commit, a folder's name, and each file by its size and SHA-256", () => {
    expect(readKeptSession(structuredClone(kept))).toEqual(kept);
    expect(readKeptSession({ ...kept, patch: null })).toEqual({ ...kept, patch: null });
    expect(readKeptSession({ ...kept, base: "d".repeat(64) })).toMatchObject({ base: "d".repeat(64) });
    // Skills that cannot be read never lose the session: they are left out.
    expect(readKeptSession({ ...kept, skills: { not: "skills" } })).toEqual(kept);
    expect(readKeptSession({ ...kept, skills: 7 })).toEqual(kept);
    const broken: [string, unknown][] = [
      ["sessionId", { ...kept, sessionId: "../../etc" }],
      ["base", { ...kept, base: "main" }],
      ["folder", { ...kept, folder: "../trusted" }],
      ["folder", { ...kept, folder: ".hidden" }],
      ["session", { ...kept, session: { bytes: 0, sha256: "b".repeat(64) } }],
      ["session", { ...kept, session: { bytes: RESUME_LIMITS.sessionBytes + 1, sha256: "b".repeat(64) } }],
      ["session", { ...kept, session: { bytes: 2_000, sha256: "B".repeat(64) } }],
      ["patch", { ...kept, patch: { bytes: RESUME_LIMITS.patchBytes + 1, sha256: "c".repeat(64) } }],
      ["patch", { ...kept, patch: undefined }],
      ["not an object", "kept"],
    ];
    for (const [why, value] of broken) expect(readKeptSession(value), why).toBe(why);
  });
});
