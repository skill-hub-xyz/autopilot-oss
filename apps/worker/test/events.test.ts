import { describe, expect, it } from "vitest";
import { TRANSCRIPT_SAVED, parseRunEventLine, type RunEvent } from "@autopilot/core";
import { runClaude } from "../src/claude";
import { RunEvents } from "../src/emit";
import {
  ClaudeStream,
  SLOW_COMMAND_MS,
  commandKind,
  counts,
  duration,
  found,
  type StreamTimers,
} from "../src/events/claude-stream";
import { Transcript, saveTranscript, type Put } from "../src/events/transcript";
import type { Exec } from "../src/exec";
import { RunLog } from "../src/log";
import { CHECKLIST_RULE } from "../src/prompt";

/**
 * Claude Code's streamed output, turned into the live run screen's events. The messages
 * here have the shapes Claude Code 2.1.337 printed with the worker's flags (tried on
 * 2026-12-05): a tool call in an assistant message, its result in a user message with
 * `tool_use_result` beside it, the report as a StructuredOutput call, the result last.
 */

const CWD = "/work/run-1/agent/repo";
const SECRET = `sk-ant-oat01-${"s".repeat(40)}`;

const say = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const call = (id: string, name: string, input: Record<string, unknown>) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const answer = (id: string, content: unknown, change: { error?: boolean; extra?: unknown } = {}) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content, ...(change.error === undefined ? {} : { is_error: change.error }) }] },
  ...(change.extra === undefined ? {} : { tool_use_result: change.extra }),
});
const lines = (...messages: unknown[]) => Buffer.from(messages.map((m) => `${JSON.stringify(m)}\n`).join(""), "utf8");

/** Timers a test moves by hand. */
function handTimers() {
  const waiting = new Map<number, { run: () => void; at: number }>();
  let clock = 0;
  let next = 1;
  const timers: StreamTimers = {
    set: (run, ms) => {
      const id = next++;
      waiting.set(id, { run, at: clock + ms });
      return id;
    },
    clear: (handle) => void waiting.delete(handle as number),
  };
  return {
    timers,
    now: () => clock,
    advance(ms: number) {
      clock += ms;
      for (const [id, timer] of [...waiting]) {
        if (timer.at <= clock) {
          waiting.delete(id);
          timer.run();
        }
      }
    },
  };
}

function listen() {
  const log = new RunLog(() => 0, () => {});
  log.addSecret(SECRET);
  const printed: string[] = [];
  const events = new RunEvents("0123456789ab", log, (line) => printed.push(line), () => Date.UTC(2026, 11, 5));
  const heard = () =>
    printed.map((line) => {
      const event = parseRunEventLine(line);
      expect(event, line).not.toBeNull();
      return event as RunEvent;
    });
  return { log, events, heard, printed };
}

function stream(change: { doing?: string; onResult?: () => void } = {}) {
  const ears = listen();
  const clock = handTimers();
  const translator = new ClaudeStream({
    events: ears.events,
    log: ears.log,
    cwd: CWD,
    doing: change.doing ?? "Claude Code is working on the ticket",
    now: clock.now,
    timers: clock.timers,
    onResult: change.onResult,
  });
  return { ...ears, ...clock, translator };
}

describe("Claude Code's stream, as the live run screen shows it", () => {
  it("shows reads, edits, commands, notes and the checklist, built from what Claude did", () => {
    const s = stream();
    s.translator.push(
      lines(
        { type: "system", subtype: "init", tools: ["Bash", "Edit", "Read", "Write"] },
        say("I'll start with the manifest.\n- [ ] Replace the placeholders\n- [ ] Run the tests"),
        call("t1", "Read", { file_path: `${CWD}/public/manifest.json` }),
        answer("t1", '{"short_name": "React App"}', { extra: { type: "text", file: {} } }),
        call("t2", "Write", { file_path: `${CWD}/public/manifest.json`, content: "a\nb\n" }),
        answer("t2", "The file was updated", {
          extra: { type: "update", structuredPatch: [{ oldStart: 1, lines: ["-x", "+a", "+b"] }] },
        }),
        call("t3", "Edit", { file_path: `${CWD}/src/App.js`, old_string: "a\nb\nc", new_string: "a\nB\nB2\nc" }),
        answer("t3", "ok"),
        call("t4", "Bash", { command: "CI=true npm test", description: "run the tests" }),
        answer("t4", `Exit code 1\nFAIL src/App.test.js\nleaked ${SECRET}`, { error: true }),
        say("- [x] Replace the placeholders\n- [ ] Run the tests"),
        call("t5", "StructuredOutput", { outcome: "done", summary: "s", checks: "c" }),
        answer("t5", "Structured output provided successfully"),
        { type: "result", subtype: "success", is_error: false, structured_output: {} },
      ),
    );
    s.translator.end();
    const heard = s.heard();
    expect(heard.map((e) => [e.kind, e.title, e.meta ?? ""])).toEqual([
      ["note", "Claude", ""],
      ["plan", "Made a checklist of 2 steps", ""],
      ["read", "Read public/manifest.json", ""],
      ["edit", "Wrote public/manifest.json", "+2 −1"],
      ["edit", "Edited src/App.js", "+2 −1"],
      ["run", "Run the tests", "failed"],
      ["plan", "Updated its checklist: 1 of 2 done", ""],
    ]);
    expect(heard[0]!.note).toBe("I'll start with the manifest.");
    expect(heard[1]!.items).toEqual([
      { text: "Replace the placeholders", status: "active" },
      { text: "Run the tests", status: "todo" },
    ]);
    expect(heard[1]!.doing).toBe("Replace the placeholders");
    expect(heard[3]).toMatchObject({ file: "public/manifest.json", add: 2, del: 1 });
    expect(heard[4]).toMatchObject({ file: "src/App.js", add: 2, del: 1 });
    const failed = heard[5]!;
    expect(failed.bad).toBe(true);
    expect(failed.code).toBe("$ CI=true npm test\nExit code 1\nFAIL src/App.test.js\nleaked [redacted]");
    expect(heard[6]!.items!.map((item) => item.status)).toEqual(["done", "active"]);
    expect(heard[6]!.doing).toBe("Run the tests");
    // Nothing the agent read is shown, and no credential.
    expect(s.printed.join("\n")).not.toContain("React App");
    expect(s.printed.join("\n")).not.toContain(SECRET);
  });

  it("reads lines however the output is cut, even inside a character", () => {
    const s = stream();
    const bytes = lines(say("Café: ready."), call("t1", "Read", { file_path: `${CWD}/a.ts` }), answer("t1", "x"));
    for (let at = 0; at < bytes.length; at += 7) s.translator.push(bytes.subarray(at, Math.min(at + 7, bytes.length)));
    expect(s.heard().map((e) => e.note ?? e.title)).toEqual(["Café: ready.", "Read a.ts"]);
  });

  it("skips what is not a message, and a line too long to be one, and goes on", () => {
    const s = stream();
    s.translator.push(Buffer.from("not json\n{\"type\":\n"));
    s.translator.push(Buffer.alloc(9_000_000, 0x61));
    s.translator.push(Buffer.from("\n"));
    s.translator.push(lines(say("still here")));
    expect(s.heard().map((e) => e.note)).toEqual(["still here"]);
  });

  it("shows a slow command when it starts and again when it ends, a quick one once", () => {
    const s = stream();
    s.translator.push(lines(call("q", "Bash", { command: "node -v" })));
    s.advance(300);
    s.translator.push(lines(answer("q", "v22.12.0", { error: false })));
    s.translator.push(lines(call("slow", "Bash", { command: "npm ci", description: "install the dependencies" })));
    s.advance(SLOW_COMMAND_MS);
    s.advance(121_000);
    s.translator.push(lines(answer("slow", "added 1400 packages", { error: false })));
    const heard = s.heard();
    expect(heard.map((e) => [e.title, e.meta, e.code ?? null, e.doing])).toEqual([
      ["Ran node -v", "0.3 s", "$ node -v", "Claude Code is working on the ticket"],
      ["Install the dependencies", "running", "$ npm ci", "Install the dependencies"],
      ["Install the dependencies", "finished in 2 min 5 s", null, "Claude Code is working on the ticket"],
    ]);
    // The slow one's start and end share an id; the quick one, shown once, has none.
    expect(heard.map((e) => e.call)).toEqual([undefined, "c1", "c1"]);
  });

  it("tells two commands of the same name apart when they run at once and end out of order", () => {
    const s = stream();
    s.translator.push(lines(call("a", "Bash", { command: "npm test -- a", description: "run the tests" })));
    s.translator.push(lines(call("b", "Bash", { command: "npm test -- b", description: "run the tests" })));
    s.advance(SLOW_COMMAND_MS);
    s.translator.push(lines(answer("b", "ok", { error: false })));
    s.translator.push(lines(answer("a", "Exit code 1\nFAIL a", { error: true })));
    s.translator.push(lines(call("c", "Bash", { command: "sleep 9" })));
    s.translator.end();
    expect(s.heard().map((e) => [e.title, e.meta, e.call])).toEqual([
      ["Run the tests", "running", "c1"],
      ["Run the tests", "running", "c2"],
      ["Run the tests", "finished in 4.0 s", "c2"],
      ["Run the tests", "failed after 4.0 s", "c1"],
      // Cut off before it was shown: one row, no id.
      ["Ran sleep 9", "did not finish", undefined],
    ]);
  });

  it("says a file Claude Code was not allowed to write was refused, not that an edit failed", () => {
    const s = stream();
    const refusal = "Permission to use Write has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using other tools.";
    s.translator.push(
      lines(
        call("w", "Write", { file_path: `${CWD}/__tests__/utils/lastMessagePreview.test.ts`, content: "test" }),
        answer("w", refusal, { error: true, extra: `Error: ${refusal}` }),
        call("e", "Edit", { file_path: `${CWD}/src/a.ts`, old_string: "x", new_string: "y" }),
        answer("e", "<tool_use_error>String to replace not found in file.</tool_use_error>", { error: true }),
        call("b", "Bash", { command: "rm -rf build" }),
        answer("b", "Permission to use Bash with command rm -rf build has been denied.", { error: true }),
        call("r", "Read", { file_path: `${CWD}/.env` }),
        answer("r", "Claude requested permissions to read from /work/.env, but you haven't granted it yet.", { error: true }),
      ),
    );
    const heard = s.heard();
    expect(heard.map((e) => [e.kind, e.title, e.meta, e.bad])).toEqual([
      ["edit", "Could not write __tests__/utils/lastMessagePreview.test.ts", "not allowed", true],
      ["edit", "Could not edit src/a.ts", "failed", true],
      ["run", "Ran rm -rf build", "not allowed", true],
      ["read", "Could not read .env", "not allowed", true],
    ]);
    // A refused command shows the command, not Claude Code's words about the refusal.
    expect(heard[2]!.code).toBe("$ rm -rf build");
    // However long the command Claude Code repeats in its refusal.
    const long = `node -e "${"x".repeat(1_000)}"`;
    const t = stream();
    t.translator.push(lines(call("l", "Bash", { command: long }), answer("l", `Permission to use Bash with command ${long} has been denied.`, { error: true })));
    expect(t.heard().map((e) => [e.meta, e.bad])).toEqual([["not allowed", true]]);
  });

  it("says a command did not finish when Claude Code ends before it does", () => {
    const s = stream();
    s.translator.push(lines(call("c", "Bash", { command: "npm run build" })));
    s.translator.end();
    expect(s.heard().map((e) => [e.title, e.meta])).toEqual([["Ran npm run build", "did not finish"]]);
    // Nothing more is read once it has ended, and no timer is left to fire.
    s.translator.push(lines(say("late")));
    s.advance(60_000);
    expect(s.heard()).toHaveLength(1);
  });

  it("shows a command that only searches as a search, and finding nothing as no failure", () => {
    const s = stream();
    s.translator.push(
      lines(
        call("a", "Bash", { command: "cd src && rg -l notificationService", description: "find the imports" }),
        answer("a", "src/a.ts\nsrc/b.ts\nsrc/c.ts", { error: false }),
        call("b", "Bash", { command: "grep -rn oldName src" }),
        answer("b", "Exit code 1", { error: true }),
        call("c", "Bash", { command: "cat package.json" }),
        answer("c", '{"name": "secret-ish"}', { error: false }),
      ),
    );
    const heard = s.heard();
    expect(heard.map((e) => [e.kind, e.title, e.meta, e.bad ?? false])).toEqual([
      ["search", "Find the imports", "3 results", false],
      ["search", "Searched with grep -rn oldName src", "nothing found", false],
      ["read", "Looked at cat package.json", "0.0 s", false],
    ]);
    expect(heard[2]!.code).toBeUndefined();
    expect(s.printed.join("\n")).not.toContain("secret-ish");
  });

  it("tells reads, searches and other commands apart by the program they start with", () => {
    expect(commandKind("rg foo")).toBe("search");
    expect(commandKind("cd app && FOO=1 grep -r x .")).toBe("search");
    expect(commandKind("git grep needle")).toBe("search");
    expect(commandKind("git status")).toBe("read");
    expect(commandKind("sed -n 1,20p src/a.ts")).toBe("read");
    expect(commandKind("/bin/ls -la")).toBe("read");
    expect(commandKind("sed -i s/a/b/ src/a.ts")).toBe("run");
    expect(commandKind("npm test")).toBe("run");
    expect(commandKind("")).toBe("run");
  });

  it("keeps a checklist written with TodoWrite too, where Claude Code has that tool", () => {
    const s = stream();
    s.translator.push(
      lines(
        call("p", "TodoWrite", {
          todos: [
            { content: "Read the ticket", status: "completed", activeForm: "Reading the ticket" },
            { content: "Fix the bug", status: "in_progress", activeForm: "Fixing the bug" },
            { content: "", status: "pending" },
          ],
        }),
      ),
    );
    expect(s.heard()[0]).toMatchObject({
      kind: "plan",
      title: "Made a checklist of 2 steps",
      items: [
        { text: "Read the ticket", status: "done" },
        { text: "Fix the bug", status: "active" },
      ],
      doing: "Fixing the bug",
    });
  });

  it("names searches, helpers, MCP calls and other tools, and leaves out a tool lookup", () => {
    const s = stream();
    s.translator.push(
      lines(
        call("g", "Grep", { pattern: "useNotifications", path: `${CWD}/src` }),
        answer("g", "Found 4 files\nsrc/a.ts"),
        call("l", "Glob", { pattern: "**/*.test.ts" }),
        answer("l", "No files found"),
        call("h", "Task", { description: "check the other service", prompt: "..." }),
        call("m", "mcp__figma__get_screenshot", { nodeId: "1:2" }),
        answer("m", "an image"),
        answer("h", "done"),
        call("t", "ToolSearch", { query: "select:Monitor" }),
        answer("t", "..."),
        call("x", "Monitor", {}),
        answer("x", "refused", { error: true }),
      ),
    );
    expect(s.heard().map((e) => [e.kind, e.title, e.meta ?? ""])).toEqual([
      ["search", "Searched for “useNotifications” in src", "4 files"],
      ["search", "Looked for files named **/*.test.ts", "nothing found"],
      ["run", "Handed check the other service to a helper agent", ""],
      ["read", "Asked figma: get_screenshot", ""],
      ["run", "Used Monitor", "failed"],
    ]);
  });

  it("counts an edit's lines from Claude Code's patch, or from what was replaced", () => {
    expect(counts("Edit", {}, { structuredPatch: [{ lines: ["-a", "+b", "+c", " d"] }] })).toEqual({ add: 2, del: 1 });
    expect(counts("Write", { content: "a\nb\nc\n" }, { type: "create", structuredPatch: [] })).toEqual({ add: 3, del: 0 });
    // Over a file that was there, without a patch: what it held is not known.
    expect(counts("Write", { content: "a\nb" })).toEqual({ add: 2 });
    expect(counts("Edit", { old_string: "a\nb\nc", new_string: "a\nB\nc" })).toEqual({ add: 1, del: 1 });
    expect(
      counts("MultiEdit", { edits: [{ old_string: "x", new_string: "y\nz" }, { old_string: "q", new_string: "" }] }),
    ).toEqual({ add: 2, del: 2 });
    expect(counts("NotebookEdit", {})).toEqual({});
  });

  it("says how much a search found and how long a step took in a few words", () => {
    expect(found("Found 1 file\na.ts")).toBe("1 file");
    expect(found("Found 12 matches")).toBe("12 matches");
    expect(found("No matches found")).toBe("nothing found");
    expect(found("")).toBe("nothing found");
    expect(found("a\n\nb\n")).toBe("2 results");
    expect(duration(420)).toBe("0.4 s");
    expect(duration(42_000)).toBe("42 s");
    expect(duration(120_000)).toBe("2 min");
    expect(duration(3_780_000)).toBe("1 h 3 min");
  });
});

describe("the transcript", () => {
  const log = () => {
    const kept = new RunLog(() => 0, () => {});
    kept.addSecret(SECRET);
    return kept;
  };

  it("keeps the stream as printed, line by line, without the run's credentials", () => {
    const transcript = new Transcript();
    transcript.push(Buffer.from('{"a":1}\n{"token":"'));
    transcript.push(Buffer.from(`${SECRET}"}\n`));
    expect(transcript.bytes).toBeGreaterThan(0);
    expect(transcript.text(log())).toBe('{"a":1}\n{"token":"[redacted]"}\n');
  });

  it("leaves out what is past its limit, and says so", () => {
    const transcript = new Transcript(20);
    transcript.push(Buffer.from('{"n":1}\n{"n":2}\n{"n'));
    transcript.push(Buffer.from('":3}\n'));
    const text = transcript.text(log()).trim().split("\n");
    expect(text.slice(0, 2)).toEqual(['{"n":1}', '{"n":2}']);
    expect(JSON.parse(text[2]!)).toMatchObject({ type: "autopilot" });
    expect(text).toHaveLength(3);
  });

  it("is uploaded to the address the control function signs just then, and the screen is told", async () => {
    const transcript = new Transcript();
    transcript.push(Buffer.from(`{"said":"${SECRET}"}\n`));
    const steps: string[] = [];
    const puts: { url: string; type: string; body: string }[] = [];
    const put: Put = async (url, init) => {
      steps.push("put");
      puts.push({ url, type: init.headers["content-type"]!, body: init.body.toString("utf8") });
      return { ok: true, status: 200 };
    };
    const ears = listen();
    const outcome = await saveTranscript({
      transcript,
      control: {
        uploadUrl: async () => {
          steps.push("signed");
          return { url: "https://bucket.s3.us-east-1.amazonaws.com/transcripts/0123456789ab.jsonl?X-Amz-Signature=abc", contentType: "application/x-ndjson" };
        },
      },
      log: ears.log,
      events: ears.events,
      timeoutMs: 1_000,
      put,
    });
    expect(outcome).toMatchObject({ saved: true });
    expect(steps).toEqual(["signed", "put"]);
    expect(puts[0]).toMatchObject({ type: "application/x-ndjson", body: '{"said":"[redacted]"}\n' });
    expect(ears.heard()).toMatchObject([{ kind: "run", title: TRANSCRIPT_SAVED, meta: "1 KB" }]);
  });

  it("is not saved, and nothing breaks, when there is nothing, no address, or S3 says no", async () => {
    const ears = listen();
    const full = new Transcript();
    full.push(Buffer.from("{}\n"));
    const base = { log: ears.log, events: ears.events, timeoutMs: 1_000 };
    expect(await saveTranscript({ ...base, transcript: new Transcript(), control: { uploadUrl: async () => null } })).toMatchObject({ saved: false });
    expect(await saveTranscript({ ...base, transcript: full, control: {} })).toMatchObject({ saved: false });
    expect(await saveTranscript({ ...base, transcript: full, control: { uploadUrl: async () => null } })).toMatchObject({ saved: false });
    const refused: Put = async () => ({ ok: false, status: 403 });
    const upload = { uploadUrl: async () => ({ url: "https://b.s3.amazonaws.com/k", contentType: "application/x-ndjson" }) };
    expect(await saveTranscript({ ...base, transcript: full, control: upload, put: refused })).toEqual({ saved: false, reason: "S3 answered 403" });
    const broken: Put = async () => {
      throw new Error("socket hang up");
    };
    expect(await saveTranscript({ ...base, transcript: full, control: upload, put: broken })).toEqual({ saved: false, reason: "socket hang up" });
    expect(ears.heard()).toEqual([]);
  });
});

describe("a session's stream", () => {
  it("says which of the repository's skills Claude Code uses, and when one fails", () => {
    const s = stream();
    s.translator.push(
      lines(
        call("k1", "Skill", { skill: "team-task" }),
        answer("k1", "Launching skill: team-task"),
        call("k2", "Skill", { command: "/web-review --strict" }),
        answer("k2", "Unknown skill", { error: true }),
        call("k3", "Skill", { skill: "../../etc" }),
        answer("k3", "ok"),
      ),
    );
    s.translator.end();
    expect(s.heard().map((e) => [e.kind, e.title, e.skill ?? "", e.bad ?? false])).toEqual([
      ["run", "Using the team-task skill", "team-task", false],
      ["run", "Using the web-review skill", "web-review", false],
      ["run", "Could not use the web-review skill", "web-review", true],
      ["run", "Using a skill", "", false],
    ]);
  });

  it("leaves out the session's own tools, which say what they do themselves", () => {
    const s = stream();
    s.translator.push(
      lines(
        call("q1", "ToolSearch", { query: "select:mcp__autopilot__ask" }),
        answer("q1", "found"),
        call("a1", "mcp__autopilot__ask", { questions: [] }),
        answer("a1", "octo-cat answered"),
        call("p1", "mcp__autopilot__plan", { summary: "s", steps: ["a"] }),
        answer("p1", "approved", { error: true }),
      ),
    );
    s.translator.end();
    expect(s.heard().filter((e) => e.title.includes("autopilot"))).toEqual([]);
  });

  it("says when the result is in, once, even when the result line is too long to read", () => {
    let results = 0;
    const s = stream({ onResult: () => (results += 1) });
    s.translator.push(lines(say("Working.")));
    expect(results).toBe(0);
    const huge = { type: "result", subtype: "success", is_error: false, result: "x".repeat(3_000_000), structured_output: {} };
    const text = Buffer.from(`${JSON.stringify(huge)}\n`);
    // Handed on in small pieces, as a pipe does.
    for (let at = 0; at < text.length; at += 65_536) s.translator.push(text.subarray(at, at + 65_536));
    expect(results).toBe(1);
    s.translator.push(lines({ type: "result", subtype: "success", is_error: false }));
    expect(results).toBe(1);
  });
});

describe("runClaude with a streamed run", () => {
  it("in a session, sends the prompt as the first line, keeps standard input open, and closes it at the result", async () => {
    const ears = listen();
    const report = { outcome: "done", summary: "Did it.", checks: "none" };
    const output = lines(say("Working."), { type: "result", subtype: "success", is_error: false, structured_output: report });
    const said: string[] = [];
    let closed = 0;
    const steps: string[] = [];
    const exec: Exec = async (_command, args, options) => {
      steps.push(`args ${args.slice(0, 3).join(" ")}`);
      expect(options.keepInput).toBe(true);
      said.push(String(options.input));
      options.onStart?.({
        write: (text) => (said.push(text), true),
        end: () => void (closed += 1),
        pause: () => undefined,
        resume: () => undefined,
      });
      options.onStdout?.(output);
      return { code: 0, signal: null, stdout: output.toString("utf8"), raw: output, stderr: "", timedOut: false, truncated: false };
    };
    const session = {
      started: () => void steps.push("started"),
      ended: () => void steps.push("ended"),
    };
    const outcome = await runClaude(exec, {
      command: ["claude"],
      cwd: CWD,
      env: {},
      prompt: "Work on ENG-42.",
      timeoutMs: 60_000,
      log: ears.log,
      events: ears.events,
      session,
    });
    expect(outcome).toEqual({ ok: true, report: { ...report, questions: [] } });
    expect(said).toEqual(['{"type":"user","message":{"role":"user","content":"Work on ENG-42."}}\n']);
    expect(steps).toEqual(["args -p --input-format stream-json", "started", "ended"]);
    expect(closed).toBe(1);
  });


  it("shows each step while Claude Code works, keeps the transcript, and still reads the result", async () => {
    const ears = listen();
    const transcript = new Transcript();
    const report = { outcome: "done", summary: "Did it.", checks: "none" };
    const output = lines(
      call("r", "Read", { file_path: `${CWD}/README.md` }),
      answer("r", "# readme"),
      { type: "result", subtype: "success", is_error: false, num_turns: 2, result: "Done.", structured_output: report },
    );
    const seen: string[] = [];
    const exec: Exec = async (_command, args, options) => {
      seen.push(...args);
      // Handed on in two pieces, as a pipe does.
      options.onStdout?.(output.subarray(0, 40));
      options.onStdout?.(output.subarray(40));
      return { code: 0, signal: null, stdout: output.toString("utf8"), raw: output, stderr: "", timedOut: false, truncated: false };
    };
    const outcome = await runClaude(exec, {
      command: ["claude"],
      cwd: CWD,
      env: {},
      prompt: "work",
      timeoutMs: 60_000,
      log: ears.log,
      events: ears.events,
      transcript,
    });
    expect(outcome).toEqual({ ok: true, report: { ...report, questions: [] } });
    expect(seen).toEqual(expect.arrayContaining(["--output-format", "stream-json", "--verbose"]));
    expect(ears.heard().map((e) => e.title)).toEqual(["Read README.md"]);
    expect(transcript.text(ears.log)).toBe(output.toString("utf8"));
  });

  it("keeps the end of the output as the transcript when the output was not handed on as it came", async () => {
    const ears = listen();
    const transcript = new Transcript();
    const output = Buffer.from(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { outcome: "done", summary: "s", checks: "c" } })}\n`);
    const exec: Exec = async () => ({ code: 0, signal: null, stdout: output.toString("utf8"), raw: output, stderr: "", timedOut: false, truncated: false });
    await runClaude(exec, { command: ["claude"], cwd: CWD, env: {}, prompt: "p", timeoutMs: 1_000, log: ears.log, transcript });
    expect(transcript.text(ears.log)).toBe(output.toString("utf8"));
  });
});

describe("the coding prompt", () => {
  it("asks for the checklist in the form the stream is read in", () => {
    expect(CHECKLIST_RULE).toContain('"- [ ]"');
    expect(CHECKLIST_RULE).toContain('"- [x]"');
  });
});
