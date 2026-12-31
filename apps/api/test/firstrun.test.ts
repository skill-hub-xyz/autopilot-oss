import { describe, expect, it, vi } from "vitest";
import { signSession, type HomeData, type RunClaims, type RunResult, type SessionClaims } from "@autopilot/core";
import type { MergedPull, PullState } from "@autopilot/connectors/github";
import type { BoardIssue, BoardNote, OpenIssue } from "@autopilot/connectors/linear";
import { GITHUB_RETRY_MS, GITHUB_TTL_MS, ticketOf } from "../src/github-mirror";
import { HOME_TTL_MS, OPEN_RETRY_MS, buildHome } from "../src/home";
import * as say from "../src/messages";
import { LONG_TICKET_CHARS, MANY_TASKS, SHORT_TICKET_CHARS, byUrgency, judge, tasksIn } from "@autopilot/core";
import { MAX_WORKFLOWS, REPO_CHECKS_TTL_MS, judgeRepo, runsOnPullRequests } from "../src/repo-checks";
import type { Deps, ObjectStorePort } from "../src/ports";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { AWS_TTL_MS } from "../src/setup";
import type { HttpResponse } from "../src/http";
import { SENDING_ELSEWHERE } from "../src/send";
import { configStore } from "../src/store";
import { SUMMARY_WAIT_MS } from "../src/web/ops/provide";
import {
  FIGMA_URL,
  FIGMA_WAIT_MS,
  SERVERS_KEY,
  serversDocument,
  testKey,
  type StoredServer,
} from "../src/web/settings/tools";
import { ISSUE, NOW, RUN_KEY, checkedKey, http, httpEvent, noted, setup, type World } from "./world";

/**
 * Home before Autopilot has done anything: the team's open tickets judged by rules, the
 * three numbers, merges, the repositories' checks, the setup checklist, and Send.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };

const ready = (change: Partial<World> = {}) =>
  setup({ web: WEB_ON, clientSecret: "client-secret-value", person: ADMIN, ...change });
const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);
const call = (method: string, path: string, body = "", token: string | null = sessionFor()) =>
  httpEvent(method, path, body, {
    origin: ORIGIN,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body ? { "content-type": "application/json" } : {}),
  });
const homeOf = async (deps: ReturnType<typeof ready>["deps"]) => {
  const response = await http(call("GET", "/api/home"), deps);
  expect(response.statusCode).toBe(200);
  return JSON.parse(response.body) as HomeData;
};

const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const DAY = 24 * 60;

const READY_TEXT = [
  "Show the invoice total on the web invoices screen, with tax on its own line.",
  "",
  "Done when",
  "- the total shows on the screen",
  "- tax shows on its own line",
  "- a test covers the sum",
].join("\n");

const openIssue = (number: number, change: Partial<OpenIssue> = {}): OpenIssue => ({
  id: `open-${number}`,
  identifier: `ENG-${number}`,
  title: `[FE-web] Ticket ${number}`,
  description: READY_TEXT,
  url: `https://linear.app/acme/issue/ENG-${number}/ticket`,
  updatedAt: at(number),
  priority: 3,
  stateName: "Backlog",
  stateType: "backlog",
  labels: [],
  children: 0,
  ...change,
});

const judged = (change: Partial<OpenIssue>) => judge(openIssue(1, change));
const lines = (count: number, make: (n: number) => string) =>
  Array.from({ length: count }, (_, index) => make(index + 1)).join("\n");

describe("whether Autopilot could take a ticket", () => {
  it("is ready when the ticket says what done looks like", () => {
    expect(judged({})).toEqual({ readiness: "ready", reason: "Has acceptance criteria" });
    for (const done of ["Acceptance criteria:", "Definition of done", "- [ ] the total shows", "Expected behaviour:"]) {
      const text = `${"Show the total on the invoices screen with tax. ".repeat(4)}\n\n${done}`;
      expect(judged({ description: text }).readiness).toBe("ready");
    }
  });

  it("says why it is not, by the first rule that fits", () => {
    expect(judged({ stateType: "started", children: 2, title: "Add WAF to ALB" })).toEqual({
      readiness: "not_suitable",
      reason: "In progress in Linear",
    });
    expect(judged({ children: 1 }).reason).toBe("Split into 1 ticket");
    expect(judged({ children: 3, title: "Add WAF to ALB" }).reason).toBe("Split into 3 tickets");
    for (const title of ["Add WAF to ALB", "[BE] Rotate the chat vendor's live secrets on prod, full redeploy", "Fix DNS", "IAC: new bucket"]) {
      expect(judged({ title })).toEqual({ readiness: "not_suitable", reason: "Infrastructure work" });
    }
    expect(judged({ description: "  " })).toEqual({ readiness: "needs_input", reason: "No description" });
    for (const title of ["[BE] Investigate slow login", "Research caching", "Why is login slow?"]) {
      expect(judged({ title })).toEqual({ readiness: "needs_input", reason: "Asks a question" });
    }
    expect(judged({ description: "Nothing here says when it is finished. ".repeat(5) }).reason).toBe(
      "No acceptance criteria",
    );
  });

  it("does not read infrastructure into ordinary words", () => {
    for (const title of ["Fix the Albums page", "Secretary dashboard", "Iambic pentameter quiz"]) {
      expect(judged({ title }).readiness, title).not.toBe("not_suitable");
    }
    // The description may talk about deploys and secrets: app work does.
    expect(judged({ description: `${READY_TEXT}\nRedeploy after the secrets change.` }).readiness).toBe("ready");
  });

  it("wants enough words, but not a whole project", () => {
    const sized = (length: number) => `Done when ${"x".repeat(length - 10)}`;
    expect(judged({ description: sized(SHORT_TICKET_CHARS - 1) }).reason).toBe("Too short to act on");
    expect(judged({ description: sized(SHORT_TICKET_CHARS) }).readiness).toBe("ready");
    expect(judged({ description: sized(LONG_TICKET_CHARS) }).readiness).toBe("ready");
    expect(judged({ description: sized(LONG_TICKET_CHARS + 1) }).reason).toBe("Too long for one run");

    const list = (count: number) => `${READY_TEXT}\n${lines(count - 3, (n) => `- task ${n}`)}`;
    expect(judged({ description: list(MANY_TASKS) }).readiness).toBe("ready");
    expect(judged({ description: list(MANY_TASKS + 1) })).toEqual({
      readiness: "needs_input",
      reason: "Many tasks: split it",
    });
  });

  it("counts list items and table rows as tasks, but not a table's header", () => {
    expect(tasksIn("- a\n* b\n+ c\n1. d\n2) e\nplain line\n-not a list")).toBe(5);
    const table = (rows: number) => `| Screen | State |\n|---|:---:|\n${lines(rows, (n) => `| s${n} | phone |`)}`;
    expect(tasksIn(table(3))).toBe(3);
    expect(tasksIn(`${table(2)}\n\n${table(2)}\n- one more`)).toBe(5);
    // A table with no line under its header is counted whole.
    expect(tasksIn("| a |\n| b |")).toBe(2);
  });

  it("offers the most urgent ready ticket first, and the newest among equals", () => {
    const row = (key: string, priority: number, minutesAgo: number) => ({
      key,
      priority,
      updatedAt: at(minutesAgo),
    });
    const rows = [row("none", 0, 1), row("low", 4, 1), row("high", 2, 1), row("urgent-old", 1, 50), row("urgent-new", 1, 5)];
    expect([...rows].sort(byUrgency).map((r) => r.key)).toEqual([
      "urgent-new",
      "urgent-old",
      "high",
      "low",
      "none",
    ]);
  });
});

describe("a UI ticket that links a design", () => {
  const DESIGN = `${READY_TEXT}\n\nDesign: https://www.figma.com/design/abc123/Invoices?node-id=1-2`;
  const asked = (figma: boolean | null | undefined, change: Partial<OpenIssue> = {}) =>
    judge({ ...openIssue(1, { description: DESIGN, ...change }), figma });

  it("waits for Figma to be connected, and is not held back when that is not known", () => {
    expect(asked(true)).toEqual({ readiness: "ready", reason: "Has acceptance criteria" });
    expect(asked(false)).toEqual({ readiness: "needs_input", reason: "Has Figma links, but Figma is not connected" });
    expect(asked(null)).toEqual({ readiness: "ready", reason: "Has Figma links, but Figma could not be checked" });
    // Left out, as for a draft: judged without it.
    expect(asked(undefined)).toEqual({ readiness: "ready", reason: "Has acceptance criteria" });
  });

  it("is any ticket the backend is not named for, and its own gaps come first", () => {
    expect(asked(false, { title: "Ticket 1" }).readiness).toBe("needs_input");
    expect(asked(false, { title: "[FE-RN] Ticket 1" }).readiness).toBe("needs_input");
    expect(asked(false, { title: "[BE] Ticket 1" })).toEqual({ readiness: "ready", reason: "Has acceptance criteria" });
    expect(asked(false, { description: "See https://figma.com/file/abc123" })).toEqual({
      readiness: "needs_input",
      reason: "Too short to act on",
    });
    expect(judge({ ...openIssue(1), figma: false })).toEqual({ readiness: "ready", reason: "Has acceptance criteria" });
  });
});

/** Figma's server as Settings keeps it. */
const FIGMA_SERVER: StoredServer = {
  id: "figma",
  name: "Figma",
  url: FIGMA_URL,
  repos: ["mobile", "web"],
  access: "read",
  token: true,
  rev: "0a1b2c3d",
  addedBy: "octo-cat",
  addedAt: at(DAY),
  changedBy: "octo-cat",
  changedAt: at(DAY),
};

/**
 * Settings' bucket, in memory: Figma's server and how its last test went, or a list of servers
 * that cannot be read.
 */
function figmaBucket(deps: Deps, test: "passed" | "failed" | "unreadable") {
  const kept = new Map<string, unknown>([
    [SERVERS_KEY, test === "unreadable" ? { v: 1, servers: "not a list" } : serversDocument([FIGMA_SERVER])],
    [
      testKey(FIGMA_SERVER.id),
      {
        v: 1,
        last: {
          runId: "0123456789ab",
          rev: FIGMA_SERVER.rev,
          at: at(60),
          ok: test !== "failed",
          detail: test === "failed" ? "The server refused the token (401)." : "Connected headless.",
          total: 1,
          tools: [{ name: "get_design_context", readOnly: true }],
        },
      },
    ],
  ]);
  const objects: ObjectStorePort = {
    getJson: async (key) => structuredClone(kept.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => {
      kept.set(checkedKey(key), structuredClone(value));
    },
    uploadUrl: async () => {
      throw new Error("Home uploads nothing");
    },
    downloadUrl: async () => {
      throw new Error("Home downloads nothing");
    },
  };
  deps.ui.objects = objects;
  deps.ui.store = configStore(objects);
}

describe("the backlog on Home", () => {
  it("judges every open ticket without the label, and names the best ready one", () => {
    const home = buildHome([], new Map(), NOW, {
      teamKey: "ENG",
      open: {
        issues: [
          openIssue(1, { priority: 3 }),
          openIssue(2, { priority: 2, title: "[BE] Ticket 2" }),
          openIssue(3, { description: "" }),
          openIssue(4, { labels: ["Improvement", "Autopilot"] }),
          openIssue(5, { url: "https://evil.example/ENG-5" }),
          openIssue(6, { title: "Dashboard sections", children: 2 }),
        ],
        more: true,
      },
      github: null,
    });
    expect(home.backlog).toEqual([
      {
        key: "ENG-1",
        title: "Ticket 1",
        url: "https://linear.app/acme/issue/ENG-1/ticket",
        repo: "web",
        priority: 3,
        assignee: null,
        updatedAt: at(1),
        readiness: "ready",
        reason: "Has acceptance criteria",
      },
      expect.objectContaining({ key: "ENG-2", repo: "backend", title: "Ticket 2", readiness: "ready" }),
      expect.objectContaining({ key: "ENG-3", readiness: "needs_input", reason: "No description" }),
      expect.objectContaining({ key: "ENG-6", repo: null, readiness: "not_suitable" }),
    ]);
    // The labelled ticket is Autopilot's already, and counts as open.
    expect(home.summary).toEqual({ openTickets: 6, more: true, ready: 2, openPulls: null, merged30: null });
    // Priority 2 is more urgent than 3.
    expect(home.suggested).toBe("ENG-2");
  });

  it("suggests nothing when nothing is ready", () => {
    const home = buildHome([], new Map(), NOW, {
      teamKey: "ENG",
      open: { issues: [openIssue(1, { description: "Too short." })], more: false },
    });
    expect(home.suggested).toBeNull();
    expect(home.summary?.ready).toBe(0);
  });

  it("comes from Linear with every look at Home", async () => {
    const { deps } = ready({ open: [openIssue(7), openIssue(8, { stateType: "started" })] });
    const home = await homeOf(deps);
    expect(home.backlog?.map((row) => `${row.key} ${row.readiness}`)).toEqual([
      "ENG-7 ready",
      "ENG-8 not_suitable",
    ]);
    expect(home.suggested).toBe("ENG-7");
  });

  it("is left out, and Home still shows, when Linear cannot list the open tickets", async () => {
    const { deps } = ready({
      board: [boardTicket(48, "[FE-web] Fix the total", [])],
      openError: new Error("Linear answered 400: too complex"),
    });
    const home = await homeOf(deps);
    expect(home.tickets.map((ticket) => ticket.key)).toEqual(["ENG-48"]);
    expect(home.backlog).toBeUndefined();
    expect(home.summary).toBeUndefined();
    expect(home.suggested).toBeUndefined();
    expect(noted(deps)).toContain(
      "GET /api/home | Linear could not list the open tickets: Error: Linear answered 400: too complex",
    );
  });

  it("shows the last list, with its age, when Linear cannot list them again", async () => {
    const { deps, world, asked } = ready({ open: [openIssue(7)] });
    expect((await homeOf(deps)).backlogAt).toBe(new Date(NOW).toISOString());

    world.openError = new Error("Linear answered 503");
    deps.now = () => NOW + HOME_TTL_MS;
    const home = await homeOf(deps);
    expect(home.backlog?.map((row) => row.key)).toEqual(["ENG-7"]);
    expect(home.backlogAt).toBe(new Date(NOW).toISOString());
    expect(home.generatedAt).toBe(new Date(NOW + HOME_TTL_MS).toISOString());

    // Not asked again at every look: a minute after the failure.
    const opens = () => asked.filter((what) => what === "linear open ENG").length;
    expect(opens()).toBe(2);
    deps.now = () => NOW + 2 * HOME_TTL_MS;
    await homeOf(deps);
    expect(opens()).toBe(2);
    world.openError = undefined;
    deps.now = () => NOW + HOME_TTL_MS + OPEN_RETRY_MS;
    expect((await homeOf(deps)).backlogAt).toBe(new Date(NOW + HOME_TTL_MS + OPEN_RETRY_MS).toISOString());
    expect(opens()).toBe(3);
  });

  it("holds back a UI ticket that links a design while Figma is not connected", async () => {
    const design = `${READY_TEXT}\n\nDesign: https://www.figma.com/design/abc123/Invoices`;
    const open = [
      openIssue(1, { description: design }),
      openIssue(2, { title: "[BE] Ticket 2", description: design }),
      openIssue(3),
    ];
    const backlog = async (test: "passed" | "failed" | "unreadable") => {
      const { deps } = ready({ open });
      figmaBucket(deps, test);
      const home = await homeOf(deps);
      const rows = home.backlog?.map((row) => `${row.key} ${row.readiness}: ${row.reason}`);
      return { rows, ready: home.summary?.ready, suggested: home.suggested };
    };
    const ready2 = "ENG-2 ready: Has acceptance criteria";
    const ready3 = "ENG-3 ready: Has acceptance criteria";
    expect(await backlog("failed")).toEqual({
      rows: ["ENG-1 needs_input: Has Figma links, but Figma is not connected", ready2, ready3],
      ready: 2,
      suggested: "ENG-2",
    });
    expect(await backlog("passed")).toEqual({
      rows: ["ENG-1 ready: Has acceptance criteria", ready2, ready3],
      ready: 3,
      suggested: "ENG-1",
    });
    expect(await backlog("unreadable")).toEqual({
      rows: ["ENG-1 ready: Has Figma links, but Figma could not be checked", ready2, ready3],
      ready: 3,
      suggested: "ENG-1",
    });
  });
});

const merged = (number: number, daysAgo: number, change: Partial<MergedPull> = {}): MergedPull => ({
  number,
  title: `Change ${number}`,
  url: `https://github.com/acme/site/pull/${number}`,
  mergedAt: at(daysAgo * DAY),
  author: "octo-cat",
  branch: `octo/change-${number}`,
  ...change,
});

describe("GitHub on Home", () => {
  it("counts open pull requests and lists the last 30 days of merges", async () => {
    const { deps, asked } = ready({
      openPulls: { "api": 2, app: 1, site: 4 },
      merged: {
        site: [
          merged(90, 1, { branch: "mona/eng-593-legal-pages" }),
          merged(91, 31),
        ],
        "api": [
          merged(30, 2, {
            title: "[ENG-12] Readiness handler",
            url: "https://github.com/acme/api/pull/30",
          }),
        ],
      },
    });
    const home = await homeOf(deps);
    expect(home.summary).toMatchObject({ openPulls: 7, merged30: 2 });
    expect(home.githubAt).toBe(new Date(NOW).toISOString());
    expect(home.activity.map((event) => event.text)).toEqual([
      "ENG-593 · Web #90 merged: Change 90",
      "Backend #30 merged: [ENG-12] Readiness handler",
    ]);
    expect(home.activity[0]).toMatchObject({
      id: "pull:acme/site#90",
      actor: "person",
      who: "octo-cat",
      url: "https://github.com/acme/site/pull/90",
    });
    expect(asked.filter((what) => what.startsWith("github count")).sort()).toEqual([
      "github count api with token-pulls",
      "github count app with token-pulls",
      "github count site with token-pulls",
    ]);

    // Reused for a minute.
    deps.now = () => NOW + HOME_TTL_MS;
    await homeOf(deps);
    expect(asked.filter((what) => what.startsWith("github count"))).toHaveLength(3);
    deps.now = () => NOW + GITHUB_TTL_MS;
    await homeOf(deps);
    expect(asked.filter((what) => what.startsWith("github count"))).toHaveLength(6);
  });

  it("lets Autopilot's own line stand for its own pull request", async () => {
    const claims: RunClaims = {
      v: 1,
      runId: "39319cefdfcc",
      issueId: "issue-48",
      issueKey: "ENG-48",
      repo: "acme/site",
      branch: "autopilot/eng-48-x",
      exp: NOW / 1000 + 600,
    };
    const pull: PullState = {
      number: 48,
      url: "https://github.com/acme/site/pull/48",
      state: "merged",
      endedAt: at(60),
      mergedBy: "octo-cat",
    };
    const { deps } = ready({
      board: [
        boardTicket(48, "[FE-web] Fix the total", [
          note(say.startedComment({ repo: claims.repo, branch: claims.branch, runId: claims.runId, taskId: "t" }), 90),
          note(say.resultComment(claims, opened(48)), 80),
        ]),
      ],
      pulls: { 48: pull },
      merged: { site: [merged(48, 0, { mergedAt: at(60), author: "autopilot[bot]" })] },
    });
    const home = await homeOf(deps);
    const lines = home.activity.filter((event) => event.id === "pull:acme/site#48");
    expect(lines).toEqual([expect.objectContaining({ text: "Merged the pull request for ENG-48", who: "octo-cat" })]);
  });

  it("keeps GitHub's last answer, with its age, when GitHub does not answer", async () => {
    const { deps, world } = ready({ openPulls: { site: 3 } });
    await homeOf(deps);
    world.listError = new Error("GitHub answered 502: Bad Gateway");
    deps.now = () => NOW + GITHUB_TTL_MS + 1;
    const home = await homeOf(deps);
    expect(home.summary?.openPulls).toBe(3);
    expect(home.githubAt).toBe(new Date(NOW).toISOString());
    expect(home.setup?.find((item) => item.key === "github")?.state).toBe("connected");
    expect(noted(deps)).toContain(
      "GET /api/home | GitHub could not be read: Error: GitHub answered 502: Bad Gateway",
    );
  });

  it("asks GitHub again a minute after it failed, not at every look", async () => {
    const { deps, world, asked } = ready({ listError: new Error("GitHub answered 403: rate limit") });
    await homeOf(deps);
    const counts = () => asked.filter((what) => what.startsWith("github count")).length;
    expect(counts()).toBe(3);
    deps.now = () => NOW + HOME_TTL_MS;
    await homeOf(deps);
    expect(counts()).toBe(3);
    world.listError = undefined;
    world.openPulls = { site: 2 };
    deps.now = () => NOW + GITHUB_RETRY_MS;
    expect((await homeOf(deps)).summary?.openPulls).toBe(2);
    expect(counts()).toBe(6);
  });

  it("says when there are more pull requests than were counted", async () => {
    const { deps } = ready({ openPulls: { site: 1000 }, pullsMore: true, mergedMore: true });
    expect((await homeOf(deps)).summary).toMatchObject({
      openPulls: 1000,
      pullsMore: true,
      mergedMore: true,
    });
  });

  it("says so when GitHub has never answered", async () => {
    const { deps } = ready({ listError: new Error("GitHub answered 500: oops") });
    const home = await homeOf(deps);
    expect(home.summary).toMatchObject({ openPulls: null, merged30: null });
    expect(home.githubAt).toBeNull();
    expect(home.setup?.find((item) => item.key === "github")).toEqual({
      key: "github",
      state: "unchecked",
      detail: "Could not be reached",
    });
  });

  it("finds the ticket a pull request names", () => {
    expect(ticketOf({ branch: "mona/eng-593-legal", title: "x" }, "ENG")).toBe("ENG-593");
    expect(ticketOf({ branch: "main-fix", title: "[ENG-12] Fix" }, "ENG")).toBe("ENG-12");
    expect(ticketOf({ branch: "feature/ENG-7", title: "ENG-8" }, "ENG")).toBe("ENG-7");
    // A ticket's later round, on a new branch after its pull request was merged (launch.ts).
    expect(ticketOf({ branch: "autopilot/eng-611-project-hub-2", title: "x" }, "ENG")).toBe("ENG-611");
    expect(ticketOf({ branch: "autopilot/eng-7-3", title: "x" }, "ENG")).toBe("ENG-7");
    for (const pull of [
      { branch: "risky-12", title: "TAENG-12" },
      { branch: "eng-0", title: "ABC-12" },
      { branch: "eng-12345678", title: "" },
    ]) {
      expect(ticketOf(pull, "ENG"), pull.branch).toBeNull();
    }
  });
});

describe("the repositories' checks", () => {
  const MOBILE_TEST = "on:\n  push:\n    branches: [main]\n  pull_request:\n";
  const DEPLOY = "on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n";

  it("finds pull request checks, tests, a deploy and notes for agents", () => {
    expect(
      judgeRepo(
        [".github/workflows/test.yml", ".github/workflows/android-release.yml", "__tests__/App.test.tsx", "src/a.spec.ts", "CLAUDE.md"],
        [
          { path: ".github/workflows/test.yml", text: MOBILE_TEST },
          { path: ".github/workflows/android-release.yml", text: DEPLOY },
        ],
      ),
    ).toEqual([
      { key: "pr_checks", ok: true, detail: "test.yml runs on pull requests" },
      { key: "tests", ok: true, detail: "2 test files" },
      { key: "deploy", ok: true, detail: "android-release.yml" },
      { key: "agent_notes", ok: true, detail: "CLAUDE.md" },
    ]);
  });

  it("reads the trigger of a workflow, not every mention of pull requests", () => {
    const runs = [
      "on: pull_request",
      "on: [push, pull_request]",
      "'on': pull_request_target",
      "on:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n",
      "name: CI\non:\n  - push\n  - pull_request\njobs: {}\n",
      "on:\n- push\n- pull_request\n",
      '"on":\n  pull_request: {}  # every pull request\n',
      "on: [\n  push,\n  pull_request\n]\n",
      "on: { push: { branches: [main] }, pull_request: {} }",
      "%YAML 1.1\n---\non: pull_request\n",
    ];
    for (const text of runs) expect(runsOnPullRequests(text), text).toBe(true);
    const doesNot = [
      "on: push",
      "on: [push] # pull_request later",
      "on: pull_request_review",
      "on:\n  push:\n  pull_request_review:\n",
      "name: Pull request checks\non:\n  push:\njobs:\n  a:\n    if: github.event_name == 'pull_request'\n",
      "on:\n  workflow_dispatch:\n    inputs:\n      pull_request:\n        description: number\n",
      "on:\n  push:\n# pull_request is off\n",
      "jobs:\n  a:\n    steps:\n      - run: echo pull_request\n",
      "on: { workflow_dispatch: { inputs: { pull_request: { description: PR } } } }",
      "on: [push\njobs: pull_request",
    ];
    for (const text of doesNot) expect(runsOnPullRequests(text), text).toBe(false);
  });

  it("says a check is not known when the repository could not be read whole", () => {
    // GitHub cut the list of files short: what was not found may be in the part left out.
    expect(judgeRepo(["src/a.ts", "src/b.test.ts"], [], true)).toEqual([
      { key: "pr_checks", ok: null, detail: "Too many files to read them all" },
      { key: "tests", ok: true, detail: "1+ test files" },
      { key: "deploy", ok: null, detail: "Too many files to read them all" },
      { key: "agent_notes", ok: null, detail: "Too many files to read them all" },
    ]);
    // More workflows than are read: the deploy is known by name, the trigger is not.
    const names = Array.from({ length: MAX_WORKFLOWS + 2 }, (_, n) => `.github/workflows/w${n}.yml`);
    const read = names.slice(0, MAX_WORKFLOWS).map((path) => ({ path, text: "on: push" }));
    const checks = judgeRepo([...names, ".github/workflows/release.yml"], read);
    expect(checks[0]).toEqual({
      key: "pr_checks",
      ok: null,
      detail: `None of the first ${MAX_WORKFLOWS} of ${MAX_WORKFLOWS + 3} workflows`,
    });
    expect(checks[2]).toEqual({ key: "deploy", ok: true, detail: "release.yml" });
  });

  it("names what is missing", () => {
    // The backend: a deploy on push, a workflow run by hand, and no check on pull requests.
    expect(
      judgeRepo(
        ["pkg/ai/client_test.go", "go.mod"],
        [
          { path: ".github/workflows/ecs-deployment.yaml", text: DEPLOY },
          { path: ".github/workflows/test-variables.yaml", text: "on:\n  workflow_dispatch:\n# pull_request is not on\n" },
        ],
      ),
    ).toEqual([
      { key: "pr_checks", ok: false, detail: "No workflow runs on pull requests" },
      { key: "tests", ok: true, detail: "1 test file" },
      { key: "deploy", ok: true, detail: "ecs-deployment.yaml" },
      { key: "agent_notes", ok: false, detail: "No CLAUDE.md or AGENTS.md" },
    ]);
    // The web app: no workflows, and Amplify builds it.
    expect(judgeRepo(["amplify.yml", "AGENTS.md", "node_modules/x/test/a.js"], [])).toEqual([
      { key: "pr_checks", ok: false, detail: "No workflows" },
      { key: "tests", ok: false, detail: "No test files found" },
      { key: "deploy", ok: true, detail: "Amplify builds it" },
      { key: "agent_notes", ok: true, detail: "AGENTS.md" },
    ]);
    expect(judgeRepo(["docs/CLAUDE.md", "src/index.ts"], [{ path: ".github/workflows/lint.yml", text: "on: [pull_request]" }])).toEqual([
      { key: "pr_checks", ok: true, detail: "lint.yml runs on pull requests" },
      { key: "tests", ok: false, detail: "No test files found" },
      { key: "deploy", ok: false, detail: "No deploy workflow found" },
      { key: "agent_notes", ok: false, detail: "No CLAUDE.md or AGENTS.md" },
    ]);
  });

  it("reads each repository's files with a read-only token, every ten minutes", async () => {
    const { deps, asked, tokens } = ready({
      files: {
        app: {
          ".github/workflows/test.yml": MOBILE_TEST,
          "__tests__/App.test.tsx": "",
          "CLAUDE.md": "",
        },
      },
    });
    const home = await homeOf(deps);
    expect(home.repos?.map((repo) => `${repo.name} ${repo.checks?.filter((check) => check.ok).length}`)).toEqual([
      "acme/api 0",
      "acme/app 3",
      "acme/site 0",
    ]);
    expect(home.repos?.[1]?.checkedAt).toBe(new Date(NOW).toISOString());
    expect(tokens.filter((token) => token.access === "read")).toHaveLength(3);
    expect(asked).toContain("github file app/.github/workflows/test.yml with token-read");

    // Home itself is reused for a few seconds. Here it is looked at afresh each time.
    deps.now = () => NOW + REPO_CHECKS_TTL_MS - 1;
    deps.webMemory.home = undefined;
    await homeOf(deps);
    expect(asked.filter((what) => what.startsWith("github tree"))).toHaveLength(3);
    deps.now = () => NOW + REPO_CHECKS_TTL_MS;
    deps.webMemory.home = undefined;
    await homeOf(deps);
    expect(asked.filter((what) => what.startsWith("github tree"))).toHaveLength(6);
  });

  it("keeps a repository's last checks when it cannot be read, and tries again a minute later", async () => {
    const { deps, world, asked } = ready({ files: { site: { "amplify.yml": "" } } });
    await homeOf(deps);
    world.treeError = new Error("GitHub answered 502: Bad Gateway");
    deps.now = () => NOW + REPO_CHECKS_TTL_MS;
    const home = await homeOf(deps);
    const web = home.repos?.find((repo) => repo.repo === "web");
    expect(web?.checkedAt).toBe(new Date(NOW).toISOString());
    expect(web?.checks?.find((check) => check.key === "deploy")?.ok).toBe(true);

    world.treeError = undefined;
    deps.now = () => NOW + REPO_CHECKS_TTL_MS + 60_000;
    const later = await homeOf(deps);
    expect(later.repos?.find((repo) => repo.repo === "web")?.checkedAt).toBe(
      new Date(NOW + REPO_CHECKS_TTL_MS + 60_000).toISOString(),
    );
    expect(asked.filter((what) => what === "github tree site with token-read")).toHaveLength(3);
  });

  it("says when a repository has never been read", async () => {
    const { deps } = ready({ treeError: new Error("GitHub answered 404: Not Found") });
    const home = await homeOf(deps);
    expect(home.repos?.every((repo) => repo.checks === null && repo.checkedAt === null)).toBe(true);
  });
});

let noteCount = 0;
const note = (body: string, minutesAgo: number): BoardNote => ({
  id: `note-${++noteCount}`,
  body,
  createdAt: at(minutesAgo),
});
const boardTicket = (number: number, title: string, notes: BoardNote[]): BoardIssue => ({
  id: `issue-${number}`,
  identifier: `ENG-${number}`,
  title,
  url: `https://linear.app/acme/issue/ENG-${number}/x`,
  updatedAt: at(1),
  stateType: "started",
  notes,
});
const runOf = (number: number): Extract<RunClaims, { repo: string }> => ({
  v: 1,
  runId: `39319cefdf${String(number).padStart(2, "0")}`,
  issueId: `issue-${number}`,
  issueKey: `ENG-${number}`,
  repo: "acme/site",
  branch: `autopilot/eng-${number}-x`,
  exp: NOW / 1000 + 600,
});
const opened = (number: number, summary = "Changed two files."): RunResult => ({
  status: "pr_opened",
  summary,
  prUrl: `https://github.com/acme/site/pull/${number}`,
  prNumber: number,
});
/** A ticket whose one run ended as given, `minutesAgo`. */
const ranOn = (number: number, result: RunResult, minutesAgo: number) => {
  const claims = runOf(number);
  return boardTicket(number, "[FE-web] A change", [
    note(say.startedComment({ repo: claims.repo, branch: claims.branch, runId: claims.runId, taskId: "t" }), minutesAgo + 10),
    note(say.resultComment(claims, result), minutesAgo),
  ]);
};

describe("the setup checklist", () => {
  it("shows what was seen working on day 0, and what is not set up", async () => {
    const { deps } = ready();
    const home = await homeOf(deps);
    expect(home.setup).toEqual([
      { key: "linear", state: "connected", detail: "Team ENG" },
      { key: "github", state: "connected", detail: "3 repositories" },
      { key: "claude", state: "unchecked", detail: "Checked at the first run" },
      { key: "codex", state: "unchecked", detail: "Checked at the first pull request" },
      { key: "figma", state: "missing", detail: "Not connected to Autopilot" },
      { key: "aws", state: "connected", detail: "Workers run on ECS" },
    ]);
  });

  it("names the install's own runner where there is no AWS", async () => {
    const { deps } = ready();
    deps.env.runtime = "docker";
    expect((await homeOf(deps)).setup?.find((item) => item.key === "aws")).toEqual({
      key: "aws",
      name: "Docker",
      state: "connected",
      detail: "Workers run in containers on this machine",
    });
    const kube = ready({ ecsError: new Error("forbidden") });
    kube.deps.env.runtime = "kubernetes";
    expect((await homeOf(kube.deps)).setup?.find((item) => item.key === "aws")).toEqual({
      key: "aws",
      name: "Kubernetes",
      state: "unchecked",
      detail: "Kubernetes could not be reached",
    });
  });

  it("shows Figma as Settings has it: connected, not set up, or not known", async () => {
    const figma = async (test: "passed" | "failed" | "unreadable") => {
      const { deps } = ready();
      figmaBucket(deps, test);
      return { item: (await homeOf(deps)).setup?.find((item) => item.key === "figma"), noted: noted(deps) };
    };
    expect((await figma("passed")).item).toEqual({ key: "figma", state: "connected", detail: "Runs can read its designs" });
    expect((await figma("failed")).item).toEqual({ key: "figma", state: "missing", detail: "Not connected to Autopilot" });
    const unknown = await figma("unreadable");
    expect(unknown.item).toEqual({ key: "figma", state: "unchecked", detail: "Not known: Settings could not be read" });
    expect(unknown.noted.join("\n")).toContain("figma | the MCP servers could not be read");
  });

  it("does not wait for Figma longer than for production: Figma is then not known", async () => {
    expect(FIGMA_WAIT_MS).toBe(SUMMARY_WAIT_MS);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { deps } = ready({ open: [openIssue(1, { description: `${READY_TEXT}\n\nhttps://www.figma.com/design/a` })] });
      figmaBucket(deps, "passed");
      deps.ui.store = { get: () => new Promise(() => {}), put: async () => undefined };
      // The team key, the repositories and the models were read a moment ago (connector-config.ts,
      // repositories.ts, models.ts), so only Figma waits on the bucket.
      deps.webMemory.team = deps.now();
      deps.webMemory.teamRead = true;
      deps.webMemory.repos = deps.now();
      deps.webMemory.reposRead = true;
      deps.webMemory.models = deps.now();
      const answer = homeOf(deps);
      await vi.advanceTimersByTimeAsync(FIGMA_WAIT_MS);
      const home = await answer;
      expect(home.setup?.find((item) => item.key === "figma")?.state).toBe("unchecked");
      expect(home.backlog?.[0]?.reason).toBe("Has Figma links, but Figma could not be checked");
      expect(noted(deps)).toContain("figma | the MCP servers were not read in time");
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts Claude and Codex once a run showed them working", () => {
    const home = buildHome(
      [
        ranOn(7, opened(7, "Changed two files.\n\nCodex check: approve."), 30),
        ranOn(8, { status: "no_changes", summary: "Nothing to change." }, 20),
      ],
      new Map(),
      NOW,
      { teamKey: "ENG", aws: true },
    );
    expect(home.setup?.find((item) => item.key === "claude")).toEqual({
      key: "claude",
      state: "connected",
      detail: "Last worked on ENG-8",
      at: at(20),
    });
    expect(home.setup?.find((item) => item.key === "codex")).toEqual({
      key: "codex",
      state: "connected",
      detail: "Reviewed ENG-7's pull request",
      at: at(30),
    });
  });

  it("says why Codex did not run, by the worker's own last line", () => {
    const summary =
      "The agent wrote: Codex check: approve.\nCodex check: approve.\n\nCodex check did not run: No Codex API key is set.";
    const home = buildHome([ranOn(9, opened(9, summary), 5)], new Map(), NOW, { teamKey: "ENG", aws: true });
    expect(home.setup?.find((item) => item.key === "codex")).toEqual({
      key: "codex",
      state: "missing",
      detail: "Did not run on ENG-9: No Codex API key is set.",
      at: at(5),
    });
  });

  it("asks ECS at most once a minute", async () => {
    const { deps, world } = ready({ ecsError: new Error("AccessDeniedException") });
    const home = await homeOf(deps);
    expect(home.setup?.find((item) => item.key === "aws")).toEqual({
      key: "aws",
      state: "unchecked",
      detail: "ECS could not be reached",
    });
    world.ecsError = undefined;
    // Home itself is reused for a few seconds. Here it is looked at afresh each time.
    deps.now = () => NOW + AWS_TTL_MS - 1;
    deps.webMemory.home = undefined;
    expect((await homeOf(deps)).setup?.find((item) => item.key === "aws")?.state).toBe("unchecked");
    deps.now = () => NOW + AWS_TTL_MS;
    deps.webMemory.home = undefined;
    expect((await homeOf(deps)).setup?.find((item) => item.key === "aws")?.state).toBe("connected");
  });
});

describe("sending a ticket from Home", () => {
  const send = (body: unknown, token: string | null = sessionFor()) =>
    call("POST", "/api/send", typeof body === "string" ? body : JSON.stringify(body), token);
  const unlabelled = { ...structuredClone(ISSUE), labels: [{ id: "label-bug", name: "Bug" }], stateType: "backlog" };
  /** The bucket, in memory. */
  const bucket = (kept: Map<string, unknown>): ObjectStorePort => ({
    getJson: async (key) => structuredClone(kept.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => {
      kept.set(checkedKey(key), structuredClone(value));
    },
    uploadUrl: async () => {
      throw new Error("sending uploads nothing");
    },
    downloadUrl: async () => {
      throw new Error("sending downloads nothing");
    },
  });

  it("keeps the model and effort picked for the ticket, then puts the label on", async () => {
    const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
    const kept = new Map<string, unknown>();
    deps.ui.objects = bucket(kept);
    const response = await http(send({ ticket: "ENG-42", model: "claude-sonnet-5-6", effort: "high" }), deps);
    expect(response.statusCode).toBe(200);
    // Marked as sent once the label went on: who put it on, and when.
    expect(kept.get("config/claude/ENG-42.json")).toEqual({
      v: 1,
      model: "claude-sonnet-5-6",
      effort: "high",
      by: "octo-cat",
      at: new Date(NOW).toISOString(),
      sent: { by: "octo-cat", at: new Date(NOW).toISOString(), run: null },
    });
    expect(labelled).toEqual(["issue-uuid-1"]);
    expect(noted(deps).at(-1)).toBe("POST /api/send | octo-cat sent ENG-42, on claude-sonnet-5-6 at high effort");

    // Sent with no pick, the default is kept: an older pick for the ticket does not linger.
    const again = ready({ issue: structuredClone(unlabelled) });
    again.deps.ui.objects = bucket(kept);
    expect((await http(send({ ticket: "ENG-42" }), again.deps)).statusCode).toBe(200);
    expect(kept.get("config/claude/ENG-42.json")).toMatchObject({ model: "claude-opus-5-6", effort: "max" });

    // A page open since before the upgrade sends a model no longer offered: the one that took its
    // place is kept, at the effort picked. One Autopilot never knew is refused.
    for (const [asked, meant] of [["claude-opus-5-5", "claude-opus-5-6"], ["claude-sonnet-5-5", "claude-sonnet-5-6"]] as const) {
      const old = ready({ issue: structuredClone(unlabelled) });
      old.deps.ui.objects = bucket(kept);
      expect((await http(send({ ticket: "ENG-42", model: asked, effort: "low" }), old.deps)).statusCode).toBe(200);
      expect(kept.get("config/claude/ENG-42.json")).toMatchObject({ model: meant, effort: "low" });
      expect(noted(old.deps).at(-1)).toBe(`POST /api/send | octo-cat sent ENG-42, on ${meant} at low effort`);
    }
    const unknown = ready({ issue: structuredClone(unlabelled) });
    unknown.deps.ui.objects = bucket(kept);
    expect((await http(send({ ticket: "ENG-42", model: "claude-opus-4-1", effort: "max" }), unknown.deps)).statusCode).toBe(400);
  });

  it("keeps the skill picked for the ticket with its model, and forgets it when it is sent without one", async () => {
    const { deps } = ready({ issue: structuredClone(unlabelled) });
    const kept = new Map<string, unknown>();
    deps.ui.objects = bucket(kept);
    const response = await http(send({ ticket: "ENG-42", model: "claude-sonnet-5-6", effort: "high", skill: "team-task" }), deps);
    expect(response.statusCode).toBe(200);
    expect(kept.get("config/claude/ENG-42.json")).toEqual({
      v: 1,
      model: "claude-sonnet-5-6",
      effort: "high",
      skill: "team-task",
      by: "octo-cat",
      at: new Date(NOW).toISOString(),
      sent: { by: "octo-cat", at: new Date(NOW).toISOString(), run: null },
    });
    expect(noted(deps).at(-1)).toBe("POST /api/send | octo-cat sent ENG-42, on claude-sonnet-5-6 at high effort, with the skill team-task");

    // A null skill is Autopilot's call, as a left-out one is; and a later send without one drops the old pick.
    const again = ready({ issue: structuredClone(unlabelled) });
    again.deps.ui.objects = bucket(kept);
    expect((await http(send({ ticket: "ENG-42", skill: null }), again.deps)).statusCode).toBe(200);
    expect(kept.get("config/claude/ENG-42.json")).not.toHaveProperty("skill");
  });

  /** The bucket, in memory, with S3's conditional writes. */
  const tagged = (kept: Map<string, unknown>): ObjectStorePort & ConditionalObjects => {
    const tags = new Map<string, number>();
    let version = 0;
    const put = (key: string, value: unknown) => {
      kept.set(checkedKey(key), structuredClone(value));
      tags.set(key, ++version);
    };
    return {
      ...bucket(kept),
      putJson: async (key, value) => put(key, value),
      getJsonTagged: async (key) => (kept.has(checkedKey(key)) ? { value: structuredClone(kept.get(key)), etag: `"v${tags.get(key) ?? 0}"` } : null),
      putJsonIf: async (key, value, condition) => {
        const there = kept.has(checkedKey(key));
        const holds = "ifNoneMatch" in condition ? !there : there && condition.ifMatch === `"v${tags.get(key) ?? 0}"`;
        if (!holds) return null;
        put(key, value);
        return `"v${version}"`;
      },
    };
  };

  it("sends a ticket pressed twice at the same moment once, keeping the pick of the send that won", async () => {
    const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
    const kept = new Map<string, unknown>();
    // Sent before with another pick, and taken off since: that pick is still in the bucket.
    kept.set("config/claude/ENG-42.json", { v: 1, model: "claude-haiku-5-5", effort: "low", by: "someone", at: new Date(NOW - 86_400_000).toISOString() });
    deps.ui.objects = tagged(kept);
    // Both read the ticket before either has put the label on.
    const linear = await deps.linear();
    let reading = 0;
    deps.linear = async () => ({
      ...linear,
      getIssue: async (id) => {
        // A copy, as Linear answers: the label one send puts on is not in what the other read.
        const issue = structuredClone(await linear.getIssue(id));
        reading++;
        while (reading < 2) await new Promise((resolve) => setTimeout(resolve, 1));
        return issue;
      },
    });
    const [sonnet, opus] = await Promise.all([
      http(send({ ticket: "ENG-42", model: "claude-sonnet-5-6", effort: "high" }), deps),
      http(send({ ticket: "ENG-42", model: "claude-opus-5-6", effort: "medium" }), deps),
    ]);
    const answers = [JSON.parse(sonnet.body), JSON.parse(opus.body)];
    expect(answers.filter((answer) => answer.already === true)).toHaveLength(1);
    expect(answers.filter((answer) => answer.ok === true && answer.already === undefined)).toHaveLength(1);
    expect(labelled).toEqual(["issue-uuid-1"]);
    const won = answers[0].already === true ? { model: "claude-opus-5-6", effort: "medium" } : { model: "claude-sonnet-5-6", effort: "high" };
    expect(kept.get("config/claude/ENG-42.json")).toEqual({ v: 1, ...won, by: "octo-cat", at: new Date(NOW).toISOString(), sent: { by: "octo-cat", at: new Date(NOW).toISOString(), run: null } });
  });

  it("leaves nothing in the way of the next send when the label could not be put on", async () => {
    const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
    const kept = new Map<string, unknown>();
    deps.ui.objects = tagged(kept);
    const linear = await deps.linear();
    deps.linear = async () => ({
      ...linear,
      addLabel: async () => {
        throw new Error("Linear answered 503: Unavailable");
      },
    });
    expect((await http(send({ ticket: "ENG-42", model: "claude-sonnet-5-6", effort: "high" }), deps)).statusCode).toBe(502);
    deps.linear = async () => linear;
    const again = await http(send({ ticket: "ENG-42", model: "claude-sonnet-5-6", effort: "low" }), deps);
    expect(JSON.parse(again.body)).toEqual({ ok: true });
    expect(labelled).toEqual(["issue-uuid-1"]);
    expect(kept.get("config/claude/ENG-42.json")).toMatchObject({ model: "claude-sonnet-5-6", effort: "low" });
  });

  /**
   * Two sends of the ticket, the second pressed while the first holds the ticket's pick and puts
   * the label on: `label` is what the first's label does. The second's waits end once the first answered.
   */
  const meeting = async (label: "fails" | "goes on") => {
    const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
    deps.ui.objects = tagged(new Map());
    const linear = await deps.linear();
    let first: Promise<HttpResponse> | undefined;
    let second: Promise<HttpResponse> | undefined;
    let firstDone!: () => void;
    const firstAnswered = new Promise<void>((resolve) => (firstDone = resolve));
    let waited = 0;
    let secondWaiting!: () => void;
    const secondWaits = new Promise<void>((resolve) => (secondWaiting = resolve));
    deps.sleep = async () => {
      waited++;
      secondWaiting();
      await firstAnswered;
    };
    let labels = 0;
    deps.linear = async () => ({
      ...linear,
      addLabel: async (...args: Parameters<typeof linear.addLabel>) => {
        if (labels++ > 0) return await linear.addLabel(...args);
        // The first holds the pick now: the second is pressed, and finds it held.
        second = http(send({ ticket: "ENG-42", model: "claude-opus-5-6", effort: "medium" }), deps);
        // Until the second waits (or, not waiting, answers).
        await Promise.race([secondWaits, second]);
        if (label === "fails") throw new Error("Linear answered 503: Unavailable");
        return await linear.addLabel(...args);
      },
    });
    first = http(send({ ticket: "ENG-42", model: "claude-sonnet-5-6", effort: "high" }), deps);
    const firstAnswer = await first;
    firstDone();
    const secondAnswer = await second!;
    return { firstAnswer, secondAnswer, labelled, waited, labels };
  };

  it("sends the ticket itself when another send it waited on could not put the label on", async () => {
    const { firstAnswer, secondAnswer, labelled, waited, labels } = await meeting("fails");
    expect(firstAnswer.statusCode).toBe(502);
    expect(waited).toBeGreaterThan(0);
    // Not "sent" on the other's word: it asked for the label itself, and it is on.
    expect(JSON.parse(secondAnswer.body)).toEqual({ ok: true });
    expect(labels).toBe(2);
    expect(labelled).toEqual(["issue-uuid-1"]);
  });

  it("answers that the ticket is sent once the other send it waited on put the label on", async () => {
    const { firstAnswer, secondAnswer, labelled, waited, labels } = await meeting("goes on");
    expect(JSON.parse(firstAnswer.body)).toEqual({ ok: true });
    expect(waited).toBeGreaterThan(0);
    expect(JSON.parse(secondAnswer.body)).toEqual({ ok: true, already: true });
    expect(labels).toBe(1);
    expect(labelled).toEqual(["issue-uuid-1"]);
  });

  it("refuses, to be tried again, while another send's hold does not end within the wait", async () => {
    const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
    const kept = new Map<string, unknown>();
    // A send that stopped half-way: its hold ends by the clock, a minute on.
    kept.set("config/claude/ENG-42.json", { v: 1, model: "claude-haiku-5-5", effort: "low", by: "someone", at: new Date(NOW).toISOString(), sending: new Date(NOW + 60_000).toISOString() });
    deps.ui.objects = tagged(kept);
    let waitedMs = 0;
    deps.sleep = async (ms) => {
      waitedMs += ms;
    };
    const response = await http(send({ ticket: "ENG-42" }), deps);
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body)).toEqual({ error: SENDING_ELSEWHERE });
    expect(waitedMs).toBeGreaterThan(0);
    expect(waitedMs).toBeLessThanOrEqual(10_000);
    expect(labelled).toEqual([]);
  });

  it("waits for nothing when no other send holds the ticket", async () => {
    const { deps } = ready({ issue: structuredClone(unlabelled) });
    deps.ui.objects = tagged(new Map());
    const sleep = vi.fn(async () => undefined);
    deps.sleep = sleep;
    expect(JSON.parse((await http(send({ ticket: "ENG-42" }), deps)).body)).toEqual({ ok: true });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("refuses a pick it has nowhere to keep, before the label goes on, and sends the default as before", async () => {
    const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
    expect(deps.ui.objects).toBeNull();
    for (const pick of [{ model: "claude-sonnet-5-6", effort: "high" }, { skill: "team-task" }]) {
      const response = await http(send({ ticket: "ENG-42", ...pick }), deps);
      expect(response.statusCode, JSON.stringify(pick)).toBe(400);
      expect(JSON.parse(response.body).error).toMatch(/^[A-Z].*\.$/);
      expect(labelled).toEqual([]);
    }
    const plain = await http(send({ ticket: "ENG-42", model: "claude-opus-5-6", effort: "max" }), deps);
    expect(JSON.parse(plain.body)).toEqual({ ok: true });
    expect(labelled).toEqual(["issue-uuid-1"]);
  });

  it("refuses a skill by a name no skill can have, and changes nothing", async () => {
    for (const skill of ["../../etc/passwd", "Team Task", "", 7, { name: "team-task" }, `s${"k".repeat(64)}`]) {
      const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
      const kept = new Map<string, unknown>();
      deps.ui.objects = bucket(kept);
      const response = await http(send({ ticket: "ENG-42", skill }), deps);
      expect(response.statusCode, JSON.stringify(skill)).toBe(400);
      expect(JSON.parse(response.body)).toEqual({ error: "pick one of the models and effort levels" });
      expect(kept.size).toBe(0);
      expect(labelled).toEqual([]);
    }
  });

  it("refuses a model or effort Autopilot does not offer, and changes nothing", async () => {
    for (const pick of [{ model: "claude-opus-4-1" }, { effort: "ultra" }, { model: 5 }, { effort: null }]) {
      const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
      const kept = new Map<string, unknown>();
      deps.ui.objects = bucket(kept);
      const response = await http(send({ ticket: "ENG-42", ...pick }), deps);
      expect(response.statusCode, JSON.stringify(pick)).toBe(400);
      expect(JSON.parse(response.body)).toEqual({ error: "pick one of the models and effort levels" });
      expect(kept.size).toBe(0);
      expect(labelled).toEqual([]);
    }
  });

  it("says Linear failed, and leaves no failure unhandled, when no Linear client can be made (a fresh install)", async () => {
    const { deps } = ready();
    deps.linear = async () => {
      throw new Error("The control secret lacks: GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY");
    };
    const stray: unknown[] = [];
    const keep = (reason: unknown) => void stray.push(reason);
    process.on("unhandledRejection", keep);
    try {
      const response = await http(call("GET", "/api/home"), deps);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(response.statusCode).toBe(502);
      expect(JSON.parse(response.body)).toMatchObject({ error: "upstream", connector: "Linear" });
      expect(stray).toEqual([]);
    } finally {
      process.off("unhandledRejection", keep);
    }
  });

  it("puts no label on when the pick cannot be kept", async () => {
    const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
    deps.ui.objects = {
      ...bucket(new Map()),
      putJson: async () => {
        throw new Error("S3 is down");
      },
    };
    const response = await http(send({ ticket: "ENG-42" }), deps);
    expect(response.statusCode).toBe(502);
    expect(JSON.parse(response.body)).toEqual({ error: "upstream", connector: "AWS" });
    expect(labelled).toEqual([]);
  });

  it("puts the autopilot label on the ticket, and Home looks again", async () => {
    // Its description is too short to act on: it goes all the same, and Claude asks.
    const { deps, asked, labelled } = ready({ issue: structuredClone(unlabelled) });
    await homeOf(deps);
    const boards = () => asked.filter((what) => what.startsWith("linear board")).length;
    expect(boards()).toBe(1);

    const response = await http(send({ ticket: "ENG-42" }), deps);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true });
    expect(response.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(labelled).toEqual(["issue-uuid-1"]);
    expect(asked).toContain("linear label issue-uuid-1 autopilot");
    expect(noted(deps).at(-1)).toBe("POST /api/send | octo-cat sent ENG-42, on claude-opus-5-6 at max effort");

    // Within the few seconds Home is reused, it is read again all the same.
    await homeOf(deps);
    expect(boards()).toBe(2);

    // A second press is no change.
    const again = await http(send({ ticket: "ENG-42" }), deps);
    expect(JSON.parse(again.body)).toEqual({ ok: true, already: true });
    expect(labelled).toHaveLength(1);
  });

  it("is open to the web app's script, for POST only", async () => {
    const { deps } = ready({ issue: structuredClone(unlabelled) });
    const preflight = await http(
      httpEvent("OPTIONS", "/api/send", "", {
        origin: ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      }),
      deps,
    );
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-methods"]).toBe("POST");
    expect((await http(call("GET", "/api/send"), deps)).statusCode).toBe(405);
  });

  it("refuses whoever is not signed in, or not allowed in", async () => {
    const { deps, labelled } = ready({ issue: structuredClone(unlabelled) });
    expect((await http(send({ ticket: "ENG-42" }, null), deps)).statusCode).toBe(401);
    expect((await http(send({ ticket: "ENG-42" }, sessionFor({ id: 99, login: "stranger" })), deps)).statusCode).toBe(403);
    expect(labelled).toEqual([]);
  });

  it("refuses anything but one of the team's open tickets", async () => {
    const { deps, world, labelled } = ready({ issue: structuredClone(unlabelled) });
    const status = async (body: unknown) => (await http(send(body), deps)).statusCode;
    expect(await status("{not json")).toBe(400);
    for (const ticket of ["ENG-0", "ABC-12", "ENG-12; drop", "eng-42", 42, ""]) {
      expect(await status({ ticket }), String(ticket)).toBe(400);
    }
    expect(await status({})).toBe(400);

    world.issue = { ...structuredClone(unlabelled), teamKey: "ABC" };
    expect(await status({ ticket: "ENG-42" })).toBe(404);
    world.issue = null;
    expect(await status({ ticket: "ENG-42" })).toBe(404);
    for (const stateType of ["completed", "canceled", "duplicate"]) {
      world.issue = { ...structuredClone(unlabelled), stateType };
      const response = await http(send({ ticket: "ENG-42" }), deps);
      expect(response.statusCode, stateType).toBe(409);
      expect(JSON.parse(response.body)).toEqual({ error: "the ticket is closed" });
    }
    // Open, but not one a session takes: Autopilot never works on infrastructure.
    world.issue = { ...structuredClone(unlabelled), title: "Rotate the Terraform state bucket" };
    const infra = await http(send({ ticket: "ENG-42" }), deps);
    expect(infra.statusCode).toBe(409);
    expect(JSON.parse(infra.body)).toEqual({ error: "the ticket cannot start", reason: "Infrastructure work" });
    expect(labelled).toEqual([]);
  });

  it("does not label a ticket that has it already", async () => {
    const { deps, asked } = ready();
    const response = await http(send({ ticket: "ENG-42" }), deps);
    expect(JSON.parse(response.body)).toEqual({ ok: true, already: true });
    expect(asked.filter((what) => what.startsWith("linear label"))).toEqual([]);
  });

  it("says when the team has no label to add", async () => {
    const { deps } = ready({ issue: structuredClone(unlabelled), noLabel: true });
    const response = await http(send({ ticket: "ENG-42" }), deps);
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body)).toEqual({ error: "the team has no autopilot label" });
  });

  it("names Linear when Linear does not answer", async () => {
    const { deps } = ready({ issue: structuredClone(unlabelled) });
    const linear = await deps.linear();
    deps.linear = async () => ({
      ...linear,
      getIssue: async () => {
        throw new Error("Linear answered 503: Unavailable");
      },
    });
    const response = await http(send({ ticket: "ENG-42" }), deps);
    expect(response.statusCode).toBe(502);
    expect(JSON.parse(response.body)).toEqual({ error: "upstream", connector: "Linear" });
    expect(noted(deps).at(-1)).toBe("POST /api/send | Linear failed: Error: Linear answered 503: Unavailable");
  });
});
