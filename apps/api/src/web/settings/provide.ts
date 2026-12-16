import { repositories, repoFullName, type RunTool } from "@autopilot/core";
import { safeReason } from "../../errors";
import type { Deps, WebMemory } from "../../ports";
import { keptConnectors } from "./connectors";
import { admitted, countRun, readServers, readTest, runTool, testOf } from "./tools";

/**
 * What Settings gives the rest of the function: the sidebar's attention mark and the MCP
 * servers a run may use. None ever fails its caller. Whether Figma is connected is in tools.ts,
 * where Home can import it.
 */

/** How long the attention mark's answer is reused: the frame asks every half minute. */
const ATTENTION_TTL_MS = 60_000;
/** A connectors answer older than this no longer counts for the mark. */
const CONNECTORS_COUNT_MS = 15 * 60_000;
const attention = new WeakMap<WebMemory, { at: number; value: boolean }>();

/**
 * Whether Settings needs a look: a connector this copy of the function found wrong, Codex
 * failing on a pull request (Home's notes), or an MCP server whose last test failed, was lost,
 * or never ran. It asks no service of its own: the frame asks every half minute.
 */
export async function settingsNeedAttention(deps: Deps): Promise<boolean> {
  const last = attention.get(deps.webMemory);
  if (last && deps.now() - last.at < ATTENTION_TTL_MS) return last.value;
  // Servers that cannot be read say nothing either way: the mark is for what is known to be wrong.
  const value = connectorsWrong(deps) || (await serversWrong(deps).catch(() => false));
  attention.set(deps.webMemory, { at: deps.now(), value });
  return value;
}

function connectorsWrong(deps: Deps): boolean {
  const kept = keptConnectors(deps.webMemory);
  if (kept && deps.now() - kept.at < CONNECTORS_COUNT_MS) {
    return kept.data.connectors.some((one) => one.state === "attention" || one.state === "missing");
  }
  const setup = deps.webMemory.home?.data.setup ?? [];
  return setup.some((item) => item.key === "codex" && item.state === "missing");
}

async function serversWrong(deps: Deps): Promise<boolean> {
  const { store, objects } = deps.ui;
  if (!store) return false;
  const servers = await readServers(store);
  if (servers.length === 0) return false;
  if (!objects) return true;
  const now = deps.now();
  const tests = await Promise.all(servers.map(async (server) => testOf(server, await readTest(objects, server.id), now)));
  return tests.some((test) => test === null || test.state === "failed" || test.state === "lost");
}

/**
 * The MCP servers a coding run in this repository (owner/name) may use: each one set up for
 * every repository or for this one, whose last test passed for its setup as it is now. Each
 * one given is counted. A server's token is not here: the worker has it in its environment
 * and picks it by `tokenKey`.
 *
 * Settings that cannot be read give a run none: the run goes on without them.
 */
export async function toolsForRepo(deps: Deps, repo: string): Promise<RunTool[]> {
  const target = repositories().find((one) => repoFullName(one) === repo);
  const { store, objects } = deps.ui;
  if (!target || !store || !objects) return [];
  try {
    const servers = (await readServers(store)).filter(
      (server) => server.repos.length === 0 || server.repos.includes(target.key),
    );
    if (servers.length === 0) return [];
    const records = await Promise.all(servers.map((server) => readTest(objects, server.id)));
    const given = servers.filter((server, i) => admitted(server, records[i]!));
    if (given.length === 0) return [];
    const now = deps.now();
    await Promise.all(given.map((server) => countRun(objects, server, now).catch(() => undefined)));
    deps.recent.note("tools", `a run in ${target.name} may use ${given.map((server) => server.id).join(", ")}`);
    return given.map(runTool);
  } catch (error) {
    deps.recent.note("tools", `the MCP servers could not be read, so the run has none: ${safeReason(error)}`);
    return [];
  }
}

