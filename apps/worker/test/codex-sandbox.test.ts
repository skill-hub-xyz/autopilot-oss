import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCodex } from "../src/codex";
import { CodexStream, commandsSentence } from "../src/codex-output";
import { probeSandboxOnce, sandboxSentence, type SandboxProbe } from "../src/codex-sandbox";
import { exec, type Exec, type ExecOptions, type ExecResult } from "../src/exec";
import { RunLog } from "../src/log";

/**
 * Two measurements of Codex's sandbox, which change nothing else: the check of `codex sandbox`
 * before a task's first review (codex-sandbox.ts), and the commands a review's Codex ran, counted
 * from its --json events (codex-output.ts, codex.ts).
 */

const result = (change: Partial<ExecResult>): ExecResult => ({
  code: 0,
  signal: null,
  stdout: "",
  raw: Buffer.alloc(0),
  stderr: "",
  timedOut: false,
  truncated: false,
  ...change,
});

/** A stand-in exec that answers the probe as told, and keeps what it was given. */
function standIn(answer: () => Promise<ExecResult>) {
  const calls: { program: string; args: readonly string[]; options: ExecOptions }[] = [];
  const run: Exec = async (program, args, options) => {
    calls.push({ program, args, options });
    return answer();
  };
  return { run, calls };
}

function probe(run: Exec, change: Partial<SandboxProbe> = {}): SandboxProbe {
  return {
    exec: run,
    command: ["/opt/codex/bin/codex"],
    cwd: "/work/review",
    home: "/home/reviewer",
    path: "/usr/bin:/bin",
    uid: 1002,
    gid: 1002,
    log: new RunLog(Date.now, () => undefined),
    ...change,
  };
}

const BWRAP = "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.";

describe("the check of Codex's sandbox", () => {
  it("says it starts when `codex sandbox -- /bin/true` exits 0, run as the reviewer, in the review's folder, with no API key", async () => {
    const s = standIn(async () => result({ code: 0 }));
    expect(await sandboxSentence(probe(s.run))).toBe("Codex's sandbox starts on this machine.");
    expect(s.calls).toHaveLength(1);
    const [call] = s.calls;
    expect(call!.program).toBe("/opt/codex/bin/codex");
    expect(call!.args).toEqual(["sandbox", "--", "/bin/true"]);
    expect(call!.options).toMatchObject({ cwd: "/work/review", uid: 1002, gid: 1002, timeoutMs: 20_000 });
    expect(call!.options.env).toEqual({ PATH: "/usr/bin:/bin", HOME: "/home/reviewer", LANG: "C.UTF-8", TERM: "dumb" });
    expect(Object.keys(call!.options.env).some((name) => /KEY|TOKEN|SECRET/i.test(name))).toBe(false);
  });

  it("says it cannot start, in Codex's own first line, one line of at most 200 characters, cleaned of secrets", async () => {
    const s = standIn(async () => result({ code: 1, stderr: `\n${BWRAP}\nsecond line\n` }));
    expect(await sandboxSentence(probe(s.run))).toBe(`Codex's sandbox cannot start on this machine: ${BWRAP.slice(0, -1)}.`);

    const secret = `sk-proj-${"s".repeat(40)}`;
    const log = new RunLog(Date.now, () => undefined);
    log.addSecret(secret);
    const long = standIn(async () => result({ code: 1, stderr: `error\twith ${secret} ${"x".repeat(500)}\n` }));
    const said = await sandboxSentence(probe(long.run, { log }));
    expect(said).not.toContain(secret);
    expect(said).not.toContain("\t");
    const words = said.replace("Codex's sandbox cannot start on this machine: ", "");
    expect(words.length).toBeLessThanOrEqual(201);

    const silent = standIn(async () => result({ code: 101 }));
    expect(await sandboxSentence(probe(silent.run))).toBe("Codex's sandbox cannot start on this machine: it exited with 101 and said nothing.");
  });

  it("says it could not be tried when Codex is missing, will not start, or runs out of time", async () => {
    const none = standIn(async () => result({}));
    expect(await sandboxSentence(probe(none.run, { command: [] }))).toBe("Codex's sandbox could not be tried: Codex is not installed in the worker.");
    expect(none.calls).toHaveLength(0);

    const thrown = standIn(async () => {
      throw new Error("spawn /opt/codex/bin/codex EACCES");
    });
    expect(await sandboxSentence(probe(thrown.run))).toBe("Codex's sandbox could not be tried: spawn /opt/codex/bin/codex EACCES.");

    const late = standIn(async () => result({ code: null, signal: "SIGTERM", timedOut: true }));
    expect(await sandboxSentence(probe(late.run))).toBe("Codex's sandbox could not be tried: it gave no answer in 20 s.");
  });

  it("stops waiting for a probe that hangs at its limit, whatever exec does", async () => {
    const s = standIn(() => new Promise<ExecResult>(() => undefined));
    const started = Date.now();
    expect(await sandboxSentence(probe(s.run, { timeoutMs: 300 }))).toBe("Codex's sandbox could not be tried: it gave no answer in 1 s.");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("is said once per task, whatever is asked after, and never throws", async () => {
    const s = standIn(async () => result({ code: 0 }));
    const lines: string[] = [];
    const log = new RunLog(Date.now, (line) => lines.push(line));
    await probeSandboxOnce(probe(s.run, { log }));
    await probeSandboxOnce(probe(s.run, { log }));
    expect(s.calls).toHaveLength(1);
    expect(lines.filter((line) => line.includes("Codex's sandbox"))).toHaveLength(1);

    const broken = new RunLog(Date.now, () => {
      throw new Error("the log is broken");
    });
    await expect(probeSandboxOnce(probe(s.run, { log: broken }))).resolves.toBeUndefined();
  });
});

const command = (item: Record<string, unknown>) => JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "bash -lc ls", aggregated_output: "", ...item } });

describe("the commands a review's Codex ran", () => {
  it("counts each completed command by its outcome, with either spelling of the item's type", () => {
    const stream = new CodexStream();
    stream.take(
      [
        JSON.stringify({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "bash -lc ls", status: "in_progress" } }),
        command({ exit_code: 0, status: "completed" }),
        command({ exit_code: 1, status: "failed" }),
        command({ exit_code: 127 }),
        command({ status: "failed" }),
        command({ status: "declined" }),
        JSON.stringify({ type: "item.completed", item: { id: "item_9", item_type: "command_execution", exit_code: 0 } }),
        JSON.stringify({ type: "item.completed", item: { id: "item_8", item_type: "command_execution", status: "completed" } }),
        JSON.stringify({ type: "item.completed", item: { id: "item_3", type: "agent_message", text: "exit_code 0" } }),
        "not json",
        "",
      ].join("\n"),
    );
    expect(stream.commands()).toEqual({ succeeded: 2, failed: 3, unknown: 2 });
  });

  it("counts a command whose event is too long to keep whole, with no outcome said, also across chunks", () => {
    const stream = new CodexStream();
    const long = command({ aggregated_output: "y".repeat(1_200_000), exit_code: 0, status: "completed" });
    for (let at = 0; at < long.length; at += 65_536) stream.take(long.slice(at, at + 65_536));
    stream.take("\n");
    // A long answer is not a command, and a command that names one in its text is not either.
    stream.take(`${JSON.stringify({ type: "item.completed", item: { id: "item_3", type: "agent_message", text: "z".repeat(1_100_000) } })}\n`);
    stream.take(`${JSON.stringify({ type: "item.completed", item: { id: "item_4", type: "file_change", note: '"type":"command_execution"', pad: "z".repeat(1_100_000) } })}\n`);
    stream.take(`${command({ exit_code: 0 })}\n`);
    stream.finish();
    expect(stream.commands()).toEqual({ succeeded: 1, failed: 0, unknown: 1 });
  });

  it("says the counts in Autopilot's words, never a command", () => {
    expect(commandsSentence({ succeeded: 0, failed: 0, unknown: 0 })).toBe("Codex ran no command.");
    expect(commandsSentence({ succeeded: 1, failed: 0, unknown: 0 })).toBe("Codex ran 1 command: 1 succeeded, 0 failed.");
    expect(commandsSentence({ succeeded: 0, failed: 14, unknown: 0 })).toBe("Codex ran 14 commands: 0 succeeded, 14 failed.");
    expect(commandsSentence({ succeeded: 3, failed: 1, unknown: 2 })).toBe("Codex ran 6 commands: 3 succeeded, 1 failed, 2 gave no outcome.");
  });
});

/** Codex, played by a script: it prints the events in events.json, writes an answer, and exits with code.txt's code. */
const FAKE_CODEX = String.raw`
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
for await (const _ of process.stdin) {}
const args = process.argv.slice(2);
for (const line of JSON.parse(readFileSync(path.join(here, "events.json"), "utf8"))) process.stdout.write(line + "\n");
writeFileSync(args[args.indexOf("--output-last-message") + 1], "Fine.\nVerdict: approve\n");
process.exitCode = Number(readFileSync(path.join(here, "code.txt"), "utf8"));
`;

describe("the count, said by a call with its tools", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-codex-sandbox-")));
    writeFileSync(path.join(root, "fake-codex.mjs"), FAKE_CODEX);
    mkdirSync(path.join(root, "review"));
    mkdirSync(path.join(root, "home"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function call(events: string[], code: number, extraArgs?: readonly string[]) {
    writeFileSync(path.join(root, "events.json"), JSON.stringify(events));
    writeFileSync(path.join(root, "code.txt"), String(code));
    const lines: string[] = [];
    const log = new RunLog(Date.now, (line) => lines.push(line));
    const review = await runCodex(exec, {
      command: [process.execPath, path.join(root, "fake-codex.mjs")],
      apiKey: "sk-test-key-0000",
      cwd: path.join(root, "review"),
      home: path.join(root, "home"),
      path: process.env.PATH ?? "",
      prompt: "Review this.",
      timeoutMs: 30_000,
      log,
      ...(extraArgs ? { extraArgs } : {}),
    });
    return { review, said: lines.filter((line) => / Codex ran /.test(line)).map((line) => line.slice(9)) };
  }

  it("says them after the call, and never a command's text", async () => {
    const { review, said } = await call([command({ command: "cat /etc/secret-place", exit_code: 1 }), command({ exit_code: 0 })], 0);
    expect(review.ran).toBe(true);
    expect(said).toEqual(["Codex ran 2 commands: 1 succeeded, 1 failed."]);
    expect(said.join("\n")).not.toContain("secret-place");
    expect((await call([], 0)).said).toEqual(["Codex ran no command."]);
  });

  it("says them when the call then exits non-zero", async () => {
    const { review, said } = await call([command({ exit_code: 1 }), command({ status: "in_progress" })], 2);
    expect(review.ran).toBe(false);
    expect(said).toEqual(["Codex ran 2 commands: 0 succeeded, 1 failed, 1 gave no outcome."]);
  });

  it("says nothing for a call with no tools", async () => {
    const { said } = await call([command({ exit_code: 0 })], 0, ["-c", "tools.disabled=true"]);
    expect(said).toEqual([]);
  });
});
