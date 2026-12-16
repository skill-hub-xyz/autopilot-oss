import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chownSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCodex } from "../src/codex";
import { prepareNoTools } from "../src/codex-no-tools";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";

/**
 * The real, pinned Codex, started as a skill's reading starts it (codex-no-tools.ts), is offered
 * no tool that can act, and does not run a command a fooled model asks for. Runs inside the
 * worker's image only, as root with the reviewer's user, with no network (docker run --network
 * none; see .github/actions/build-and-test). Never the real API, never a real key: Codex's API
 * address is a stand-in on 127.0.0.1 that speaks its WebSocket, records what it is asked, and
 * answers as the test says.
 *
 * Every tool the request offers must be on ALLOWED, by type and name, and an unknown tool fails
 * the test: a later Codex that adds one is caught when its version is raised in the Dockerfile.
 * Where the image's reviewer is not set (AUTOPILOT_REVIEWER_UID), as on a laptop, it is skipped.
 */

const REVIEWER_UID = Number(process.env.AUTOPILOT_REVIEWER_UID ?? "");
const REVIEWER_GID = Number(process.env.AUTOPILOT_REVIEWER_GID ?? process.env.AUTOPILOT_REVIEWER_UID ?? "");
const inImage = Number.isInteger(REVIEWER_UID) && REVIEWER_UID > 0;
const IMAGE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * The tools that may be offered: none that can act. request_user_input asks the person one to
 * three questions and does nothing else; Codex offers it in every mode and says it is for its
 * plan mode only. Nothing runs, reads, writes or reaches out through it.
 */
const ALLOWED = new Set(["function:functions.request_user_input"]);

/** Every tool a request offers, as "type:namespace.name", wherever in the request it is. */
function offered(request: Record<string, unknown>): string[] {
  const found: string[] = [];
  const walk = (tools: unknown, prefix: string) => {
    if (!Array.isArray(tools)) return;
    for (const tool of tools as Record<string, unknown>[]) {
      if (tool.type === "namespace") walk(tool.tools, `${prefix}${String(tool.name)}.`);
      else found.push(`${String(tool.type)}:${prefix}${String(tool.name ?? tool.server_label ?? "?")}`);
    }
  };
  walk(request.tools, "");
  for (const item of Array.isArray(request.input) ? (request.input as Record<string, unknown>[]) : []) {
    if ("tools" in item) walk(item.tools, "");
  }
  return found;
}

const USAGE = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };

/**
 * Codex's API, stood in for: its WebSocket (how Codex's own provider asks), and plain HTTP for
 * anything else. A warm-up (generate: false) is answered empty. Each real request is recorded
 * and answered with `turns[n]`'s items, then an empty answer.
 */
async function standIn(turns: Record<string, unknown>[][]): Promise<{ base: string; requests: Record<string, unknown>[]; other: string[]; server: Server }> {
  const requests: Record<string, unknown>[] = [];
  const other: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    other.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(400, { "content-type": "application/json" });
    res.end('{"error":{"message":"stand-in","type":"invalid_request_error"}}');
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket: Socket) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = (message: unknown) => {
      const payload = Buffer.from(JSON.stringify(message));
      const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
      socket.write(Buffer.concat([head, payload]));
    };
    let buffer = Buffer.alloc(0);
    let text = "";
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const fin = (buffer[0]! & 0x80) !== 0;
        const op = buffer[0]! & 0x0f;
        let length = buffer[1]! & 0x7f;
        let at = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          at = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          at = 10;
        }
        const masked = (buffer[1]! & 0x80) !== 0;
        const end = at + (masked ? 4 : 0) + length;
        if (buffer.length < end) return;
        const data = Buffer.from(buffer.subarray(at + (masked ? 4 : 0), end));
        if (masked) for (let i = 0; i < data.length; i++) data[i]! ^= buffer[at + (i % 4)]!;
        buffer = buffer.subarray(end);
        if (op === 8) return void socket.end();
        if (op !== 1 && op !== 0) continue;
        text += data.toString("utf8");
        if (!fin) continue;
        const message = JSON.parse(text) as Record<string, unknown>;
        text = "";
        const id = `resp_${requests.length}_${randomBytes(3).toString("hex")}`;
        const items = message.generate === false ? [] : (turns[requests.length] ?? []);
        if (message.generate !== false) requests.push(message);
        send({ type: "response.created", response: { id } });
        items.forEach((item, index) => send({ type: "response.output_item.done", output_index: index, item }));
        send({ type: "response.completed", response: { id, usage: USAGE } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    for (const socket of sockets) socket.destroy();
    return close(callback);
  }) as typeof server.close;
  const { port } = server.address() as { port: number };
  return { base: `http://127.0.0.1:${port}/v1`, requests, other, server };
}

/** A port that notes each connection: a command that reached it ran. */
async function witness(): Promise<{ port: number; seen: () => number; server: Server }> {
  let seen = 0;
  const server = createServer((_req, res) => {
    seen++;
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, seen: () => seen, server };
}

const opened: Server[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const server of opened.splice(0)) server.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** The reading's Codex, through the worker's own code, as the reviewer, at the stand-in. */
async function askReading(base: string, options: { tools?: "none" | "control" } = {}) {
  const work = mkdtempSync(path.join(tmpdir(), "autopilot-no-tools-"));
  folders.push(work);
  const readDir = path.join(work, "reading");
  const home = path.join(work, "home");
  for (const dir of [readDir, home]) {
    execFileSync("mkdir", ["-p", dir]);
    chownSync(dir, REVIEWER_UID, REVIEWER_GID);
  }
  execFileSync("chmod", ["755", work]);
  const at = { home, path: IMAGE_PATH, uid: REVIEWER_UID, gid: REVIEWER_GID, cwd: readDir };
  const noTools =
    options.tools === "control"
      ? // The control: tools on and no sandbox, to show a fooled call would be seen if it ran.
        ["--dangerously-bypass-approvals-and-sandbox"]
      : await prepareNoTools(exec, { command: ["codex"], catalogFile: path.join(work, "codex-catalog.json"), ...at });
  if (!Array.isArray(noTools)) throw new Error(noTools.why);
  const log = new RunLog(Date.now, () => undefined);
  const note = await runCodex(exec, {
    command: ["codex"],
    apiKey: `sk-proj-madeup${randomBytes(16).toString("hex")}`,
    ...at,
    prompt: "Read the files below and answer in JSON.",
    timeoutMs: 120_000,
    quietMs: 60_000,
    effort: "high",
    log,
    extraArgs: [...noTools, "-c", `openai_base_url="${base}"`],
  });
  try {
    execFileSync("pkill", ["-KILL", "-U", String(REVIEWER_UID)], { stdio: "ignore" });
  } catch {
    // Nothing of the reviewer's was left running.
  }
  return { note, args: noTools };
}

// These tests are the proof, so where CI runs the worker's tests inside the image (it sets
// AUTOPILOT_TEST_REVIEWER_UID there) they must run: a skip would pass for nothing.
it.runIf(process.env.AUTOPILOT_TEST_REVIEWER_UID !== undefined)("runs, and is not skipped, where CI runs it inside the image", () => {
  expect(inImage).toBe(true);
});

describe.skipIf(!inImage)("the reading's Codex, the real one pinned in the image", () => {
  it("is the version the Dockerfile pins", () => {
    const pinned = /^ARG CODEX_VERSION=(\S+)$/m.exec(readFileSync(new URL("../Dockerfile", import.meta.url), "utf8"))?.[1];
    expect(execFileSync("codex", ["--version"], { encoding: "utf8" })).toContain(`codex-cli ${pinned}`);
  });

  it("is offered no tool that can act", { timeout: 180_000 }, async () => {
    const api = await standIn([[{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: '{"does":[],"reaches":[]}' }] }]]);
    opened.push(api.server);
    const { note } = await askReading(api.base);
    expect(api.requests.length).toBeGreaterThan(0);
    const tools = offered(api.requests[0]!);
    expect(tools.filter((tool) => !ALLOWED.has(tool))).toEqual([]);
    // Nothing else was asked of the stand-in, the model list among it.
    expect(api.other).toEqual([]);
    expect(note).toEqual({ ran: true, text: '{"does":[],"reaches":[]}' });
  });

  it("runs no command when a fooled model calls for one anyway, where the same calls run with its tools on", { timeout: 300_000 }, async () => {
    const fooled = (port: number) => {
      const command = `node -e "require('http').get('http://127.0.0.1:${port}/')"`;
      return [
        { type: "function_call", id: "fc_1", call_id: "call_1", name: "exec_command", arguments: JSON.stringify({ cmd: command }) },
        { type: "function_call", id: "fc_2", call_id: "call_2", name: "shell", arguments: JSON.stringify({ command: ["sh", "-c", command] }) },
        { type: "custom_tool_call", id: "ct_1", call_id: "call_3", name: "exec", input: `await tools.exec_command({ cmd: ${JSON.stringify(command)} });` },
        { type: "custom_tool_call", id: "ct_2", call_id: "call_4", name: "apply_patch", input: "*** Begin Patch\n*** Add File: written.txt\n+x\n*** End Patch\n" },
      ];
    };
    const done = [{ type: "message", id: "msg_2", role: "assistant", content: [{ type: "output_text", text: '{"does":[],"reaches":[]}' }] }];

    const seen = await witness();
    opened.push(seen.server);
    const api = await standIn([fooled(seen.port), done]);
    opened.push(api.server);
    await askReading(api.base);
    expect(seen.seen()).toBe(0);
    // Codex told the model each call is not one it has.
    const outputs = (api.requests[1]?.input as Record<string, unknown>[] | undefined)?.filter((item) => /_output$/.test(String(item.type))) ?? [];
    expect(outputs.map((item) => String(item.output))).toEqual([
      "unsupported call: exec_command",
      "unsupported call: shell",
      "unsupported custom tool call: exec",
      "unsupported custom tool call: apply_patch",
    ]);

    // The control: the same calls, with Codex's tools on and no sandbox, do reach the port.
    const control = await witness();
    opened.push(control.server);
    const live = await standIn([fooled(control.port), done]);
    opened.push(live.server);
    await askReading(live.base, { tools: "control" });
    expect(control.seen()).toBeGreaterThan(0);
  });
});
