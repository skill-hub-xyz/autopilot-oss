import { describe, expect, it } from "vitest";
import {
  SHIPPED_MODELS,
  repositories,
  repoFullName,
  signSession,
  verifyRunToken,
  verifyTaskToken,
  type SessionClaims,
  type ShellData,
} from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import { handle } from "../src/handler";
import {
  TASK_MINUTES,
  launchCodeRun,
  launchTask,
  type Launching,
  type StartOutcome,
} from "../src/launch";
import type { Deps, StartJob } from "../src/ports";
import { SESSION_ROUTES, WEB_ROUTES } from "../src/web";
import { matchPath, notBuilt, overlap } from "../src/web/route";
import { asksOf } from "../src/web/shell/shell";
import { BASE, ISSUE, NOW, RUN_KEY, http, httpEvent, setup, type World } from "./world";

/**
 * What the UI's screens share: the route table every area plugs into, the
 * sidebar's data, the pause switch, and the tasks that belong to no ticket.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };

const ready = (change: Partial<World> = {}) => setup({ web: WEB_ON, person: null, ...change });

const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);

const asApp = (method: string, path: string, body = "", token: string | null = sessionFor()) =>
  httpEvent(method, path, body, {
    origin: ORIGIN,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body ? { "content-type": "application/json" } : {}),
  });

const bodyOf = (response: { body: string }) => JSON.parse(response.body) as unknown;

/** A route's pattern as an address: each named part filled in. */
const concrete = (pattern: string) => pattern.replace(/:[A-Za-z]+/g, "ENG-1");

const startJob = (change: Partial<StartJob> = {}): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE.id, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId: "delivery-1",
  baseUrl: BASE,
  receivedAt: NOW,
  ...change,
});

describe("the route table", () => {
  it("never lets one address fit two routes of the same method", () => {
    const all = [...WEB_ROUTES, ...SESSION_ROUTES];
    const clashes: string[] = [];
    all.forEach((a, i) =>
      all.slice(i + 1).forEach((b) => {
        if (a.method === b.method && overlap(a.path, b.path)) {
          clashes.push(`${a.method} ${a.path} and ${b.path}`);
        }
      }),
    );
    expect(clashes).toEqual([]);
  });

  it("keeps every screen's endpoint under /api/", () => {
    for (const route of WEB_ROUTES) expect(route.path).toMatch(/^\/api(\/(:?[a-z][a-z-]*))+$/);
  });

  it("reads what an address names, decoded, and refuses what no key or id can be", () => {
    expect(matchPath("/api/features/:key", "/api/features/ENG-310")).toEqual({ key: "ENG-310" });
    expect(matchPath("/api/runs/:id/events", "/api/runs/0123456789ab/events")).toEqual({
      id: "0123456789ab",
    });
    expect(matchPath("/api/features/:key", "/api/features/ENG%2D310")).toEqual({ key: "ENG-310" });
    expect(matchPath("/api/features/:key", "/api/features/a%2Fb")).toBeNull();
    expect(matchPath("/api/features/:key", "/api/features/..")).toBeNull();
    expect(matchPath("/api/features/:key", "/api/features/%E0%A4%A")).toBeNull();
    expect(matchPath("/api/features/:key", "/api/features")).toBeNull();
    expect(matchPath("/api/features/:key", "/api/features/ENG-1/more")).toBeNull();
  });

  it("lets in only a signed-in person, and tells only the app it may read the answer", async () => {
    const { deps } = ready();
    const shell = await http(asApp("GET", "/api/shell"), deps);
    expect(shell.statusCode).toBe(200);
    expect(shell.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect((await http(asApp("GET", "/api/shell", "", null), deps)).statusCode).toBe(401);
    const stranger = asApp("GET", "/api/shell", "", sessionFor({ id: 7 }));
    expect((await http(stranger, deps)).statusCode).toBe(403);
  });

  // An endpoint answers this until it is built; a built one drops out.
  it("answers each endpoint that is not built yet with 501", async () => {
    const { deps } = ready();
    for (const route of WEB_ROUTES.filter((one) => one.handle === notBuilt)) {
      const response = await http(asApp(route.method, concrete(route.path)), deps);
      expect(response.statusCode, `${route.method} ${route.path}`).toBe(501);
      expect(bodyOf(response)).toEqual({ error: "not built yet" });
    }
  });

  it("tells the browser every method an address takes, and no other", async () => {
    const { deps } = ready();
    const allowed = async (path: string) => {
      const response = await http(asApp("OPTIONS", path, "", null), deps);
      expect(response.statusCode, path).toBe(204);
      return (response.headers["access-control-allow-methods"] ?? "").split(", ").sort();
    };
    expect(await allowed("/api/shell")).toEqual(["GET"]);
    expect(await allowed("/api/pause")).toEqual(["POST"]);
    // Every address in the table: exactly the methods of the routes that fit it.
    const table = [...SESSION_ROUTES, ...WEB_ROUTES];
    for (const path of new Set(WEB_ROUTES.map((route) => concrete(route.path)))) {
      const fitting = table.filter((route) => matchPath(route.path, path) !== null);
      expect(await allowed(path), path).toEqual([...new Set(fitting.map((route) => route.method))].sort());
    }
  });

  it("refuses a body larger than its route takes, and one that is not JSON", async () => {
    const { deps } = ready();
    const big = JSON.stringify({ paused: true, more: "x".repeat(6_000) });
    expect((await http(asApp("POST", "/api/pause", big), deps)).statusCode).toBe(413);
    const broken = await http(asApp("POST", "/api/pause", "{paused"), deps);
    expect(broken.statusCode).toBe(400);
    expect(bodyOf(broken)).toEqual({ error: "the body is not JSON" });
  });
});

describe("the sidebar's data", () => {
  it("gives the pause switch, the decisions waiting and the agent slots", async () => {
    const { deps } = ready({ running: 1 });
    const response = await http(asApp("GET", "/api/shell"), deps);
    expect(response.statusCode).toBe(200);
    const shell = bodyOf(response) as ShellData;
    expect(shell).toEqual({
      generatedAt: new Date(NOW).toISOString(),
      paused: false,
      needsYou: 0,
      slots: { used: 1, total: 2 },
      counts: {},
      attention: [],
      asks: [],
      role: "admin",
      // As Settings, Repositories has them: every page names a repository from these.
      repos: [
        { key: "backend", repo: "acme/api", name: "api", kind: "backend", prefix: "[BE]" },
        { key: "mobile", repo: "acme/app", name: "app", kind: "mobile", prefix: "[FE-RN]" },
        { key: "web", repo: "acme/site", name: "site", kind: "web", prefix: "[FE-web]" },
      ],
      // The Claude models a person may pick: what comes with Autopilot, while nobody added one.
      models: SHIPPED_MODELS,
      // Settings, Runs' two switches: both off while nobody turned one on.
      runAuto: { approvePlans: false, takeRecommended: false, autoMerge: false },
    });
  });

  it("gives the slots' total as Settings' runs at once, and null for no limit", async () => {
    const { deps, config } = ready({ running: 7 });
    const slots = async () => (bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData).slots;
    delete config.saved["runs-at-once"];
    expect(await slots()).toEqual({ used: 7, total: null });
    config.saved["runs-at-once"] = { v: 1, limit: 9, by: "octo-cat", at: new Date(NOW).toISOString() };
    expect(await slots()).toEqual({ used: 7, total: 9 });
    // A setting that cannot be read limits nothing, so the slots are still shown, with no limit.
    deps.ui.store = { get: async () => Promise.reject(new Error("S3 is down")), put: async () => {} };
    expect(await slots()).toEqual({ used: 7, total: null });
  });

  it("leaves out a part it could not read, and still answers", async () => {
    const { deps } = ready({ ecsError: new Error("ECS is down"), boardError: new Error("down") });
    deps.ui.store = { get: async () => Promise.reject(new Error("S3 is down")), put: async () => {} };
    const shell = bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData;
    expect(shell.slots).toBeNull();
    expect(shell.needsYou).toBeNull();
    expect(shell.asks).toBeNull();
    expect(shell.paused).toBeNull();
  });
});

describe("what Claude asks, for the browser's alerts", () => {
  const base = { ticketUrl: "https://linear.app/acme/issue/ENG-1/x", repo: null, parts: [], waitingSince: new Date(NOW).toISOString() };
  const action = { label: "Answer", href: "https://linear.app/acme/issue/ENG-1/x" };

  it("takes each live question or plan, and each run that stopped to ask, and nothing else", () => {
    const home = {
      running: true,
      pipeline: [],
      tickets: [],
      backlog: [],
      activity: [],
      gates: [
        { ...base, id: "ENG-1:aaaaaaaaaaaa", kind: "questions", ticketKey: "ENG-1", ticketTitle: "Export orders", detail: "2 questions from Claude", action },
        { ...base, id: "session:bbbbbbbbbbbb:ask-1", kind: "session", ticketKey: "ENG-2", ticketTitle: "Phone invites", detail: "Plan ready for your OK", action, runId: "bbbbbbbbbbbb", ask: { askId: "ask-1", kind: "plan", plan: { summary: "Add an invites table, then the screen.", steps: [] } } },
        { ...base, id: "ENG-3:cccccccccccc", kind: "blocked", ticketKey: "ENG-3", ticketTitle: "Mac test", detail: "The run ended without pushing anything.", action },
        { ...base, id: "ENG-4:dddddddddddd", kind: "ready_to_merge", ticketKey: "ENG-4", ticketTitle: "Cover picture", detail: "Pull request #9 is open.", action },
      ],
      cards: { "ENG-1:aaaaaaaaaaaa": { line: null, questions: ["Which columns?", "Cancelled too?"] } },
    } as unknown as Parameters<typeof asksOf>[0];
    expect(asksOf(home)).toEqual([
      { id: "ENG-1:aaaaaaaaaaaa", ticketKey: "ENG-1", ticketTitle: "Export orders", kind: "questions", line: "Which columns?", page: "feature" },
      { id: "session:bbbbbbbbbbbb:ask-1", ticketKey: "ENG-2", ticketTitle: "Phone invites", kind: "plan", line: "Add an invites table, then the screen.", page: "feature" },
    ]);
  });
});

describe("the pause switch", () => {
  const pause = (deps: Deps, paused: unknown) =>
    http(asApp("POST", "/api/pause", JSON.stringify({ paused })), deps);

  it("is kept in the bucket, with who changed it and when", async () => {
    const { deps, config } = ready();
    const response = await pause(deps, true);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ paused: true });
    expect(config.saved.pause).toEqual({
      paused: true,
      by: "octo-cat",
      at: new Date(NOW).toISOString(),
    });
    const shell = bodyOf(await http(asApp("GET", "/api/shell"), deps)) as ShellData;
    expect(shell.paused).toBe(true);

    expect(bodyOf(await pause(deps, false))).toEqual({ paused: false });
    expect(config.saved.pause).toMatchObject({ paused: false });
  });

  it("is refused without a bucket, rather than kept where other calls cannot see it", async () => {
    const { deps } = ready();
    deps.ui.store = null;
    const response = await pause(deps, true);
    expect(response.statusCode).toBe(409);
    expect((await pause(ready().deps, "yes")).statusCode).toBe(400);
  });

  it("stops a labelled ticket from starting, and says so on the ticket", async () => {
    const { deps, config, launches, comments } = setup();
    config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    const outcome = (await handle(startJob(), deps)) as StartOutcome;
    expect(outcome).toEqual({ outcome: "rejected", reason: "Autopilot is paused" });
    expect(launches).toEqual([]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatch(/^\*\*Autopilot\*\* did not start: it is paused in the web app\./);
  });

  it("counts as on when it cannot be read", async () => {
    const { deps, launches, comments } = setup();
    deps.ui.store = { get: async () => Promise.reject(new Error("S3 is down")), put: async () => {} };
    const outcome = (await handle(startJob(), deps)) as StartOutcome;
    expect(outcome).toEqual({ outcome: "rejected", reason: "the pause switch could not be read" });
    expect(launches).toEqual([]);
    expect(comments[0]).toMatch(/could not read whether it is paused/);
  });

  it("counts as on when the saved setting is there but cannot be understood", async () => {
    const { deps, config, launches } = setup();
    config.saved.pause = { paused: "yes" };
    const outcome = (await handle(startJob(), deps)) as StartOutcome;
    expect(outcome).toEqual({ outcome: "rejected", reason: "the pause switch could not be read" });
    expect(launches).toEqual([]);
    const web = ready();
    web.config.saved.pause = {};
    const send = await http(asApp("POST", "/api/send", JSON.stringify({ ticket: "ENG-42" })), web.deps);
    expect(send.statusCode).toBe(502);
    expect(web.labelled).toEqual([]);
  });

  it("lets a ticket start when it is off, or was never set", async () => {
    const { deps, config, launches } = setup();
    config.saved.pause = { paused: false, by: "octo-cat", at: new Date(NOW).toISOString() };
    expect(((await handle(startJob(), deps)) as StartOutcome).outcome).toBe("started");
    expect(launches).toHaveLength(1);
    const fresh = setup();
    fresh.deps.ui.store = null;
    expect(((await handle(startJob(), fresh.deps)) as StartOutcome).outcome).toBe("started");
  });

  it("makes Send refuse before Linear is touched", async () => {
    const { deps, config, labelled } = ready();
    config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    const response = await http(asApp("POST", "/api/send", JSON.stringify({ ticket: "ENG-42" })), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "Autopilot is paused" });
    expect(labelled).toEqual([]);
  });
});

describe("tasks that belong to no ticket", () => {
  const draft = { v: 1 as const, kind: "draft" as const, runId: "0123456789ab", repos: ["acme/site"] };

  it("wait their turn like any run", async () => {
    const { deps, launches } = setup({ running: 2 });
    const outcome = await launchTask({ deps, claims: draft, baseUrl: BASE });
    expect(outcome).toEqual({ outcome: "busy", running: 2, limit: 2 });
    expect(launches).toEqual([]);
  });

  it("start however many run, when Settings sets no limit", async () => {
    const { deps, launches, config } = setup({ running: 40 });
    delete config.saved["runs-at-once"];
    expect(await launchTask({ deps, claims: draft, baseUrl: BASE })).toMatchObject({ outcome: "started" });
    expect(launches).toHaveLength(1);
  });

  it("start with a token of their own kind, which is never a run token", async () => {
    const { deps, launches } = setup();
    const outcome = await launchTask({ deps, claims: draft, baseUrl: BASE });
    expect(outcome).toMatchObject({ outcome: "started", runId: draft.runId });
    expect(launches).toHaveLength(1);
    const launch = launches[0]!;
    expect(launch).toMatchObject({ task: "draft" });
    expect(launch.environment).toMatchObject({
      AUTOPILOT_RUN_ID: draft.runId,
      AUTOPILOT_TASK_KIND: "draft",
      AUTOPILOT_CONTROL_URL: BASE,
      AUTOPILOT_DEADLINE_MINUTES: String(TASK_MINUTES.draft),
    });
    const token = launch.environment.AUTOPILOT_RUN_TOKEN;
    const now = NOW / 1000;
    expect(verifyTaskToken(token, RUN_KEY, now)).toEqual({
      ...draft,
      exp: now + (TASK_MINUTES.draft + 30) * 60,
    });
    expect(verifyRunToken(token, RUN_KEY, now)).toBeNull();

    // The same click sent twice asks ECS for the same task.
    await launchTask({ deps, claims: draft, baseUrl: BASE });
    expect(launches).toHaveLength(1);
  });

  it("are one task when the same click arrives twice, a moment apart", async () => {
    const { deps, launches } = setup();
    const first = await launchTask({ deps, claims: draft, baseUrl: BASE });
    // A second later the token's expiry differs, so ECS sees another request under the id.
    deps.now = () => NOW + 1_000;
    const second = await launchTask({ deps, claims: draft, baseUrl: BASE });
    expect(launches).toHaveLength(1);
    expect(second).toEqual(first);
  });
});

describe("a run that continues an open pull request", () => {
  const BRANCH = "autopilot/eng-42-replace-manifest-placeholders";
  const target = repositories()[0]!;
  const OURS: PullState = {
    number: 7,
    url: `https://github.com/${repoFullName(target)}/pull/7`,
    state: "open",
    endedAt: null,
    mergedBy: null,
    head: { ref: BRANCH, repo: repoFullName(target) },
    author: "autopilot[bot]",
  };
  const launching = (deps: Deps): Launching => ({
    deps,
    issue: ISSUE,
    said: [],
    all: [],
    runId: "0123456789ab",
    baseUrl: BASE,
    issuedAt: NOW,
    comment: async () => {},
  });
  const claimsOf = (launch: { environment: Record<string, string> }) =>
    verifyRunToken(launch.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000);

  it("adds to Autopilot's own open pull request, on its branch", async () => {
    const { deps, launches } = setup({ branchExists: true, pulls: { 7: OURS } });
    const outcome = await launchCodeRun(launching(deps), target, BRANCH, undefined, 7);
    expect(outcome).toMatchObject({ outcome: "started", runId: "0123456789ab" });
    expect(launches).toHaveLength(1);
    expect(claimsOf(launches[0]!)).toMatchObject({ branch: BRANCH, continues: 7 });
  });

  it("stops at the branch as before, unless asked to continue", async () => {
    const { deps, launches } = setup({ branchExists: true, pulls: { 7: OURS } });
    expect(await launchCodeRun(launching(deps), target, BRANCH)).toEqual({
      outcome: "rejected",
      reason: "the branch exists",
    });
    expect(launches).toEqual([]);
  });

  it("continues no pull request but Autopilot's open one on that branch", async () => {
    const others: Record<string, PullState | undefined> = {
      closed: { ...OURS, state: "closed", endedAt: "2026-12-04T10:00:00Z" },
      merged: { ...OURS, state: "merged", endedAt: "2026-12-04T10:00:00Z", mergedBy: "octo-cat" },
      "a person's": { ...OURS, author: "octo-cat" },
      "one with no author": { ...OURS, author: undefined },
      "another branch's": { ...OURS, head: { ref: "autopilot/eng-43-other", repo: repoFullName(target) } },
      "a fork's": { ...OURS, head: { ref: BRANCH, repo: `someone/${target.name}` } },
      "one whose branch is not known": { ...OURS, head: undefined },
      "one that is not there": undefined,
    };
    for (const [what, pull] of Object.entries(others)) {
      const { deps, launches } = setup({ branchExists: true, pulls: pull ? { 7: pull } : {} });
      const outcome = await launchCodeRun(launching(deps), target, BRANCH, undefined, 7);
      expect(outcome, what).toEqual({ outcome: "rejected", reason: "the branch exists" });
      expect(launches, what).toEqual([]);
    }
  });

  it("is an ordinary run once the branch is gone", async () => {
    const { deps, launches } = setup({ pulls: { 7: OURS } });
    const outcome = await launchCodeRun(launching(deps), target, BRANCH, undefined, 7);
    expect(outcome).toMatchObject({ outcome: "started" });
    expect(claimsOf(launches[0]!)).not.toHaveProperty("continues");
  });
});

describe("a repository's skills, for the Send sheet's skill pill", () => {
  const SKILL = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;

  it("lists the skills of the repository's default branch, read as the worker reads them", async () => {
    const { deps, asked, tokens } = ready({
      files: {
        site: {
          ".claude/skills/team-ticket/SKILL.md": SKILL("team-ticket", "Turn a request into a ticket."),
          ".claude/skills/team-task/SKILL.md": "---\nname: team-task\ndescription: >\n  Work a ticket\n  end to end.\n---\nBody\n",
          // Not a skill Claude Code would load: no description, or not where skills are.
          ".claude/skills/notes/SKILL.md": "---\nname: notes\n---\n",
          ".claude/skills/deep/inner/SKILL.md": SKILL("deep", "Too deep."),
          "docs/SKILL.md": SKILL("docs", "Not in .claude/skills."),
          // Two folders that name the same skill: as in the worker, the first folder keeps it.
          ".claude/skills/zz-copy/SKILL.md": SKILL("team-ticket", "A copy."),
          "src/index.ts": "export {};\n",
        },
      },
    });
    const response = await http(asApp("GET", "/api/repos/web/skills"), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      repo: "web",
      skills: [
        { name: "team-task", description: "Work a ticket end to end." },
        { name: "team-ticket", description: "Turn a request into a ticket." },
      ],
      // Autopilot's own, in their group: see skill-list.test.ts.
      library: [{ name: "ap-feature", summary: expect.any(String) }],
      defaultSkill: "ap-feature",
      author: { model: "claude-opus-5-6", effort: "max" },
      generatedAt: new Date(NOW).toISOString(),
    });
    // Read with a token that cannot write, and kept: a second look does not ask GitHub again.
    expect(tokens).toEqual([{ repo: "site", access: "read" }]);
    const treeReads = asked.filter((line) => line.startsWith("github tree")).length;
    expect((await http(asApp("GET", "/api/repos/web/skills"), deps)).statusCode).toBe(200);
    expect(asked.filter((line) => line.startsWith("github tree")).length).toBe(treeReads);
  });

  it("answers an empty list for a repository without skills, and refuses one Autopilot does not know", async () => {
    const { deps } = ready({ files: { app: { "src/App.tsx": "" } } });
    expect(bodyOf(await http(asApp("GET", "/api/repos/mobile/skills"), deps))).toMatchObject({ repo: "mobile", skills: [] });
    const unknown = await http(asApp("GET", "/api/repos/infra/skills"), deps);
    expect(unknown.statusCode).toBe(404);
    expect(bodyOf(unknown)).toEqual({ error: "no such repository" });
  });

  it("says GitHub failed, and keeps nothing, when the repository cannot be read", async () => {
    const { deps, world } = ready({ treeError: new Error("GitHub is down") });
    const response = await http(asApp("GET", "/api/repos/backend/skills"), deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "GitHub" });
    world.treeError = undefined;
    world.files = { "api": { ".claude/skills/api/SKILL.md": SKILL("api", "Work on the API.") } };
    expect(bodyOf(await http(asApp("GET", "/api/repos/backend/skills"), deps))).toMatchObject({
      skills: [{ name: "api", description: "Work on the API." }],
    });
  });

  it("is only for a person signed in", async () => {
    const { deps } = ready();
    expect((await http(asApp("GET", "/api/repos/mobile/skills", "", null), deps)).statusCode).toBe(401);
  });
});
