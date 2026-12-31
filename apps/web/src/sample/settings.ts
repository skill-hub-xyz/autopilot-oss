/**
 * Made-up answers for Settings. Every ticket, person and address here is invented;
 * an address is on example.com.
 *
 * `?sample=` in the address picks a case: `empty` (no server set up yet), `error` (nothing can
 * be read), `slow`, or `docker` (an install without AWS: its workers on this machine's Docker). The servers live in this page: a save, a test or a removal changes them
 * until the page is loaded again. A test passes a few seconds after it starts, unless the
 * server's name has "fail" in it. Runs at once starts with no limit, as Autopilot does, and a
 * save holds until the page is loaded again; the frame's meter and Runners go by it.
 */
import { RUNS_AT_ONCE_MAX } from "@autopilot/core/screens";
import type {
  ConnectorsData,
  McpServer,
  RepoKey,
  RunAutoData,
  RunAutoSwitch,
  RunsAtOnceData,
  SaveToolRequest,
  ToolsData,
} from "../api/types";
import { CONNECTOR_SAMPLES } from "./connectors";
import type { SampleRoute } from "./registry";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOW_MS = 3000;
/** How long a sample test takes. */
const TEST_MS = 6000;
const MAX = 20;

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

const REPOS: { key: RepoKey; name: string }[] = [
  { key: "backend", name: "sample-backend" },
  { key: "mobile", name: "sample-mobile" },
  { key: "web", name: "sample-web" },
];

function connectors(scenario: string | null): ConnectorsData {
  const fresh = scenario === "empty";
  // `?sample=apikey`: Claude signs in with an Anthropic API key, as runs have shown.
  const claudeWhat = scenario === "apikey" ? "API key" : "Subscription token";
  return {
    connectors: [
      { key: "linear", state: "connected", detail: "Team ENG · webhook on" },
      { key: "github", state: "connected", detail: "App autopilot-sample · 3 repositories" },
      scenario === "docker"
        ? { key: "aws", name: "Docker", state: "connected", detail: "Workers in containers on this machine's Docker" }
        : { key: "aws", state: "connected", detail: "Workers on ECS · us-east-1 · read-only role set" },
      fresh
        ? {
            key: "claude",
            state: "unknown",
            detail: `${claudeWhat} · checked at the first run`,
            secretChangedAt: ago(2 * DAY),
          }
        : {
            key: "claude",
            state: "connected",
            // Before the token changed: the failed test since is the newer word, and the card says so.
            detail: `${claudeWhat} · worked on ENG-901`,
            seenAt: ago(3 * HOUR),
            secretChangedAt: ago(12 * DAY),
          },
      {
        key: "codex",
        state: "attention",
        detail: "API key · did not run on ENG-901: no key",
        seenAt: ago(2 * HOUR),
        secretChangedAt: fresh ? ago(2 * DAY) : ago(12 * DAY),
      },
    ],
    generatedAt: new Date().toISOString(),
  };
}

interface SampleServer {
  server: McpServer;
  /** A test under way: when it started, and whether it will pass. */
  testing?: { runId: string; startedAt: number; passes: boolean };
}

const TOOLS = [
  { name: "search_issues", readOnly: true },
  { name: "get_issue", readOnly: true },
  { name: "list_projects", readOnly: true },
  { name: "create_issue", readOnly: false },
  { name: "update_issue", readOnly: false },
];

function passed(server: McpServer, runId: string, at: string): McpServer {
  const allowed = TOOLS.filter((tool) => server.access === "write" || tool.readOnly).map((tool) => tool.name);
  const readOnly = TOOLS.filter((tool) => tool.readOnly).length;
  return {
    ...server,
    inRuns: allowed.length > 0,
    test: {
      state: "passed",
      runId,
      at,
      detail:
        server.access === "write"
          ? `Connected headless. Claude may use all ${TOOLS.length} tools.`
          : `Connected headless. ${readOnly} of ${TOOLS.length} tools are marked read-only: Claude may use those.`,
      tools: { total: TOOLS.length, allowed },
    },
  };
}

function starting(): SampleServer[] {
  const tracker: McpServer = {
    id: "tracker",
    name: "Issue tracker",
    url: "https://example.com/mcp/tracker",
    repos: [],
    access: "read",
    hasToken: true,
    test: null,
    inRuns: false,
    runs: 4,
    changedBy: "sample-admin",
    changedAt: ago(3 * DAY),
  };
  const docs: McpServer = {
    id: "docs",
    name: "Docs search",
    url: "https://example.com/mcp/docs",
    repos: ["web"],
    access: "read",
    hasToken: false,
    test: {
      state: "failed",
      runId: "a1b2c3d4e5f6",
      at: ago(20 * MINUTE),
      detail: "The server asks for a sign-in (401): give it a token, or it cannot be used headless.",
    },
    inRuns: false,
    runs: 0,
    changedBy: "sample-approver",
    changedAt: ago(1 * HOUR),
  };
  return [{ server: passed(tracker, "0f1e2d3c4b5a", ago(2 * DAY)) }, { server: docs }];
}

/** The servers of this page, made when first asked for. */
let kept: SampleServer[] | null = null;

function servers(scenario: string | null): SampleServer[] {
  kept ??= scenario === "empty" ? [] : starting();
  // A test that has had its time is over.
  for (const one of kept) {
    const testing = one.testing;
    if (!testing || Date.now() - testing.startedAt < TEST_MS) continue;
    const at = new Date(testing.startedAt + TEST_MS).toISOString();
    one.server = testing.passes
      ? passed(one.server, testing.runId, at)
      : {
          ...one.server,
          inRuns: false,
          test: {
            state: "failed",
            runId: testing.runId,
            at,
            detail: "The server did not answer within 60 seconds.",
          },
        };
    delete one.testing;
  }
  return kept;
}

function tools(scenario: string | null): ToolsData {
  const list = servers(scenario).map((one) => one.server);
  const figma = list.some((server) => server.id === "figma");
  return {
    servers: list,
    suggested: figma
      ? []
      : [
          {
            key: "figma",
            name: "Figma",
            url: "https://example.com/mcp/figma",
            purpose: "designs for UI tickets",
            repos: ["mobile", "web"],
            waiting: scenario === "empty" ? 0 : 3,
          },
        ],
    repos: REPOS,
    canSave: true,
    canKeepTokens: true,
    max: MAX,
    generatedAt: new Date().toISOString(),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function idFor(name: string, taken: readonly string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "server";
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

function save(body: unknown, scenario: string | null) {
  if (!isRecord(body)) return { status: 400, body: { error: "send the server as JSON" } };
  const asked = body as Partial<SaveToolRequest>;
  const name = typeof asked.name === "string" ? asked.name.trim().replace(/\s+/g, " ") : "";
  if (name === "" || name.length > 40) return { status: 400, body: { error: "give the server a name of up to 40 characters" } };
  const url = typeof asked.url === "string" ? asked.url.trim() : "";
  if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/\S*)?$/i.test(url)) {
    return { status: 400, body: { error: "the address must be the server's https address" } };
  }
  const list = servers(scenario);
  const now = new Date().toISOString();
  const access = asked.access === "write" ? "write" : "read";
  const repos = Array.isArray(asked.repos) ? asked.repos.filter((repo) => REPOS.some((one) => one.key === repo)) : [];
  const old = asked.id === undefined ? undefined : list.find((one) => one.server.id === asked.id);
  if (asked.id !== undefined && !old) return { status: 404, body: { error: "no such server" } };
  if (!old) {
    if (list.length >= MAX) return { status: 409, body: { error: "there are as many servers as there can be" } };
    const server: McpServer = {
      id: idFor(
        name,
        list.map((one) => one.server.id),
      ),
      name,
      url,
      repos,
      access,
      hasToken: typeof asked.token === "string",
      test: null,
      inRuns: false,
      runs: 0,
      changedBy: "sample-approver",
      changedAt: now,
    };
    list.push({ server });
    return { status: 200, body: { server } };
  }
  const reconnect = old.server.url !== url || typeof asked.token === "string" || asked.dropToken === true;
  const server: McpServer = {
    ...old.server,
    name,
    url,
    repos,
    access,
    hasToken: typeof asked.token === "string" || (old.server.hasToken && asked.dropToken !== true),
    ...(reconnect ? { test: null, inRuns: false } : {}),
    changedBy: "sample-approver",
    changedAt: now,
  };
  old.server = server;
  if (reconnect) delete old.testing;
  return { status: 200, body: { server } };
}

function runId(): string {
  return Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
}

/** Runs at once in this page: no limit until a save here. */
let runsAtOnce: Pick<RunsAtOnceData, "limit" | "changedBy" | "changedAt"> = {
  limit: null,
  changedBy: null,
  changedAt: null,
};

/** How many may run at once in the sample, for the frame's meter and Runners. Null: no limit. */
export const sampleRunLimit = (): number | null => runsAtOnce.limit;

const runsAtOnceData = (): RunsAtOnceData => ({ ...runsAtOnce, canSave: true, generatedAt: new Date().toISOString() });

function saveRunsAtOnce(body: unknown) {
  const limit = isRecord(body) ? body.limit : undefined;
  const fits = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= RUNS_AT_ONCE_MAX;
  if (limit !== null && !fits) {
    return { status: 400, body: { error: `say limit: a whole number from 1 to ${RUNS_AT_ONCE_MAX}, or null for no limit` } };
  }
  runsAtOnce = { limit, changedBy: "sample-approver", changedAt: new Date().toISOString() };
  return { status: 200, body: runsAtOnceData() };
}

/**
 * Settings, Runs' three switches in this page: all off, as every install starts. `?sample=auto`
 * opens with "Approve plans automatically" on, turned on by an admin an hour ago; `?sample=auto-all`
 * with all three on; `?sample=auto-merge` and `?sample=auto-record` with only "Merge automatically"
 * on. A save here holds
 * while the page is open.
 */
const SWITCH_OFF: RunAutoSwitch = { on: false, changedBy: null, changedAt: null };
type Switches = { approvePlans: RunAutoSwitch; takeRecommended: RunAutoSwitch; autoMerge: RunAutoSwitch };
let runAuto: Switches | null = null;

function runAutoKept(scenario: string | null): Switches {
  const on: RunAutoSwitch = { on: true, changedBy: "sample-admin", changedAt: new Date(Date.now() - 3_600_000).toISOString() };
  runAuto ??=
    scenario === "auto-all"
      ? { approvePlans: on, takeRecommended: on, autoMerge: on }
      : scenario === "auto"
        ? { approvePlans: on, takeRecommended: SWITCH_OFF, autoMerge: SWITCH_OFF }
        : scenario === "auto-merge" || scenario === "auto-record"
          ? { approvePlans: SWITCH_OFF, takeRecommended: SWITCH_OFF, autoMerge: on }
          : { approvePlans: SWITCH_OFF, takeRecommended: SWITCH_OFF, autoMerge: SWITCH_OFF };
  return runAuto;
}

/** The switches as the sample frame says them, for the Send sheet and the run page. */
export function sampleRunAuto(scenario: string | null): { approvePlans: boolean; takeRecommended: boolean; autoMerge: boolean } {
  const kept = runAutoKept(scenario);
  return { approvePlans: kept.approvePlans.on, takeRecommended: kept.takeRecommended.on, autoMerge: kept.autoMerge.on };
}

const runAutoData = (scenario: string | null): RunAutoData => ({ ...runAutoKept(scenario), canSave: true, generatedAt: new Date().toISOString() });

function saveRunAuto(body: unknown, scenario: string | null) {
  const kept = runAutoKept(scenario);
  const names = ["approvePlans", "takeRecommended", "autoMerge"] as const;
  if (!isRecord(body) || !names.some((name) => typeof body[name] === "boolean") || names.some((name) => body[name] !== undefined && typeof body[name] !== "boolean")) {
    return { status: 400, body: { error: "say approvePlans, takeRecommended or autoMerge, each true or false" } };
  }
  const at = new Date().toISOString();
  const turned = (name: (typeof names)[number]): RunAutoSwitch =>
    typeof body[name] === "boolean" ? { on: body[name] as boolean, changedBy: "sample-admin", changedAt: at } : kept[name];
  runAuto = { approvePlans: turned("approvePlans"), takeRecommended: turned("takeRecommended"), autoMerge: turned("autoMerge") };
  return { status: 200, body: runAutoData(scenario) };
}

export const SETTINGS_SAMPLES: readonly SampleRoute[] = [
  ...CONNECTOR_SAMPLES,
  {
    method: "GET",
    path: "/api/settings/connectors",
    async answer({ scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 500, body: { error: "the connectors could not be checked" } };
      return { status: 200, body: connectors(scenario) };
    },
  },
  {
    method: "GET",
    path: "/api/settings/tools",
    async answer({ scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return { status: 200, body: tools(scenario) };
    },
  },
  {
    method: "POST",
    path: "/api/settings/tools",
    async answer({ body, scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return save(body, scenario);
    },
  },
  {
    method: "POST",
    path: "/api/settings/tools/:id/test",
    async answer({ params, scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      const one = servers(scenario).find((entry) => entry.server.id === params.id);
      if (!one) return { status: 404, body: { error: "no such server" } };
      if (one.testing) return { status: 409, body: { error: "the server is being tested" } };
      const id = runId();
      const startedAt = Date.now();
      one.testing = { runId: id, startedAt, passes: !/fail/i.test(one.server.name) };
      one.server = {
        ...one.server,
        test: { state: "running", runId: id, at: new Date(startedAt).toISOString(), detail: "" },
      };
      return { status: 200, body: { runId: id } };
    },
  },
  {
    method: "POST",
    path: "/api/settings/tools/:id/remove",
    async answer({ params, scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      const list = servers(scenario);
      const at = list.findIndex((entry) => entry.server.id === params.id);
      if (at === -1) return { status: 404, body: { error: "no such server" } };
      list.splice(at, 1);
      return { status: 200, body: { removed: params.id } };
    },
  },
  {
    method: "GET",
    path: "/api/settings/runs-at-once",
    async answer({ scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return { status: 200, body: runsAtOnceData() };
    },
  },
  {
    method: "POST",
    path: "/api/settings/runs-at-once",
    async answer({ body, scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return saveRunsAtOnce(body);
    },
  },
  {
    method: "GET",
    path: "/api/settings/run-auto",
    async answer({ scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return { status: 200, body: runAutoData(scenario) };
    },
  },
  {
    method: "POST",
    path: "/api/settings/run-auto",
    async answer({ body, scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return saveRunAuto(body, scenario);
    },
  },
];
