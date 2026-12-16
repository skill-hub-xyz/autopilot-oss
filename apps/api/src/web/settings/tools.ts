import { randomBytes } from "node:crypto";
import {
  FIGMA_API_URL,
  FIGMA_LINK,
  FIGMA_URL as FIGMA_LINK_URL,
  repositories,
  isFigmaMcp,
  isFigmaServer,
  isRecord,
  redact,
  type McpServer,
  type McpTest,
  type RepoKey,
  type SuggestedServer,
  type ToolsData,
} from "@autopilot/core";
import type { SecretVersion } from "@autopilot/connectors/aws-sm";
import type { OpenIssue } from "@autopilot/connectors/linear";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps, ObjectStorePort, WebMemory } from "../../ports";
import type { ConfigStore } from "../../store";
import type { ConditionalObjects } from "./lease";

/**
 * The MCP servers Claude may use in a run, as a person sets them up in Settings. Three kinds of
 * document in the bucket's config/ folder, so that two writers never write one document:
 *
 * - `config/mcp.json`: the servers, without their tokens. Only a person's save or removal
 *   writes it, under the lease (lease.ts) that makes such changes one at a time, and only over
 *   the version it read. A token is in Secrets Manager (the settings port's `tokens`), under a
 *   key that names the origin it was saved for: the worker sends it nowhere else.
 * - `config/mcp-tests/<id>.json`: the server's test in a worker: the one running, and the last
 *   result. The click that starts a test and the worker's report write it, each only over the
 *   version it read, so a newer test's record is never written over (updateTest).
 * - `config/mcp-usage/<id>.json`: how many runs were given the server. Each run that gets it
 *   writes it. Two runs in the same moment may count once; the number is a count, not a record.
 *
 * A test counts only for the setup it tried: each server has a `rev` that changes with its
 * address or its token, and a result for another rev is not shown and admits nothing.
 */

/** The most servers there can be. The worker refuses more than this. */
export const MAX_SERVERS = 20;
/** A server's id is its name in Claude Code's MCP configuration and in its tool names. */
export const SERVER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/**
 * Names Claude Code keeps for servers of its own, and the worker's for a coding run's session
 * (`autopilot`: its ask and plan tools, docs/sessions.md).
 */
const RESERVED_IDS = new Set(["workspace", "claude-in-chrome", "computer-use", "ide", "autopilot"]);
const NAME_MAX = 40;
const URL_MAX = 500;
/** What a token may be: printable, no spaces. "Bearer " is not part of it. */
const TOKEN = /^[\x21-\x7e]{1,3000}$/;
/**
 * The shortest token a server may be given. The worker cleans every answer of the server's
 * token, and a much shorter one could be found nearly everywhere in one: it uses no server
 * kept with one (MIN_TOKEN_LENGTH in apps/worker/src/mcp.ts).
 */
export const MIN_TOKEN_LENGTH = 8;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/**
 * A test that has not reported by then never will: its task has 5 minutes, and ECS takes a
 * while to start one.
 */
export const LOST_AFTER_MS = 12 * 60_000;
/** ECS is asked whether a running test's task is still alive once it has had time to start. */
const ASK_ECS_AFTER_MS = 45_000;
/** The tools a test's record keeps, by name. */
const MAX_TOOLS_KEPT = 200;
const DETAIL_MAX = 600;
/**
 * Where Settings sets Figma up: its REST API. Figma's own MCP server takes no token, and a run's
 * gate answers for this address itself (apps/worker/src/figma.ts).
 */
export const FIGMA_URL = FIGMA_API_URL;
/** How long the tool test waits for the open tickets, to find a design to try Figma's token on. */
const DESIGN_WAIT_MS = 5_000;
const OPEN_TTL_MS = 5 * 60_000;

export const NO_BUCKET = "Autopilot has no bucket to keep the setting in yet";
export const NO_SECRET = "Autopilot has no secret to keep tokens in yet";

export interface StoredServer {
  id: string;
  name: string;
  url: string;
  /** Empty: every repository. */
  repos: RepoKey[];
  access: "read" | "write";
  /** Whether a token was kept for it. */
  token: boolean;
  /** Changes with the address or the token. */
  rev: string;
  addedBy: string;
  addedAt: string;
  changedBy: string;
  changedAt: string;
}

export interface TestRecord {
  testing?: { runId: string; rev: string; startedAt: string; by: string; taskArn?: string };
  last?: {
    runId: string;
    rev: string;
    at: string;
    ok: boolean;
    detail: string;
    /** How many tools the server offered. */
    total: number;
    tools: { name: string; readOnly: boolean }[];
  };
}

/** The short names of the repositories Autopilot works on now. */
const repoKeys = (): readonly RepoKey[] => repositories().map((target) => target.key);
export const isRepoKey = (value: unknown): value is RepoKey =>
  typeof value === "string" && (repoKeys() as readonly string[]).includes(value);
const isIso = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const iso = (ms: number) => new Date(ms).toISOString();
export const testKey = (id: string) => `config/mcp-tests/${id}.json`;
export const usageKey = (id: string) => `config/mcp-usage/${id}.json`;
export const newRev = () => randomBytes(4).toString("hex");
export const upstreamAws = () => json(502, { error: "upstream", connector: "AWS" });

/**
 * The key of a server's token in the token secret: its id, "@", and the origin of the address
 * the token was saved for. A run's worker sends the token only to that origin, so a token is
 * never sent to another host, even by a save that stopped halfway.
 */
export const tokenKeyOf = (server: Pick<StoredServer, "id" | "url">) => `${server.id}@${new URL(server.url).origin}`;

function storedServer(raw: unknown): StoredServer | null {
  if (!isRecord(raw)) return null;
  const { id, name, url, repos, access, token, rev } = raw;
  if (typeof id !== "string" || !SERVER_ID.test(id)) return null;
  if (typeof name !== "string" || typeof url !== "string" || checkServerUrl(url) !== url) return null;
  if (!Array.isArray(repos) || !repos.every(isRepoKey)) return null;
  if (access !== "read" && access !== "write") return null;
  if (typeof token !== "boolean" || typeof rev !== "string") return null;
  if (typeof raw.addedBy !== "string" || typeof raw.changedBy !== "string") return null;
  if (!isIso(raw.addedAt) || !isIso(raw.changedAt)) return null;
  return {
    id,
    name,
    url,
    repos: [...repos],
    access,
    token,
    rev,
    addedBy: raw.addedBy,
    addedAt: raw.addedAt,
    changedBy: raw.changedBy,
    changedAt: raw.changedAt,
  };
}

/** Where the servers are kept: the config store's `mcp` document. A change reads and writes it here, with its ETag. */
export const SERVERS_KEY = "config/mcp.json";

/**
 * The servers in a saved document, in the order they were added. Nothing saved: none. A
 * document that cannot be understood throws: a save over it would lose what it holds.
 */
export function serversOf(value: unknown): StoredServer[] {
  if (value === null || value === undefined) return [];
  if (!isRecord(value) || !Array.isArray(value.servers)) throw new Error("the saved MCP servers cannot be read");
  return value.servers.map((raw) => {
    const server = storedServer(raw);
    if (!server) throw new Error("a saved MCP server cannot be read");
    return server;
  });
}

export async function readServers(store: ConfigStore): Promise<StoredServer[]> {
  return serversOf(await store.get("mcp"));
}

/** The document the servers are kept in. */
export const serversDocument = (servers: readonly StoredServer[]) => ({ v: 1, servers });

/** A test's record as kept. Anything in it that cannot be understood is left out. */
export function testRecord(value: unknown): TestRecord {
  if (!isRecord(value)) return {};
  const out: TestRecord = {};
  const testing = value.testing;
  if (
    isRecord(testing) &&
    typeof testing.runId === "string" &&
    typeof testing.rev === "string" &&
    isIso(testing.startedAt) &&
    typeof testing.by === "string"
  ) {
    out.testing = {
      runId: testing.runId,
      rev: testing.rev,
      startedAt: testing.startedAt,
      by: testing.by,
      ...(typeof testing.taskArn === "string" ? { taskArn: testing.taskArn } : {}),
    };
  }
  const last = value.last;
  if (
    isRecord(last) &&
    typeof last.runId === "string" &&
    typeof last.rev === "string" &&
    isIso(last.at) &&
    typeof last.ok === "boolean" &&
    typeof last.detail === "string" &&
    typeof last.total === "number" &&
    Array.isArray(last.tools)
  ) {
    out.last = {
      runId: last.runId,
      rev: last.rev,
      at: last.at,
      ok: last.ok,
      detail: last.detail,
      total: last.total,
      tools: last.tools.flatMap((tool) =>
        isRecord(tool) && typeof tool.name === "string" && typeof tool.readOnly === "boolean"
          ? [{ name: tool.name, readOnly: tool.readOnly }]
          : [],
      ),
    };
  }
  return out;
}

export async function readTest(objects: ObjectStorePort, id: string): Promise<TestRecord> {
  return testRecord(await objects.getJson(testKey(id)));
}

export async function writeTest(objects: ObjectStorePort, id: string, record: TestRecord): Promise<void> {
  await objects.putJson(testKey(id), { v: 1, ...record });
}

/** How often a change to a test's record is tried while another writer keeps changing it, and the wait after the first try. */
const UPDATE_TRIES = 3;
const UPDATE_WAIT_MS = 100;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Changes a test's record only while the test it names is `runId`, and only over the version
 * read: a newer test's record, or a report that ended this test, is never written over. `next`
 * gives the record to write. When another writer changed the record in between, it is read
 * again, a little later each time, and while it is still this test's, changed again. False
 * when it is no longer this test's. A record that is still this test's but changed under every
 * try throws: that is a failure to try again later, not a test that was replaced.
 */
export async function updateTest(
  writes: ConditionalObjects,
  id: string,
  runId: string,
  next: (record: TestRecord) => TestRecord,
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const tagged = await writes.getJsonTagged(testKey(id));
    const record = testRecord(tagged?.value);
    if (!tagged || record.testing?.runId !== runId) return false;
    if (attempt === UPDATE_TRIES) throw new Error("the test's record kept changing while it was written");
    if ((await writes.putJsonIf(testKey(id), { v: 1, ...next(record) }, { ifMatch: tagged.etag })) !== null) return true;
    await pause(UPDATE_WAIT_MS * (attempt + 1));
  }
}

/** The tools of a passed test that Claude may use: the read-only ones, or all of them. */
function allowedTools(server: Pick<StoredServer, "access">, last: NonNullable<TestRecord["last"]>): string[] {
  return last.tools.filter((tool) => server.access === "write" || tool.readOnly).map((tool) => tool.name);
}

/**
 * Whether runs are given the server: the last test of its setup as it is now passed, and
 * left Claude at least one tool. A test that is running does not take that away.
 */
export function admitted(server: StoredServer, record: TestRecord): boolean {
  const last = record.last;
  return last !== undefined && last.rev === server.rev && last.ok && allowedTools(server, last).length > 0;
}

/**
 * What a server's record says about its test, for its setup as it is now. `stopped` is ECS's
 * word that the running test's task has ended.
 */
export function testOf(
  server: StoredServer,
  record: TestRecord,
  now: number,
  stopped: string | null = null,
): McpTest | null {
  const testing = record.testing?.rev === server.rev ? record.testing : undefined;
  if (testing) {
    const late = now - Date.parse(testing.startedAt) >= LOST_AFTER_MS;
    if (stopped === null && !late) {
      return { state: "running", runId: testing.runId, at: testing.startedAt, detail: "" };
    }
    return {
      state: "lost",
      runId: testing.runId,
      at: testing.startedAt,
      detail: stopped ?? "The worker ended without reporting back.",
    };
  }
  const last = record.last?.rev === server.rev ? record.last : undefined;
  if (!last) return null;
  if (!last.ok) return { state: "failed", runId: last.runId, at: last.at, detail: last.detail };
  return {
    state: "passed",
    runId: last.runId,
    at: last.at,
    detail: last.detail,
    tools: { total: last.total, allowed: allowedTools(server, last) },
  };
}

/**
 * A server as the screen shows it. `keys` are the token secret's keys, null when the secret
 * could not be read.
 */
export function serverView(
  server: StoredServer,
  record: TestRecord,
  now: number,
  options: { stopped?: string | null; runs?: number | null; keys: ReadonlySet<string> | null },
): McpServer {
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    repos: [...server.repos],
    access: server.access,
    // Only the secret says a token is kept, for this address. A secret that cannot be read
    // leaves it unknown: the saved server's own word is not proof.
    hasToken: !server.token ? false : options.keys === null ? null : options.keys.has(tokenKeyOf(server)),
    test: testOf(server, record, now, options.stopped ?? null),
    inRuns: admitted(server, record),
    runs: options.runs ?? null,
    changedBy: server.changedBy,
    changedAt: server.changedAt,
  };
}

/**
 * A server's address as it is kept: https, a host name with a dot, no credentials, no
 * fragment. Null when it is not one. An address that is an IP, localhost or an internal name
 * is refused: a worker inside the network would reach it. A public name that points inside
 * is refused by the worker, which checks every address a name resolves to each time it
 * connects (apps/worker/src/public-fetch.ts).
 */
export function checkServerUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "" || text.length > URL_MAX || !/^https:\/\/\S+$/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  const host = url.hostname.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host) || !host.includes(".") || host.startsWith(".") || host.endsWith(".")) return null;
  if (/^[\d.]+$/.test(host)) return null;
  if (/(^|\.)(localhost|local|internal|localdomain)$/.test(host)) return null;
  url.hash = "";
  const href = url.href;
  return href.length <= URL_MAX && /^https:\/\/[^\s]{1,500}$/.test(href) ? href : null;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

/** A new server's id, from its name: unique, and none Claude Code keeps for itself. */
export function newServerId(name: string, taken: readonly string[]): string {
  const base =
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+/, "")
      .slice(0, 32)
      .replace(/-+$/, "") || "server";
  const used = new Set(taken);
  let id = base;
  for (let n = 2; used.has(id) || RESERVED_IDS.has(id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * What a save asks for, checked. A string says what is wrong. An address at Figma's MCP
 * server, which no token opens, is taken as Figma's API (FIGMA_URL).
 */
export interface SaveAsked {
  id?: string;
  name: string;
  url: string;
  repos: RepoKey[];
  access: "read" | "write";
  token?: string;
  dropToken: boolean;
}

export function readSave(body: unknown): SaveAsked | string {
  if (!isRecord(body)) return "send the server as JSON";
  const { id, name, url, repos, access, token, dropToken } = body;
  if (id !== undefined && (typeof id !== "string" || !SERVER_ID.test(id))) return "no server has that id";
  if (typeof name !== "string" || CONTROL.test(name)) return "give the server a name";
  const shortName = name.trim().replace(/\s+/g, " ");
  if (shortName.length < 1 || shortName.length > NAME_MAX) return "give the server a name of up to 40 characters";
  const address = checkServerUrl(url);
  if (address === null) return "the address must be the server's https address";
  if (!Array.isArray(repos) || !repos.every(isRepoKey) || new Set(repos).size !== repos.length) {
    return "the repositories must be ones Autopilot works on";
  }
  if (access !== "read" && access !== "write") return "say read or write";
  if (token !== undefined && (typeof token !== "string" || !TOKEN.test(token))) {
    return "the token must be printable characters without spaces";
  }
  if (token !== undefined && token.length < MIN_TOKEN_LENGTH) return `the token must be at least ${MIN_TOKEN_LENGTH} characters`;
  if (dropToken !== undefined && typeof dropToken !== "boolean") return "say dropToken: true or false";
  if (token !== undefined && dropToken === true) return "give a token or drop it, not both";
  return {
    ...(id === undefined ? {} : { id }),
    name: shortName,
    url: isFigmaMcp(address) ? FIGMA_URL : address,
    repos: repoKeys().filter((key) => repos.includes(key)),
    access,
    ...(token === undefined ? {} : { token }),
    dropToken: dropToken === true,
  };
}

/** What a worker reported, checked. Null when it is not a report. */
export function readReport(body: unknown): Omit<NonNullable<TestRecord["last"]>, "runId" | "rev" | "at"> | null {
  if (!isRecord(body)) return null;
  // What a mode sends when it fails in an unexpected way (runTaskMode).
  if (body.status === "failed" && typeof body.summary === "string") {
    return { ok: false, detail: cut(body.summary), total: 0, tools: [] };
  }
  if (typeof body.ok !== "boolean" || typeof body.detail !== "string") return null;
  const tools = body.tools ?? [];
  if (!Array.isArray(tools) || tools.length > 1000) return null;
  const named = tools.flatMap((tool) =>
    isRecord(tool) && typeof tool.name === "string" && /^[\x21-\x7e]{1,128}$/.test(tool.name)
      ? [{ name: tool.name, readOnly: tool.readOnly === true }]
      : [],
  );
  return { ok: body.ok, detail: cut(body.detail), total: named.length, tools: named.slice(0, MAX_TOOLS_KEPT) };
}

const cut = (text: string) => redact(text).replace(/\s+/g, " ").trim().slice(0, DETAIL_MAX);

async function readRuns(objects: ObjectStorePort, server: StoredServer): Promise<number | null> {
  try {
    return usageOf(await objects.getJson(usageKey(server.id)), server);
  } catch {
    return null;
  }
}

/** Runs counted since the server was added. A server added again starts from none. */
function usageOf(value: unknown, server: StoredServer): number {
  if (!isRecord(value) || value.since !== server.addedAt || typeof value.runs !== "number") return 0;
  return Number.isInteger(value.runs) && value.runs >= 0 ? value.runs : 0;
}

export async function countRun(objects: ObjectStorePort, server: StoredServer, now: number): Promise<void> {
  const runs = usageOf(await objects.getJson(usageKey(server.id)), server);
  await objects.putJson(usageKey(server.id), { v: 1, since: server.addedAt, runs: runs + 1, lastAt: iso(now) });
}

/**
 * ECS's word on a running test whose worker has not reported: why its task stopped. Null
 * while it runs, and when ECS cannot say.
 */
async function stoppedReason(deps: Deps, server: StoredServer, record: TestRecord, now: number): Promise<string | null> {
  const testing = record.testing;
  if (!testing?.taskArn || testing.rev !== server.rev) return null;
  if (now - Date.parse(testing.startedAt) < ASK_ECS_AFTER_MS) return null;
  try {
    const state = await deps.launcher.describe(testing.taskArn);
    if (state?.lastStatus !== "STOPPED") return null;
    const why = cut(state.containerReason ?? state.stoppedReason ?? "").slice(0, 200);
    return `The worker stopped without reporting back${why ? `: ${why}` : "."}`;
  } catch {
    return null;
  }
}

/**
 * The keys that have a token in Secrets Manager: in the version `from` when given, else in
 * the one it calls current. Null when that cannot be read.
 */
export async function tokenKeys(
  deps: Deps,
  note = "GET /api/settings/tools",
  from: SecretVersion | null = null,
): Promise<ReadonlySet<string> | null> {
  const tokens = deps.ui.settings.tokens;
  if (!tokens) return null;
  try {
    return new Set(await tokens.keys({ from }));
  } catch (error) {
    deps.recent.note(note, `the token secret could not be read: ${safeReason(error)}`);
    return null;
  }
}

/** The open tickets Settings last read itself, when Home had none to share. */
const openKept = new WeakMap<WebMemory, { at: number; issues: OpenIssue[] }>();

/** The open tickets: Home's, or those Settings last read itself. Null when they cannot be read. */
async function openIssuesOf(deps: Deps, where: string): Promise<OpenIssue[] | null> {
  const shared = deps.webMemory.open?.issues;
  if (shared) return shared;
  const kept = openKept.get(deps.webMemory);
  if (kept && deps.now() - kept.at < OPEN_TTL_MS) return kept.issues;
  try {
    const answer = await (await deps.linear()).openIssues({ teamKey: deps.env.teamKey, first: 100 });
    openKept.set(deps.webMemory, { at: deps.now(), issues: answer.issues });
    return answer.issues;
  } catch (error) {
    deps.recent.note(where, `Linear could not list the open tickets: ${safeReason(error)}`);
    return null;
  }
}

/** How many open tickets link a design in Figma. Null when the tickets cannot be read. */
async function figmaWaiting(deps: Deps): Promise<number | null> {
  const issues = await openIssuesOf(deps, "GET /api/settings/tools");
  return issues === null ? null : issues.filter((issue) => FIGMA_LINK.test(issue.description)).length;
}

/** A link to Figma in a ticket's description, up to where a link ends in text or Markdown. */
const FIGMA_HREF = /https:\/\/(?:www\.)?figma\.com\/[^\s<>()[\]{}"'`\\]+/gi;

/**
 * A design for Figma's tool test to try its token on: what a run would read. The first Figma
 * link in an open ticket that names a node, or else the first one. Null when no open ticket
 * links one, or the tickets cannot be read within DESIGN_WAIT_MS.
 */
export async function designToTry(deps: Deps): Promise<{ url: string; ticket: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DESIGN_WAIT_MS);
  });
  const issues = await Promise.race([openIssuesOf(deps, "tool test"), late]).finally(() => clearTimeout(timer));
  if (!issues) return null;
  let first: { url: string; ticket: string } | null = null;
  for (const issue of issues) {
    for (const [found] of issue.description.matchAll(FIGMA_HREF)) {
      const url = found.replace(/[.,;:!?*_]+$/, "");
      if (!FIGMA_LINK_URL.test(url)) continue;
      const design = { url, ticket: issue.identifier };
      if (/[?&]node-id=[^&]/.test(url)) return design;
      first ??= design;
    }
  }
  return first;
}

/** Figma's server: the id figma, or Figma's own host. A run reports it by the same rule. */
export const isFigma = (server: StoredServer) => isFigmaServer(server);

/** Home does not wait longer than this for Figma's state, as for production's: it is not known instead. */
export const FIGMA_WAIT_MS = 8_000;

/**
 * Whether Figma is connected, for Home and the Send sheet: true when a server with the id
 * figma, or at one of Figma's hosts, passed its last test for its setup as it is now, and runs are
 * given it. False when there is none, or its test did not pass (or has not run). Null when the
 * settings cannot be read, or not within FIGMA_WAIT_MS. It asks nothing but the bucket. It is
 * here rather than in provide.ts so that Home can import it: provide.ts imports the
 * connectors, and they import Home.
 */
export async function figmaConnected(deps: Deps): Promise<boolean | null> {
  const { store, objects } = deps.ui;
  // Without a bucket no server can have been saved.
  if (!store || !objects) return false;
  const read = async () => {
    const servers = (await readServers(store)).filter(isFigma);
    if (servers.length === 0) return false;
    const records = await Promise.all(servers.map((server) => readTest(objects, server.id)));
    return servers.some((server, i) => admitted(server, records[i]!));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      deps.recent.note("figma", "the MCP servers were not read in time");
      resolve(null);
    }, FIGMA_WAIT_MS);
  });
  try {
    return await Promise.race([read(), late]);
  } catch (error) {
    deps.recent.note("figma", `the MCP servers could not be read: ${safeReason(error)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function suggestions(deps: Deps, servers: readonly StoredServer[]): Promise<SuggestedServer[]> {
  if (servers.some(isFigma)) return [];
  return [
    {
      key: "figma",
      name: "Figma",
      url: FIGMA_URL,
      purpose: "designs for UI tickets",
      // The repositories whose tickets have designs: those that hold an app.
      repos: repositories()
        .filter((target) => target.kind === "mobile" || target.kind === "web")
        .map((target) => target.key),
      waiting: await figmaWaiting(deps),
    },
  ];
}

/** Agent tools as the screen shows them. Throws when the servers or their tests cannot be read. */
export async function toolsData(deps: Deps): Promise<ToolsData> {
  const { store, objects } = deps.ui;
  const now = deps.now();
  const servers = store ? await readServers(store) : [];
  const records = await Promise.all(
    servers.map(async (server) => (objects ? await readTest(objects, server.id) : {})),
  );
  // A worker that has just reported may have stopped by now: read its record again.
  const stopped = await Promise.all(
    servers.map(async (server, i) => {
      const before = records[i]!;
      const reason = await stoppedReason(deps, server, before, now);
      if (reason === null || !objects) return reason;
      const again = await readTest(objects, server.id);
      records[i] = again;
      // Still the same test with no report: it is lost. Otherwise the report came in time.
      return again.testing !== undefined && again.testing.runId === before.testing?.runId ? reason : null;
    }),
  );
  const [runs, keys, suggested] = await Promise.all([
    Promise.all(servers.map((server) => (objects ? readRuns(objects, server) : Promise.resolve(null)))),
    tokenKeys(deps),
    suggestions(deps, servers),
  ]);
  return {
    servers: servers.map((server, i) =>
      serverView(server, records[i]!, now, { stopped: stopped[i] ?? null, runs: runs[i] ?? null, keys }),
    ),
    suggested,
    repos: repositories().map((target) => ({ key: target.key, name: target.name })),
    canSave: store !== null && objects !== null,
    canKeepTokens: deps.ui.settings.tokens !== null,
    max: MAX_SERVERS,
    generatedAt: iso(now),
  };
}

/** What a run's worker is told of a server. Its token is not here: the worker has it already. */
export function runTool(server: StoredServer) {
  return { id: server.id, url: server.url, access: server.access, tokenKey: server.token ? tokenKeyOf(server) : null };
}

export async function getTools(deps: Deps): Promise<HttpResponse> {
  try {
    return json(200, await toolsData(deps));
  } catch (error) {
    deps.recent.note("GET /api/settings/tools", `the MCP servers could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

export { iso as isoTime };
