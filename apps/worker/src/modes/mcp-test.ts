import { FIGMA_URL, isFigmaApi, isRecord } from "@autopilot/core";
import { FIGMA_LISTED, testFigma, type DesignToTry } from "../figma";
import { listTools, originOf, tokenOrigin, type ListedTool } from "../mcp";
import { publicFetch } from "../public-fetch";
import type { TaskContext } from "./index";

/**
 * Tries one MCP server in a real worker: many expect a browser sign-in and fail headless, and
 * only a worker can tell.
 *
 * It asks the control function which server, connects to it as Claude Code would in a run
 * (from this worker, with the token from this worker's environment, at a public address
 * only), lists its tools, and reports what it found. No tool is called. The token goes only
 * to the origin it was saved for, never leaves this process otherwise, and every word
 * reported is cleaned of it.
 *
 * Figma's server is Figma's REST API, which the gate answers for itself (figma.ts): the test
 * tries its token on a design an open ticket links, when the control function names one.
 */
export async function runToolTest(ctx: TaskContext): Promise<number> {
  return await testServer(ctx);
}

const SERVER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A token's key: the server's id, "@", and the origin the token was saved for. */
const TOKEN_KEY = /^[a-z0-9][a-z0-9-]{0,39}@https:\/\/[^\s/]{1,300}$/;

interface ServerToTest {
  id: string;
  name: string;
  url: string;
  access: "read" | "write";
  tokenKey: string | null;
}

function serverOf(input: unknown): ServerToTest {
  const server = isRecord(input) ? input.server : undefined;
  if (!isRecord(server)) throw new Error("The control function named no server to test");
  const { id, name, url, access, tokenKey } = server;
  if (typeof id !== "string" || !SERVER_ID.test(id)) throw new Error("The server to test has no usable id");
  if (typeof url !== "string" || !/^https:\/\/[^\s]{1,500}$/.test(url)) {
    throw new Error("The server to test has no https address");
  }
  if (access !== "read" && access !== "write") throw new Error("The server to test has no access");
  if (tokenKey !== null && (typeof tokenKey !== "string" || !TOKEN_KEY.test(tokenKey))) {
    throw new Error("The server to test names no usable token");
  }
  return { id, name: typeof name === "string" && name.trim() !== "" ? name.slice(0, 40) : id, url, access, tokenKey };
}

const TICKET = /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/;

/** The design the control function names to try Figma's token on. None when it names none. */
function designOf(input: unknown): DesignToTry | null {
  const design = isRecord(input) ? input.design : undefined;
  if (!isRecord(design)) return null;
  const { url, ticket } = design;
  if (typeof url !== "string" || !FIGMA_URL.test(url) || typeof ticket !== "string" || !TICKET.test(ticket)) return null;
  return { url, ticket };
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** The test, with the fetch it uses given: tests point it at a server of their own. */
export async function testServer(ctx: TaskContext, fetchImpl?: typeof fetch): Promise<number> {
  ctx.events.emit({ kind: "run", title: "Started the test", doing: "Asking which server to test" });
  const input = await ctx.control.input();
  const server = serverOf(input);

  const fail = async (detail: string, title = "The test failed"): Promise<number> => {
    const clean = ctx.log.cleanTail(detail, 600);
    ctx.log.step(clean);
    await ctx.control.result({ ok: false, detail: clean, tools: [] });
    ctx.events.emit({ kind: "end", title, note: clean, status: "failed", bad: true, doing: "" });
    return 1;
  };

  const token = server.tokenKey === null ? null : ctx.mcpTokens[server.tokenKey];
  if (token === undefined) {
    return await fail("This worker was not given the server's token. Save the token again, then test again.");
  }
  if (server.tokenKey !== null && tokenOrigin(server.tokenKey) !== originOf(server.url)) {
    return await fail("The token was saved for another address. Save the token again, then test again.");
  }
  if (ctx.stopRequested()) return await fail("The test was stopped before it connected.", "The test was stopped");

  const host = new URL(server.url).host;
  ctx.events.emit({ kind: "run", title: `Connecting to ${server.name}`, meta: host, doing: `Connecting to ${server.name}` });
  const timeoutMs = Math.max(10_000, Math.min(60_000, ctx.deadlineAt - ctx.now() - 30_000));

  const pass = async (detail: string, tools: readonly ListedTool[]): Promise<number> => {
    const clean = ctx.log.cleanTail(detail, 600);
    ctx.log.step(clean);
    await ctx.control.result({
      ok: true,
      detail: clean,
      tools: tools.map((tool) => ({ name: ctx.log.clean(tool.name), readOnly: tool.readOnly })),
    });
    ctx.events.emit({ kind: "end", title: "The server works headless", note: clean, status: "done", doing: "" });
    return 0;
  };

  if (isFigmaApi(server.url)) {
    const tried = await testFigma(token, { fetchImpl: fetchImpl ?? publicFetch, timeoutMs, design: designOf(input) });
    return tried.ok ? await pass(tried.detail, FIGMA_LISTED) : await fail(tried.detail);
  }

  const listed = await listTools(server.url, token, { fetchImpl, timeoutMs });
  if (!listed.ok) return await fail(listed.detail);

  const total = listed.tools.length;
  const readOnly = listed.tools.filter((tool) => tool.readOnly).length;
  let detail: string;
  if (total === 0) detail = "Connected headless, but the server offers no tools.";
  else if (server.access === "write") detail = `Connected headless. Claude may use all ${plural(total, "tool")}.`;
  else if (readOnly === 0) {
    detail = `Connected headless. The server marks none of its tools read-only (${total} in all), so read-only access leaves Claude none.`;
  } else detail = `Connected headless. ${readOnly} of ${plural(total, "tool")} are marked read-only: Claude may use those.`;
  return await pass(detail, listed.tools);
}
