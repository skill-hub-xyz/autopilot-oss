import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_CLAUDE_TOKEN } from "../src/modes";

/**
 * The worker's entry point as the image runs it, bundled as the build bundles it, started with no
 * Claude token, as on a fresh install before the token is saved. A stand-in for the control
 * function keeps what the worker hands in. Only a task that runs Claude Code is refused for want
 * of the token; any other goes past that, to the next thing it needs (here, the image's separate
 * users, which this machine does not have).
 */

const USERS_MISSING = "The worker image is not set up with its separate users, so nothing was run.";

let dir: string;
let worker: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "autopilot-worker-start-"));
  worker = path.join(dir, "worker.js");
  await build({ entryPoints: [path.join(__dirname, "../src/main.ts")], outfile: worker, bundle: true, platform: "node", target: "node22", format: "cjs", logLevel: "silent" });
}, 60_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Starts the worker for one kind of task ("run" sets none), and keeps what it hands in. */
async function start(kind: string): Promise<{ code: number | null; handed: { path: string; body: unknown }[]; printed: string }> {
  const handed: { path: string; body: unknown }[] = [];
  const control = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      handed.push({ path: req.url ?? "", body: body ? JSON.parse(body) : null });
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
  try {
    const port = (control.address() as AddressInfo).port;
    // Written out whole: nothing of this machine's environment, a Claude token least of all.
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      AUTOPILOT_RUN_TOKEN: "made-up-run-token",
      AUTOPILOT_CONTROL_URL: `http://127.0.0.1:${port}`,
      AUTOPILOT_RUNTIME: "docker",
      ...(kind === "run" ? {} : { AUTOPILOT_TASK_KIND: kind }),
    };
    const child = spawn(process.execPath, [worker], { env, stdio: ["ignore", "pipe", "pipe"] });
    let printed = "";
    child.stdout.on("data", (chunk) => (printed += chunk));
    child.stderr.on("data", (chunk) => (printed += chunk));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, handed, printed };
  } finally {
    control.closeAllConnections();
    await new Promise<void>((resolve) => control.close(() => resolve()));
  }
}

describe("the worker, started with no Claude token", () => {
  it("refuses a run, and every other kind that runs Claude Code, saying the token is not saved yet", async () => {
    for (const kind of ["run", "draft", "explain", "conflicts", "plan-read"]) {
      const { code, handed } = await start(kind);
      expect(code, kind).toBe(1);
      expect(handed, kind).toEqual([{ path: "/runs/result", body: expect.objectContaining({ status: "failed", summary: NO_CLAUDE_TOKEN }) }]);
    }
  });

  it("does not refuse the gathering of the vulnerability data, any kind that runs no Claude Code, or the test of Claude and Codex, for want of it", async () => {
    for (const kind of ["advisories", "scan", "review", "mcp-test", "skill-reading", "connector-test"]) {
      const { code, handed, printed } = await start(kind);
      expect(code, kind).toBe(1);
      expect(handed, kind).toEqual([{ path: "/runs/result", body: expect.objectContaining({ status: "failed", summary: USERS_MISSING }) }]);
      expect(printed, kind).not.toContain(NO_CLAUDE_TOKEN);
    }
  });
});
