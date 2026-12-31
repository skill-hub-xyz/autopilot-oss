import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ClaudeAccess, claudeCheck } from "../src/claude-access";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CLAUDE, parseRunEventLine, type RunEvent } from "@autopilot/core";
import { RunEvents } from "../src/emit";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";
import { decideSignIn, needsClaudeToken, runTaskMode, type TaskContext } from "../src/modes";
import { runCredentialTest } from "../src/modes/connector-test";
import { runPlanRead } from "../src/modes/plan-read";
import { runModelCheck } from "../src/modes/model-check";

/**
 * The test Settings starts after Claude's token or Codex's key changed: one word from each, with
 * what the container was given. Both are played by scripts that do what their mode file says and
 * keep what they were given; a refusal echoes the key, whole and in part, as a provider may.
 */

const STAND_IN = String.raw`
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const who = process.argv[2];
const mode = readFileSync(path.join(here, who + "-mode.txt"), "utf8").trim();
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(3);
const env = process.env;
writeFileSync(path.join(here, who + "-seen.json"), JSON.stringify({
  prompt,
  args,
  claude: env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  apiKey: env.ANTHROPIC_API_KEY ?? null,
  relay: env.ANTHROPIC_BASE_URL ?? null,
  codex: env.CODEX_API_KEY ?? null,
  other: Object.keys(env).filter((name) => /TOKEN|KEY|SECRET/.test(name) && !["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "CODEX_API_KEY"].includes(name)),
}));
const key = who === "claude" ? (env.CLAUDE_CODE_OAUTH_TOKEN ?? env.ANTHROPIC_API_KEY) : env.CODEX_API_KEY;
// Given the relay's address, as Claude Code does: one request through it with the token it holds, as a plan's.
if (who === "claude" && env.ANTHROPIC_BASE_URL) {
  const res = await fetch(env.ANTHROPIC_BASE_URL + "/v1/messages?beta=true", {
    method: "POST",
    headers: { authorization: "Bearer " + env.CLAUDE_CODE_OAUTH_TOKEN, "anthropic-beta": "claude-code-20250219,oauth-2025-04-20", "content-type": "application/json" },
    body: "{}",
  });
  const said = await res.text();
  if (!res.ok) {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: res.status, result: said }));
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", apiKeySource: "none" }) + "\n");
}
if (mode === "hang") await new Promise(() => setInterval(() => process.stdout.write(" "), 200));
if (mode === "refuse") {
  const echo = "Invalid credential " + key + " (ending " + key.slice(-14) + ", starting " + key.slice(0, 18) + ")";
  process.stderr.write(echo + "\n");
  if (who === "claude") {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 401, result: echo }));
  }
  process.exit(1);
}
if (who === "claude" && mode === "no-model") {
  // As an Enterprise plan with the model not turned on answers: the API's own reason.
  const asked = args[args.indexOf("--model") + 1];
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 400, result: "API Error: 400 model " + asked + " is not enabled for this organization" }));
  process.exit(1);
}
if (who === "claude" && mode === "read") {
  const at = new Date().toISOString();
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", apiKeySource: "none" }) + "\n");
  process.stdout.write(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.42, resetsAt: Math.floor(Date.now() / 1000) + 86400, status: "allowed" } } }, written_at: at }) + "\n");
}
if (who === "claude") {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ready", structured_output: { word: "ready" } }));
} else {
  writeFileSync(args[args.indexOf("--output-last-message") + 1], "ready\n");
}
`;

/** Made at run time, in the providers' shapes, so no credential is ever written in the code. */
const fresh = (prefix: string) => `${prefix}${randomBytes(30).toString("base64url")}`;
let CLAUDE: string;
let CODEX: string;
let root: string;

beforeEach(() => {
  CLAUDE = fresh(["sk", "ant", "oat01-"].join("-"));
  CODEX = fresh(["sk", "proj-"].join("-"));
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-credential-test-")));
  writeFileSync(path.join(root, "stand-in.mjs"), STAND_IN);
  mode("claude", "ok");
  mode("codex", "ok");
  for (const dir of ["work", "home", "home-reviewer"]) mkdirSync(path.join(root, dir));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function mode(who: "claude" | "codex", what: "ok" | "refuse" | "hang" | "read" | "no-model") {
  writeFileSync(path.join(root, `${who}-mode.txt`), what);
}

function task(change: Partial<TaskContext> = {}) {
  const results: unknown[] = [];
  // What the task used rides on its result (usage.ts): kept apart, so each test reads the rest.
  const usedSteps: string[] = [];
  const events: string[] = [];
  const printed: string[] = [];
  // As the worker's main makes it: every credential the container was given is a known secret.
  const log = new RunLog(Date.now, (line) => printed.push(line));
  log.addSecret(CLAUDE);
  log.addSecret(CODEX);
  const ctx: TaskContext = {
    control: {
      input: async () => ({}),
      result: async (result) => {
        const { usage, ...rest } = structuredClone(result) as { usage?: { step: string }[] };
        usedSteps.push(...(usage ?? []).map((one) => one.step));
        results.push(rest);
      },
      uploadUrl: async () => null,
    },
    exec,
    log,
    events: new RunEvents("0123456789ab", log, (line) => events.push(line)),
    workDir: path.join(root, "work"),
    home: path.join(root, "home"),
    path: process.env.PATH ?? "",
    agent: { home: path.join(root, "home") },
    reviewer: { home: path.join(root, "home-reviewer") },
    claudeCommand: [process.execPath, path.join(root, "stand-in.mjs"), "claude"],
    codexCommand: [process.execPath, path.join(root, "stand-in.mjs"), "codex"],
    claude: ClaudeAccess.direct(CLAUDE),
    codexKey: CODEX,
    mcpTokens: {},
    deadlineAt: Date.now() + 5 * 60_000,
    now: () => Date.now(),
    stopRequested: () => false,
    ...change,
  };
  const seen = (who: "claude" | "codex") =>
    JSON.parse(readFileSync(path.join(root, `${who}-seen.json`), "utf8")) as {
      prompt: string;
      args: string[];
      claude: string | null;
      apiKey: string | null;
      relay: string | null;
      codex: string | null;
      other: string[];
    };
  /** Everything that leaves the worker: the callback's body, its output (CloudWatch, run logs), its events. */
  const everything = () => [JSON.stringify(results), ...printed, ...events, log.tail(100_000)].join("\n");
  return { ctx, results, usedSteps, printed, seen, everything, events: () => events.map((line) => parseRunEventLine(line) as RunEvent) };
}

/** Any run of eight characters of a credential: the whole of it, or a part a provider echoed. */
function pieceOf(text: string, secret: string): string | null {
  for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return secret.slice(i, i + 8);
  return null;
}

function expectNoCredential(text: string) {
  expect(pieceOf(text, CLAUDE)).toBeNull();
  expect(pieceOf(text, CODEX)).toBeNull();
}

describe("the worker's test of Claude and Codex", () => {
  it("asks each for one word with only the credential the container gave it, and reports both worked", async () => {
    const t = task();
    expect(await runCredentialTest(t.ctx)).toBe(0);
    expect(t.usedSteps).toContain("connector_test");
    expect(t.results).toEqual([
      {
        claude: { ok: true, detail: "Claude answered with the Claude plan token this worker was given." },
        codex: { ok: true, detail: "Codex answered with the key this worker was given." },
      },
    ]);
    // Claude gets the token and not the key; Codex the key and not the token; neither anything else.
    expect(t.seen("claude")).toMatchObject({ claude: CLAUDE, apiKey: null, codex: null, other: [] });
    expect(t.seen("codex")).toMatchObject({ claude: null, codex: CODEX, other: [] });
    expect(t.seen("claude").prompt).toContain('"ready"');
    expect(t.events().at(-1)).toMatchObject({ kind: "end", status: "done" });
    expectNoCredential(t.everything());
  });

  it("hands in worked or failed and a short reason for each, and nothing else", async () => {
    mode("claude", "refuse");
    const t = task();
    expect(await runCredentialTest(t.ctx)).toBe(1);
    const [result] = t.results as [Record<string, Record<string, unknown>>];
    expect(Object.keys(result).sort()).toEqual(["claude", "codex"]);
    for (const each of Object.values(result)) {
      expect(Object.keys(each).sort()).toEqual(["detail", "ok"]);
      expect(typeof each.ok).toBe("boolean");
      expect((each.detail as string).length).toBeLessThanOrEqual(600);
    }
  });

  it.each([
    ["claude", "refuse", "ok"],
    ["codex", "ok", "refuse"],
    ["both", "refuse", "refuse"],
  ] as const)("scrubs the key, whole and in part, when %s echoes it in a refusal", async (_, claude, codex) => {
    mode("claude", claude);
    mode("codex", codex);
    const t = task();
    expect(await runCredentialTest(t.ctx)).toBe(1);
    const [result] = t.results as [{ claude: { ok: boolean; detail: string }; codex: { ok: boolean; detail: string } }];
    expect(result.claude.ok).toBe(claude === "ok");
    expect(result.codex.ok).toBe(codex === "ok");
    // The reason is still there to read: only the credential is gone.
    if (claude === "refuse") expect(result.claude.detail).toMatch(/API error 401.*Invalid credential \[redacted\]/s);
    if (codex === "refuse") expect(result.codex.detail).toMatch(/Codex exited with 1\. Invalid credential \[redacted\]/);
    expectNoCredential(t.everything());
  });

  it("asks Claude on the model runs start on, at low effort", async () => {
    const t = task();
    expect(await runCredentialTest(t.ctx)).toBe(0);
    const args = t.seen("claude").args;
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", DEFAULT_CLAUDE.model]);
    expect(args.slice(args.indexOf("--effort"), args.indexOf("--effort") + 2)).toEqual(["--effort", "low"]);
    expect(DEFAULT_CLAUDE.model).toBe("claude-opus-5-6");
  });

  it("fails with the API's own reason when the sign-in cannot use the model runs start on", async () => {
    mode("claude", "no-model");
    const off = task();
    expect(await runCredentialTest(off.ctx)).toBe(1);
    const [result] = off.results as [{ claude: { ok: boolean; detail: string } }];
    expect(result.claude.ok).toBe(false);
    expect(result.claude.detail).toContain("model claude-opus-5-6 is not enabled for this organization");
  });

  it("does not let one failing hide the other's result", async () => {
    mode("claude", "refuse");
    const t = task();
    await runCredentialTest(t.ctx);
    expect(t.results).toMatchObject([{ claude: { ok: false }, codex: { ok: true } }]);
    expect(t.events().at(-1)).toMatchObject({ kind: "end", status: "failed" });
    expect(t.events().at(-1)?.note).toMatch(/^Claude: /);
  });

  it("ends a provider that hangs in time, with a plain reason, and still asks the other", async () => {
    mode("claude", "hang");
    const t = task({ deadlineAt: Date.now() + 30_000 + 3_000 });
    const started = Date.now();
    expect(await runCredentialTest(t.ctx)).toBe(1);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(t.results).toMatchObject([{ claude: { ok: false }, codex: { ok: true } }]);
    expect((t.results[0] as { claude: { detail: string } }).claude.detail).toMatch(/still working after|printed nothing/);
    expectNoCredential(t.everything());
  }, 20_000);

  it("says plainly when the container was given no token or key, and asks no one", async () => {
    const t = task({ claude: ClaudeAccess.direct(""), codexKey: "" });
    expect(await runCredentialTest(t.ctx)).toBe(1);
    expect(t.results).toEqual([
      {
        claude: { ok: false, detail: "No Claude token is saved yet." },
        codex: { ok: false, detail: "No Codex key is saved yet." },
      },
    ]);
  });

  it("with no Claude token saved yet, says so on its result, checks no sign-in, and still tries Codex", async () => {
    const t = task();
    // As the worker's main makes it on a fresh install: the relay, with no token to send on.
    let checks = 0;
    const access = ClaudeAccess.relayed({
      token: "",
      check: async () => {
        checks += 1;
        return "exit 0";
      },
      log: t.ctx.log,
      events: t.ctx.events,
    });
    t.ctx.claude = access;
    expect(needsClaudeToken("connector-test")).toBe(false);
    try {
      await decideSignIn("connector-test", access);
      expect(await runTaskMode(runCredentialTest, t.ctx)).toBe(1);
    } finally {
      await access.close();
    }
    expect(checks).toBe(0);
    expect(existsSync(path.join(root, "claude-seen.json"))).toBe(false);
    expect(t.results).toEqual([
      {
        claude: { ok: false, detail: "No Claude token is saved yet." },
        codex: { ok: true, detail: "Codex answered with the key this worker was given." },
      },
    ]);
    expect(t.events().at(-1)).toMatchObject({ kind: "end", status: "failed", note: "Claude: No Claude token is saved yet." });
  });

  it("says so when no time is left, rather than starting either", async () => {
    const t = task({ deadlineAt: Date.now() + 10_000 });
    await runCredentialTest(t.ctx);
    expect(t.results).toEqual([
      {
        claude: { ok: false, detail: "No time was left to ask Claude." },
        codex: { ok: false, detail: "No time was left to ask Codex." },
      },
    ]);
  });
});

describe("the read of the plan", () => {
  it("asks Claude once on the cheapest model, as its own step, and hands in the reading and the kind seen", async () => {
    mode("claude", "read");
    const { ctx, results, usedSteps, seen } = task();
    const handed: unknown[] = [];
    const result = ctx.control.result;
    ctx.control.result = async (body) => {
      handed.push(structuredClone(body));
      await result(body);
    };
    expect(await runPlanRead(ctx)).toBe(0);
    expect(seen("claude").args).toContain("claude-haiku-5-5");
    expect(usedSteps).toEqual(["plan_read"]);
    const [body] = handed as { usage: { limits?: { windows: { share: number }[] }[] }[]; signIn: { anthropic: { kind: string } } }[];
    expect(body!.usage[0]!.limits?.[0]?.windows[0]?.share).toBe(0.42);
    expect(body!.signIn.anthropic.kind).toBe("subscription");
    expect(results).toEqual([{ signIn: body!.signIn }]);
  });

  it("says in one line why, when the plan sent no reading", async () => {
    const { ctx, results } = task();
    expect(await runPlanRead(ctx)).toBe(1);
    expect(results).toMatchObject([{ failed: "Claude answered, but the plan sent no reading." }]);
  });

  it("says Claude's refusal, without the token", async () => {
    mode("claude", "refuse");
    const { ctx, results, everything } = task();
    expect(await runPlanRead(ctx)).toBe(1);
    expect((results[0] as { failed: string }).failed).toMatch(/\S/);
    expectNoCredential(everything());
  });
});

describe("the check of a model an admin asked to add (Settings, Models)", () => {
  /** A task whose input names `model`, as the control function hands it. */
  const checking = (model: unknown) => {
    const made = task();
    made.ctx.control.input = async () => ({ model, repositories: [] });
    return made;
  };

  it("asks Claude for one word on the model it is handed, one this build does not know, at low effort, and asks Codex nothing", async () => {
    const t = checking("claude-opus-9-1");
    expect(await runModelCheck(t.ctx)).toBe(0);
    const args = t.seen("claude").args;
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "claude-opus-9-1"]);
    expect(args.slice(args.indexOf("--effort"), args.indexOf("--effort") + 2)).toEqual(["--effort", "low"]);
    expect(existsSync(path.join(root, "codex-seen.json"))).toBe(false);
    expect(t.results).toEqual([{ claude: { ok: true, detail: "Claude answered with the Claude plan token this worker was given." } }]);
    // Its use is handed in as the test's.
    expect(t.usedSteps).toEqual(["connector_test"]);
    expect(t.events().at(-1)).toMatchObject({ kind: "end", status: "done" });
  });

  it("fails with the lab's own reason when the model cannot be used, without the token", async () => {
    mode("claude", "no-model");
    const t = checking("claude-opus-9-1");
    expect(await runModelCheck(t.ctx)).toBe(1);
    const [result] = t.results as [{ claude: { ok: boolean; detail: string } }];
    expect(result.claude.ok).toBe(false);
    expect(result.claude.detail).toContain("model claude-opus-9-1 is not enabled for this organization");
    expect(t.events().at(-1)).toMatchObject({ kind: "end", status: "failed" });
  });

  it("scrubs the token when Claude echoes it in a refusal", async () => {
    mode("claude", "refuse");
    const refused = checking("claude-opus-9-1");
    expect(await runModelCheck(refused.ctx)).toBe(1);
    expect((refused.results[0] as { claude: { detail: string } }).claude.detail).toContain("[redacted]");
    expectNoCredential(refused.everything());
  });

  it("runs nothing when it is handed no model's id, or one of another shape", async () => {
    for (const model of [undefined, "--dangerously-skip-permissions", "claude opus"]) {
      const t = checking(model);
      expect(await runModelCheck(t.ctx)).toBe(1);
      expect(t.results).toEqual([{ claude: { ok: false, detail: "The control function named no model to check." } }]);
      expect(existsSync(path.join(root, "claude-seen.json"))).toBe(false);
    }
  });

  it("is a kind that runs Claude Code and needs its token", () => {
    expect(needsClaudeToken("model-check")).toBe(true);
  });
});

/** A stand-in for the Claude API: keeps the headers of each request that reaches it, and answers 200. */
async function claudeApi() {
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    req.resume();
    req.on("end", () => res.end("{}"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stop = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { url, seen, stop };
}

describe("a Test on an Anthropic API key", () => {
  it("goes through the relay as a run does: the key goes up as a key, Claude Code holds a made-up token, and the words say an API key", async () => {
    const key = fresh(["sk", "ant", "api03-"].join("-"));
    const api = await claudeApi();
    const t = task();
    // As the worker's main makes it: the relay with the real credential, checked by Claude Code
    // itself before the task does anything else. The key is not among the log's secrets here, so
    // a leak would show.
    const access = ClaudeAccess.relayed({
      token: key,
      check: claudeCheck(exec, { command: t.ctx.claudeCommand, path: t.ctx.path, agent: t.ctx.agent }),
      log: t.ctx.log,
      events: t.ctx.events,
      upstream: api.url,
    });
    t.ctx.claude = access;
    try {
      await decideSignIn("connector-test", access);
      expect(await runTaskMode(runCredentialTest, t.ctx)).toBe(0);
    } finally {
      await access.close();
      await api.stop();
    }
    // The check and the Test's own call each reached the API with the key as a key, and nothing of a plan's sign-in.
    expect(api.seen.length).toBeGreaterThanOrEqual(2);
    for (const headers of api.seen) {
      expect(headers["x-api-key"]).toBe(key);
      expect(headers).not.toHaveProperty("authorization");
      expect(headers["anthropic-beta"]).toBe("claude-code-20250219");
    }
    // Claude Code was given the relay and a made-up token: never the key, as a key or otherwise.
    const claude = t.seen("claude");
    expect(claude.relay).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(claude.claude).toMatch(/^relay-/);
    expect(claude.apiKey).toBeNull();
    expect(claude.other).toEqual([]);
    expect(t.results).toEqual([
      {
        claude: { ok: true, detail: "Claude answered with the API key this worker was given." },
        codex: { ok: true, detail: "Codex answered with the key this worker was given." },
        // Seen as an API key, though Claude Code itself took its made-up token for a plan's.
        signIn: { anthropic: { kind: "api_key", at: expect.any(Number) } },
        claudeRelay: { used: true },
      },
    ]);
    expect(pieceOf(t.everything(), key)).toBeNull();
    expectNoCredential(t.everything());
  }, 20_000);

  it("gives Claude Code the key as an API key the old way, and says so", async () => {
    const key = fresh(["sk", "ant", "api03-"].join("-"));
    const t = task({ claude: ClaudeAccess.direct(key) });
    expect(await runCredentialTest(t.ctx)).toBe(0);
    expect(t.seen("claude")).toMatchObject({ claude: null, apiKey: key, relay: null, other: [] });
    expect(t.results).toMatchObject([{ claude: { ok: true, detail: "Claude answered with the API key this worker was given." } }]);
    expect(pieceOf(t.everything(), key)).toBeNull();
  });

  it("says only that it answered when the token is of neither known shape", async () => {
    const t = task({ claude: ClaudeAccess.direct(fresh("made-up-")) });
    expect(await runCredentialTest(t.ctx)).toBe(0);
    expect(t.results).toMatchObject([{ claude: { ok: true, detail: "Claude answered with the token this worker was given." } }]);
  });
});
