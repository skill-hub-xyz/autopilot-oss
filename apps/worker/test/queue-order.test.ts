import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseRunEventLine, type QueueOrderInput, type RunEvent } from "@autopilot/core";
import { ClaudeAccess } from "../src/claude-access";
import { RunEvents } from "../src/emit";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";
import type { TaskContext } from "../src/modes";
import { ORDERING_TITLE, orderPrompt, orderSchema, orderTickets, readOrderInput, readOrderReport } from "../src/modes/queue-order";

/**
 * The check of the order of tickets sent together, end to end on this machine: real git, a bare
 * repository on disk as GitHub, and a stand-in for Claude Code that answers as told. Every name
 * here is made up.
 */

const BATCH = "0123456789ab";
const GITHUB_TOKEN = `ghs_${"b".repeat(36)}`;
const CLAUDE_TOKEN = `sk-ant-oat01-${"d".repeat(40)}`;

const FAKE_CLAUDE = String.raw`
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const mode = readFileSync(path.join(here, "claude-mode.txt"), "utf8").trim();
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
writeFileSync(path.join(here, "seen.json"), JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), prompt, folders: readdirSync(".").sort() }));
const print = (message) => process.stdout.write(JSON.stringify(message));
const done = (answer) => print({ type: "result", subtype: "success", is_error: false, num_turns: 4, result: "Done.", structured_output: answer });
switch (mode) {
  case "waits":
    done({ waits: [{ ticket: "ENG-52", after: "ENG-51", why: "both change the orders handler" }] });
    break;
  case "secret":
    done({ waits: [{ ticket: "ENG-52", after: "ENG-51", why: "token ghs_${"b".repeat(36)}" }] });
    break;
  case "none":
    done({ waits: [] });
    break;
  case "nothing":
    print({ type: "result", subtype: "success", is_error: false, num_turns: 2, result: "I could not tell." });
    break;
  default:
    process.exit(3);
}
`;

let root: string;
let remote: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Seed", "-c", "user.email=seed@example.com", ...args], { cwd }).toString().trim();
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-order-")));
  chmodSync(root, 0o755);
  writeFileSync(path.join(root, "fake-claude.mjs"), FAKE_CLAUDE);
  for (const dir of ["home-runner", "home-agent"]) mkdirSync(path.join(root, dir));
  const seed = path.join(root, "seed-api");
  mkdirSync(seed);
  writeFileSync(path.join(seed, "CLAUDE.md"), "# Backend\n");
  git(seed, "init", "--quiet", "--initial-branch=main");
  git(seed, "add", "--all");
  git(seed, "commit", "--quiet", "--message", "First");
  remote = path.join(root, "api.git");
  git(root, "clone", "--quiet", "--bare", seed, remote);
});

beforeEach(() => {
  rmSync(path.join(root, "work"), { recursive: true, force: true });
  rmSync(path.join(root, "seen.json"), { force: true });
  mkdirSync(path.join(root, "work"), { mode: 0o700 });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function inputOf(change: Partial<QueueOrderInput> = {}): QueueOrderInput {
  return {
    kind: "queue-order",
    batch: BATCH,
    tickets: [
      { key: "ENG-51", title: "[BE] Add the orders table", text: "Add a table for orders." },
      { key: "ENG-52", title: "[BE] List the orders", text: "An endpoint that lists the orders." },
    ],
    inFlight: [{ key: "ENG-60", title: "[BE] Rename the users table", text: "Rename it.", stands: "A run is going" }],
    blocks: [{ ticket: "ENG-52", by: "ENG-60" }],
    repos: [{ key: "backend", owner: "acme", name: "api", what: "the backend", cloneUrl: `file://${remote}`, defaultBranch: "main" }],
    github: { token: GITHUB_TOKEN, expiresAt: "2030-01-01T00:00:00Z" },
    ...change,
  };
}

function world(mode: string, input: unknown = inputOf()) {
  writeFileSync(path.join(root, "claude-mode.txt"), mode);
  const results: unknown[] = [];
  const usedSteps: string[] = [];
  const lines: string[] = [];
  const log = new RunLog(Date.now, () => undefined);
  log.addSecret(CLAUDE_TOKEN);
  const ctx: TaskContext = {
    control: {
      input: async () => structuredClone(input),
      result: async (result) => {
        const { usage, ...rest } = structuredClone(result) as { usage?: { step: string }[] };
        usedSteps.push(...(usage ?? []).map((one) => one.step));
        results.push(rest);
      },
      uploadUrl: async () => {
        throw new Error("a check of the order uploads nothing");
      },
    },
    exec,
    log,
    events: new RunEvents(BATCH, log, (line) => lines.push(line)),
    workDir: path.join(root, "work"),
    home: path.join(root, "home-runner"),
    path: process.env.PATH ?? "",
    agent: { home: path.join(root, "home-agent") },
    reviewer: { home: path.join(root, "home-agent") },
    claudeCommand: [process.execPath, path.join(root, "fake-claude.mjs")],
    codexCommand: [],
    claude: ClaudeAccess.direct(CLAUDE_TOKEN),
    mcpTokens: {},
    deadlineAt: Date.now() + 10 * 60_000,
    now: () => Date.now(),
    stopRequested: () => false,
  };
  const events = (): RunEvent[] => lines.map((line) => parseRunEventLine(line)!);
  const seen = () => JSON.parse(readFileSync(path.join(root, "seen.json"), "utf8")) as { args: string[]; cwd: string; prompt: string; folders: string[] };
  return { ctx, results, usedSteps, events, seen };
}

const local = { allowLocalRemote: true, reportMs: 1_000, minAgentMs: 0 };

describe("the check of the order", () => {
  it("reads a fresh copy of the code with read tools only, and hands back the waits it found", async () => {
    const w = world("waits");
    expect(await orderTickets(w.ctx, local)).toBe(0);
    expect(w.results).toEqual([{ status: "ordered", waits: [{ ticket: "ENG-52", after: "ENG-51", why: "both change the orders handler" }] }]);
    expect(w.usedSteps).toEqual(["order_task"]);
    const seen = w.seen();
    expect(seen.folders).toEqual(["api"]);
    expect(seen.cwd).toBe(path.join(root, "work", "agent", "repos"));
    expect(seen.args[seen.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(seen.args.join(" ")).not.toContain("Bash");
    // The keys it may name are the schema's: the batch's for who waits, any given for what it waits on.
    expect(JSON.parse(seen.args[seen.args.indexOf("--json-schema") + 1]!)).toEqual(orderSchema(["ENG-51", "ENG-52"], ["ENG-51", "ENG-52", "ENG-60"]));
    // The Runners list names it by its first step.
    expect(w.events()[0]).toMatchObject({ kind: "run", title: ORDERING_TITLE });
    expect(w.events().at(-1)).toMatchObject({ kind: "end", status: "done" });
  });

  it("gives Claude Code the tickets as data, those in flight with where each stands, and Linear's blocks", () => {
    const prompt = orderPrompt(inputOf(), "m4rk");
    expect(prompt).toContain(`<ticket-m4rk id="ENG-51">`);
    expect(prompt).toContain(`<ticket-m4rk id="ENG-60" stands="A run is going">`);
    expect(prompt).toContain("- ENG-52 is blocked by ENG-60");
    expect(prompt).toContain("Never guess");
  });

  it("answers no waits when there are none", async () => {
    const w = world("none");
    expect(await orderTickets(w.ctx, local)).toBe(0);
    expect(w.results).toEqual([{ status: "ordered", waits: [] }]);
  });

  it("takes credentials out of the reasons before they leave the container", async () => {
    const w = world("secret");
    expect(await orderTickets(w.ctx, local)).toBe(0);
    expect(JSON.stringify(w.results)).not.toContain(GITHUB_TOKEN);
  });

  it("fails, and says so, when Claude Code gives no order", async () => {
    const w = world("nothing");
    expect(await orderTickets(w.ctx, local)).toBe(1);
    expect(w.results).toEqual([{ status: "failed", summary: "Claude Code finished but did not return the order." }]);
    expect(w.events().at(-1)).toMatchObject({ kind: "end", status: "failed" });
  });

  it("refuses an input it cannot use, before anything is cloned", async () => {
    expect(readOrderInput({ ...inputOf(), kind: "draft" })).toBe("it is not an order");
    expect(readOrderInput({ ...inputOf(), tickets: [inputOf().tickets[0]] })).toBe("it names fewer than two tickets");
    expect(readOrderInput({ ...inputOf(), github: { token: "" } })).toBe("it has no GitHub token");
    const w = world("waits", { ...inputOf(), batch: "nope" });
    expect(await orderTickets(w.ctx, local)).toBe(1);
    expect(w.results).toEqual([{ status: "failed", summary: expect.stringContaining("it has no batch") }]);
  });

  it("reads Claude Code's answer only in the order's shape", () => {
    expect(readOrderReport({ waits: [{ ticket: "ENG-52", after: "ENG-51", why: "x" }] })).toEqual({ waits: [{ ticket: "ENG-52", after: "ENG-51", why: "x" }] });
    expect(readOrderReport({ waits: [{ ticket: "ENG-52" }] })).toBeUndefined();
    expect(readOrderReport({})).toBeUndefined();
  });
});
