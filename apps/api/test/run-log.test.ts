import { describe, expect, it } from "vitest";
import { LOG_LIMITS, type LogLine, type RunEvent } from "@autopilot/core";
import type { WorkflowStep } from "@autopilot/connectors/github-actions";
import { bashCalls, joinedEvents, pairCalls } from "../src/web/ops/agent-log";
import { parseLogLine, splitJobLog } from "../src/web/ops/job-log";
import { KeyGuard, RAW_LINE_CHARS, cleanLine, eachLine, fitSteps, lineBytes } from "../src/web/ops/log-lines";
import { Sized } from "../src/web/ops/memory";
import { TRANSCRIPT_READ_BYTES, transcriptReader } from "../src/web/ops/transcripts";
import { checkedKey } from "./world";

/**
 * A run's log, piece by piece: how a GitHub job's log is read and split into its steps, how
 * each line is cleaned and cut, how an answer is kept small, and how an agent worker's
 * commands find their output in its transcript. The endpoint itself is in ops.test.ts.
 */

const ESC = "\u001b";

/** A step as GitHub's jobs API gives it. Its times are to the second, the fraction dropped. */
const step = (number: number, name: string, startedAt: string | null, completedAt: string | null, conclusion: string | null = "success"): WorkflowStep => ({
  name,
  number,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  startedAt: startedAt && `2026-12-05T10:00:${startedAt}Z`,
  completedAt: completedAt && `2026-12-05T10:00:${completedAt}Z`,
});

/** A line as GitHub writes it: the time to the tenth of a microsecond, then the text. */
const at = (time: string, text: string) => `2026-12-05T10:00:${time}00000Z ${text}`;

/**
 * A failed job's log in GitHub's shapes: a byte-order mark, CR LF line ends, groups, colour
 * codes, steps that begin in the second the one before them ends, a skipped step, a post step
 * and the runner's last step.
 */
const STEPS = [
  step(1, "Set up job", "00", "01"),
  step(2, "Run actions/checkout@v4", "01", "02"),
  step(3, "Install", "02", "05"),
  step(4, "Run tests", "05", "09", "failure"),
  step(5, "Upload coverage", null, null, "skipped"),
  step(8, "Post Run actions/checkout@v4", "09", "09"),
  step(9, "Complete job", "09", "10"),
];
const LOG =
  "\uFEFF" +
  [
    at("00.10", "Current runner version: '2.338.2'"),
    at("00.20", "##[group]Runner Image"),
    at("00.30", "  Image: ubuntu-24.04"),
    at("00.40", "##[endgroup]"),
    // In the second checkout begins, but no line of checkout's: still the set-up's.
    at("01.10", "Complete job name: test"),
    at("01.20", "##[group]Run actions/checkout@v4"),
    at("01.30", "with:"),
    at("01.40", "##[endgroup]"),
    // In the second the install begins, but checkout's own.
    at("02.50", "[command]/usr/bin/git log -1 --format=%H"),
    at("02.60", "##[group]Run npm ci"),
    at("02.70", `${ESC}[36;1mnpm ci${ESC}[0m`),
    at("02.80", "##[endgroup]"),
    at("04.00", "added 1339 packages in 21s"),
    at("05.10", "##[group]Run npm test"),
    at("05.20", `${ESC}[36;1mnpm test${ESC}[0m`),
    at("05.30", "##[endgroup]"),
    at("06.00", `${ESC}[31mFAIL${ESC}[39m src/app.test.tsx > shows the title`),
    // A token that colour codes split: the masking finds it in the plain text.
    at("06.10", `token ghp_${ESC}[1mabcdefghijklmnopqrstuvwxyz0123${ESC}[22m leaked`),
    // A progress bar's codes, which a page cannot show.
    at("06.20", `${ESC}[2K${ESC}[1Gprogress${ESC}]0;title${"\u0007"}`),
    at("08.90", "##[error]Process completed with exit code 1."),
    at("09.10", "Post job cleanup."),
    at("09.20", "[command]/usr/bin/git version"),
    at("09.80", "Cleaning up orphan processes"),
  ].join("\r\n") +
  "\r\n";

async function* pieces(text: string, size: number) {
  for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size);
}

const texts = (lines: readonly LogLine[]) => lines.map((line) => (line.mark ? `${line.mark}:${line.text}` : line.text));

describe("a GitHub job's log, split into its steps", () => {
  it("reads a line's time and log command, and drops CR LF's CR and the byte-order mark", () => {
    expect(parseLogLine(`\uFEFF${at("00.10", "Current runner version")}\r`)).toEqual({
      t: Date.parse("2026-12-05T10:00:00.100Z"),
      at: "2026-12-05T10:00:00.100Z",
      text: "Current runner version",
    });
    expect(parseLogLine(at("01.00", "##[group]Run npm test"))).toMatchObject({ mark: "group", text: "Run npm test" });
    expect(parseLogLine(at("01.00", "##[endgroup]"))).toMatchObject({ mark: "endgroup", text: "" });
    expect(parseLogLine(at("01.00", "[command]/usr/bin/git version"))).toMatchObject({ mark: "command", text: "/usr/bin/git version" });
    expect(parseLogLine(at("01.00", "##[warning]Node.js 20 is deprecated"))).toMatchObject({ mark: "warning" });
    // An older runner's section mark has nothing to show.
    expect(parseLogLine(at("01.00", "##[section]Starting: Build"))).toEqual({
      t: Date.parse("2026-12-05T10:00:01.000Z"),
      at: "2026-12-05T10:00:01.000Z",
      text: "Starting: Build",
    });
    expect(parseLogLine("no time here")).toEqual({ t: null, text: "no time here" });
  });

  it("gives each step the lines it wrote, numbered from 1, a shared second to the step whose first line comes", async () => {
    const split = await splitJobLog(pieces(LOG, 13), STEPS);
    const byNumber = Object.fromEntries(split.map((one) => [one.number, texts(one.lines)]));
    expect(split.map((one) => one.number)).toEqual([1, 2, 3, 4, 8, 9]);
    expect(byNumber[1]).toEqual([
      "Current runner version: '2.338.2'",
      "group:Runner Image",
      "  Image: ubuntu-24.04",
      "endgroup:",
      "Complete job name: test",
    ]);
    expect(byNumber[2]).toEqual(["group:Run actions/checkout@v4", "with:", "endgroup:", "command:/usr/bin/git log -1 --format=%H"]);
    expect(byNumber[3]).toEqual(["group:Run npm ci", `${ESC}[36;1mnpm ci${ESC}[0m`, "endgroup:", "added 1339 packages in 21s"]);
    expect(byNumber[4]).toEqual([
      "group:Run npm test",
      `${ESC}[36;1mnpm test${ESC}[0m`,
      "endgroup:",
      `${ESC}[31mFAIL${ESC}[39m src/app.test.tsx > shows the title`,
      // Found in the plain text, so the line loses its colour.
      "token [redacted] leaked",
      // Colour only: the rest of the codes go.
      "progress",
      "error:Process completed with exit code 1.",
    ]);
    expect(byNumber[8]).toEqual(["Post job cleanup.", "command:/usr/bin/git version"]);
    expect(byNumber[9]).toEqual(["Cleaning up orphan processes"]);
    const tests = split.find((one) => one.number === 4)!;
    expect(tests.lines.map((line) => line.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(tests.lines[3]!.at).toBe("2026-12-05T10:00:06.000Z");
    expect(split.reduce((sum, one) => sum + one.total, 0)).toBe(LOG.split("\r\n").length - 1);
  });

  it("splits the same however the log comes in pieces", async () => {
    const whole = await splitJobLog(pieces(LOG, LOG.length), STEPS);
    for (const size of [1, 2, 64, 4096]) expect(await splitJobLog(pieces(LOG, size), STEPS)).toEqual(whole);
  });

  it("keeps a step's last lines, counting every line, and cuts a long line to what a page shows", async () => {
    const long = "x".repeat(5_000);
    const lines = Array.from({ length: 2_500 }, (_, i) => at("01.50", i === 2_499 ? long : `line ${i + 1}`));
    const split = await splitJobLog(
      pieces([at("00.10", "Set up"), at("01.10", "##[group]Run make"), ...lines].join("\n"), 1_000),
      [step(1, "Set up job", "00", "01"), step(2, "Build", "01", "02", "failure")],
    );
    const build = split[1]!;
    expect(build.total).toBe(2_501);
    expect(build.lines).toHaveLength(LOG_LIMITS.stepLines);
    // Lines left out keep their numbers.
    expect(build.lines[0]).toMatchObject({ n: 502, text: "line 501" });
    const last = build.lines[build.lines.length - 1]!;
    expect(last.n).toBe(2_501);
    expect(last.text).toHaveLength(LOG_LIMITS.lineChars);
    expect(last.text.endsWith("…")).toBe(true);
  });

  it("hides the lines of a private key printed over many lines, its numbers kept", async () => {
    const key = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "QyNTUxOQAAACDkeymaterialkeymaterialkeymaterialkeymaterial0000000000",
      "-----END OPENSSH PRIVATE KEY-----",
    ];
    const split = await splitJobLog(
      pieces([at("00.10", "##[group]Run cat key"), ...key.map((line) => at("00.20", line)), at("00.30", "done")].join("\n"), 50),
      [step(1, "Show it", "00", "01")],
    );
    expect(texts(split[0]!.lines)).toEqual(["group:Run cat key", "[redacted]", "[redacted]", "[redacted]", "[redacted]", "done"]);
    expect(split[0]!.lines.map((line) => line.n)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("gives a job's steps that ran and nothing to a log without them", async () => {
    expect(await splitJobLog(pieces(LOG, 100), [])).toEqual([]);
    const running = await splitJobLog(pieces(LOG, 100), [step(1, "Set up job", "00", "01"), step(2, "Run actions/checkout@v4", "01", null, null)]);
    // The step still running takes the rest.
    expect(running.map((one) => one.total)).toEqual([5, 18]);
  });
});

describe("a log's lines", () => {
  it("cleans a line whole, keeps its colour, and cuts it to the visible characters a page shows", () => {
    expect(cleanLine(`${ESC}[32mok${ESC}[0m`)).toBe(`${ESC}[32mok${ESC}[0m`);
    expect(cleanLine(`${ESC}[1mlin_api_${ESC}[0mabcdefghijklmnopqrstuvwxyz`)).toBe("[redacted]");
    const cut = cleanLine(`${ESC}[33m${"y".repeat(3_000)}${ESC}[0m`);
    expect(cut.startsWith(`${ESC}[33m`)).toBe(true);
    expect(cut.replace(/\u001b\[[0-9;]*m/g, "")).toHaveLength(LOG_LIMITS.lineChars);
  });

  it("knows a private key's lines in order, to its end or to the first line that cannot be one", () => {
    const keys = new KeyGuard();
    const seen = ["before", "-----BEGIN RSA PRIVATE KEY-----", "Proc-Type: 4,ENCRYPTED", "", "MIIEowIBAAKCAQEA", "-----END RSA PRIVATE KEY-----", "after"].map(
      (line) => keys.hides(line),
    );
    expect(seen).toEqual([false, true, true, true, true, true, false]);
    const cutShort = new KeyGuard();
    expect(["-----BEGIN EC PRIVATE KEY-----", "MHcCAQEEIA", "npm ERR! not a key line"].map((line) => cutShort.hides(line))).toEqual([
      true,
      true,
      false,
    ]);
    // Begun and ended on one line, as JSON writes one: the masking cleans it.
    expect(new KeyGuard().hides('"-----BEGIN PRIVATE KEY-----\\nMIIE\\n-----END PRIVATE KEY-----"')).toBe(false);
  });

  it("reads lines from pieces that break anywhere, and cuts one too long to hold", async () => {
    const got: string[] = [];
    await eachLine(pieces(`a\nbc\n${"z".repeat(RAW_LINE_CHARS + 10)}\nd`, 3), (line) => got.push(line));
    expect(got.map((line) => line.length)).toEqual([1, 2, RAW_LINE_CHARS, 1]);
  });

  it("keeps an answer within its bytes, every step the same number of its last lines, the failed step the most", () => {
    const lines = (count: number, chars: number) => Array.from({ length: count }, (_, i): LogLine => ({ n: i + 1, text: "w".repeat(chars) }));
    const weight = (kept: readonly LogLine[]) => kept.reduce((size, line) => size + lineBytes(line), 0);
    const steps = [
      { lines: lines(300, 1_000), total: 300, failed: false },
      { lines: lines(300, 10), total: 300, failed: true },
      { lines: lines(5, 10), total: 5, failed: false },
    ];
    const budget = 100_000;
    const fitted = fitSteps(steps, budget);
    const kept = fitted.map((one) => one.lines.length);
    const total = fitted.reduce((sum, one) => sum + weight(one.lines), 0);
    expect(total).toBeLessThanOrEqual(budget);
    // The short step is whole; the failed one keeps more than the other, and took all the room left.
    expect(kept[2]).toBe(5);
    expect(kept[1]!).toBeGreaterThan(kept[0]!);
    expect(total + lineBytes(steps[1]!.lines[300 - kept[1]! - 1]!)).toBeGreaterThan(budget);
    expect(fitted.map((one) => one.cut)).toEqual([300 - kept[0]!, 300 - kept[1]!, 0]);
    // The last lines are the ones kept.
    expect(fitted[1]!.lines[fitted[1]!.lines.length - 1]!.n).toBe(300);
    // All of it, when it fits.
    expect(fitSteps(steps).map((one) => one.cut)).toEqual([0, 0, 0]);
  });

  it("keeps finished logs up to a size, the oldest going first", () => {
    const store = new Sized<string>(10);
    store.set("a", "a", 4);
    store.set("b", "b", 4);
    store.set("c", "c", 4);
    expect([store.get("a"), store.get("b"), store.get("c")]).toEqual([undefined, "b", "c"]);
    store.set("huge", "h", 11);
    expect(store.get("huge")).toBeUndefined();
  });
});

describe("an agent worker's commands and their output", () => {
  const event = (seq: number, change: Partial<RunEvent>): RunEvent => ({
    v: 1,
    seq,
    ts: `2026-12-05T10:00:${String(seq).padStart(2, "0")}.000Z`,
    runId: "0123456789ab",
    phase: 3,
    kind: "run",
    title: "Ran npm test",
    doing: "",
    ...change,
  });

  it("joins a slow command's start and end, as the live run page does", () => {
    const shown = joinedEvents([
      event(1, { meta: "running", code: "$ npm test", call: "c1" }),
      event(2, { kind: "edit", title: "Edited src/a.ts", meta: "+1" }),
      event(3, { meta: "failed after 2 min", bad: true, code: "$ npm test\nFAIL", call: "c1" }),
    ]);
    expect(shown.map((one) => [one.seq, one.meta, one.code])).toEqual([
      [1, "failed after 2 min", "$ npm test\nFAIL"],
      [2, "+1", undefined],
    ]);
  });

  it("reads a transcript's Bash commands with their results, and matches each to its event", () => {
    const transcript = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test", description: "run the tests again" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "second" }] }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "first" }] } }),
      "not json",
    ].join("\n");
    const calls = bashCalls(transcript);
    expect(calls).toEqual([
      { command: "npm test", first: "npm test", title: "Ran npm test", output: "first" },
      { command: "npm test", first: "npm test", title: "Run the tests again", output: "second" },
    ]);
    // The same command twice: in order. One whose code lost its start goes by its title.
    const one = event(1, { code: "$ npm test" });
    const two = event(2, { title: "Run the tests again", code: "…test\nFAIL" });
    const paired = pairCalls([one, two], calls);
    expect(paired.get(one)?.output).toBe("first");
    expect(paired.get(two)?.output).toBe("second");
  });

  it("never takes a transcript call for a command the worker ran itself", () => {
    const transcript = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] },
    });
    const calls = bashCalls(transcript);
    // Autopilot's own run of the suite comes first, with the same command: Claude Code's call
    // is the later event's, not the worker's.
    const ours = event(1, { title: "Ran the full test suite", code: "$ npm test\nTests: 4 failed", worker: true });
    const claudes = event(2, { code: "$ npm test" });
    const paired = pairCalls([ours, claudes], calls);
    expect(paired.has(ours)).toBe(false);
    expect(paired.get(claudes)?.command).toBe("npm test");
  });
});

describe("a run's transcript, read for its log", () => {
  const objects = { downloadUrl: async (key: string, seconds: number) => `https://bucket.example.com/${checkedKey(key)}?expires=${seconds}` };
  const reader = (answer: () => Response) => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string) => {
      asked.push(url);
      return answer();
    }) as unknown as typeof fetch;
    return { asked, read: transcriptReader(objects, fetchImpl).read };
  };

  it("reads it through an address signed for it alone, for a minute", async () => {
    const { asked, read } = reader(() => new Response("{}\n"));
    expect(await read("0123456789ab")).toBe("{}\n");
    expect(asked).toEqual(["https://bucket.example.com/transcripts/0123456789ab.jsonl?expires=60"]);
  });

  it("says there is none when S3 has none, and fails when S3 fails or it is larger than a worker keeps", async () => {
    // S3 answers 403 for a key that is not there to a reader that may not list the bucket.
    expect(await reader(() => new Response("", { status: 404 })).read("0123456789ab")).toBeNull();
    expect(await reader(() => new Response("", { status: 403 })).read("0123456789ab")).toBeNull();
    await expect(reader(() => new Response("", { status: 500 })).read("0123456789ab")).rejects.toThrow(/500/);
    const huge = () => new Response("x", { headers: { "content-length": String(TRANSCRIPT_READ_BYTES + 1) } });
    await expect(reader(huge).read("0123456789ab")).rejects.toThrow(/larger/);
  });
});
