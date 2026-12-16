import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexCostUsd, parseRunEventLine, type RunEvent } from "@autopilot/core";
import { runCodex } from "../src/codex";
import { CodexStream, headerModel } from "../src/codex-output";
import { modelOfContext } from "../src/codex-session";
import { RunEvents } from "../src/emit";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";
import { UsageTally } from "../src/usage";

/**
 * What a Codex call used (codex-output.ts, codex.ts): read from `codex exec --json`'s events,
 * whatever else it prints, and the review still reads its answer in every case.
 */

/** Codex, played by a script: it prints what script.json says, writes the answer file, and exits. */
const FAKE_CODEX = String.raw`
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const plan = JSON.parse(readFileSync(path.join(here, "script.json"), "utf8"));
for await (const _ of process.stdin) {}
const args = process.argv.slice(2);
writeFileSync(path.join(here, "args.json"), JSON.stringify(args));
if (plan.session) {
  // Codex's session file, as it writes one without --ephemeral: under $HOME, named by its id.
  const dir = path.join(process.env.HOME, ".codex", "sessions", "2026", "12", "13");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "rollout-2026-12-13T06-50-00-" + plan.session.id + ".jsonl");
  if (plan.session.link) symlinkSync(path.join(here, "script.json"), file);
  else writeFileSync(file, plan.session.lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
}
if (plan.stderr) process.stderr.write(plan.stderr);
for (const line of plan.lines ?? []) process.stdout.write(typeof line === "string" ? line + "\n" : JSON.stringify(line) + "\n");
if (plan.filler) {
  const big = JSON.stringify({ type: "item.completed", item: { id: "x", type: "command_execution", aggregated_output: "y".repeat(10_000) } });
  for (let i = 0; i < plan.filler; i++) process.stdout.write(big + "\n");
}
for (const line of plan.after ?? []) process.stdout.write(JSON.stringify(line) + "\n");
if (plan.file !== undefined) writeFileSync(args[args.indexOf("--output-last-message") + 1], plan.file);
// Not process.exit: standard output to a pipe is written later, and would be cut.
process.exitCode = plan.code ?? 0;
`;

const ANSWER = "The change is sound.\nVerdict: approve\n";
const usage = (input: number, cached: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  output_tokens: output,
  reasoning_output_tokens: 0,
});
const THREAD = { type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" };
const TURN = { type: "turn.started" };
const MESSAGE = (text: string) => ({ type: "item.completed", item: { id: "item_3", type: "agent_message", text } });
const DONE = (input: number, cached: number, output: number) => ({ type: "turn.completed", usage: usage(input, cached, output) });

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-codex-usage-")));
  writeFileSync(path.join(root, "fake-codex.mjs"), FAKE_CODEX);
  mkdirSync(path.join(root, "review"));
  mkdirSync(path.join(root, "home"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function call(script: Record<string, unknown>, options: { model?: string; effort?: string } = {}) {
  writeFileSync(path.join(root, "script.json"), JSON.stringify(script));
  const printed: string[] = [];
  const log = new RunLog(Date.now, () => undefined);
  const events = new RunEvents("0123456789ab", log, (line) => printed.push(line));
  const tally = new UsageTally(events);
  const review = await runCodex(exec, {
    command: [process.execPath, path.join(root, "fake-codex.mjs")],
    apiKey: "sk-test",
    cwd: path.join(root, "review"),
    home: path.join(root, "home"),
    path: process.env.PATH ?? "",
    prompt: "Review this.",
    timeoutMs: 30_000,
    log,
    usage: { tally, step: "code_review" },
    ...options,
  });
  const heard = printed.map((line) => parseRunEventLine(line)).filter((event): event is RunEvent => event !== null);
  return { review, used: tally.all(), heard };
}

describe("Codex's use, read from its --json events", () => {
  it("records one turn, priced at list prices, with the model it was given, and says it on the run's events", async () => {
    const { review, used, heard } = await call(
      { lines: [THREAD, TURN, MESSAGE("thinking"), DONE(24_763, 24_448, 122)], file: ANSWER },
      { model: "gpt-5.6-sol", effort: "medium" },
    );
    expect(review).toEqual({ ran: true, text: ANSWER.trim() });
    const tokens = { input: 315, output: 122, cacheRead: 24_448, cacheWrite: 0 };
    expect(used).toEqual([
      { company: "openai", step: "code_review", model: "gpt-5.6-sol", effort: "medium", costUsd: codexCostUsd("gpt-5.6-sol", tokens), tokens, turns: 1, ms: expect.any(Number) },
    ]);
    expect(used[0]!.costUsd).toBeCloseTo((315 * 5 + 24_448 * 0.5 + 122 * 30) / 1e6, 10);
    expect(heard.map((event) => [event.title, event.used?.company])).toEqual([["Codex finished reviewing the change", "openai"]]);
  });

  it("reads the input written to the cache, as part of the input", async () => {
    const { used } = await call(
      { lines: [THREAD, { type: "turn.completed", usage: { ...usage(10_000, 6_000, 300), cache_write_input_tokens: 3_000 } }], file: ANSWER },
      { model: "gpt-6.2-sol" },
    );
    const tokens = { input: 1_000, output: 300, cacheRead: 6_000, cacheWrite: 3_000 };
    expect(used[0]).toMatchObject({ tokens, costUsd: codexCostUsd("gpt-6.2-sol", tokens) });
    expect(used[0]!.costUsd).toBeCloseTo((1_000 * 2 + 6_000 * 0.1 + 3_000 * 2.5 + 300 * 10) / 1e6, 10);
  });

  it("adds up several turns, and a failed turn that says what it used", async () => {
    const { used } = await call({
      lines: [THREAD, TURN, DONE(1_000, 400, 50), TURN, DONE(2_000, 1_600, 70), TURN, { type: "turn.failed", error: { message: "x" }, usage: usage(500, 0, 5) }],
      file: ANSWER,
    });
    expect(used[0]).toMatchObject({ tokens: { input: 1_500, output: 125, cacheRead: 2_000, cacheWrite: 0 }, turns: 3, effort: "high" });
  });

  it("records what a review that then failed had used", async () => {
    const { review, used } = await call({
      lines: [THREAD, TURN, { type: "turn.failed", error: { message: "stream error" }, usage: usage(900, 0, 10) }, { type: "error", message: "stream error" }],
      code: 1,
    });
    expect(review.ran).toBe(false);
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ tokens: { input: 900, output: 10, cacheRead: 0, cacheWrite: 0 }, turns: 1 });
  });

  it("records nothing for a call that said nothing of its use, and still reads the answer", async () => {
    const { review, used, heard } = await call({ lines: [THREAD, TURN, { type: "turn.completed" }], file: ANSWER });
    expect(review).toEqual({ ran: true, text: ANSWER.trim() });
    expect(used).toEqual([]);
    expect(heard).toEqual([]);
  });

  it("skips lines that do not parse", async () => {
    const { review, used } = await call({
      lines: ["Reading prompt from stdin...", "{not json", "[1,2]", '"text"', THREAD, DONE(100, 0, 10), "{\"type\":"],
      file: ANSWER,
    });
    expect(review).toEqual({ ran: true, text: ANSWER.trim() });
    expect(used[0]?.tokens).toEqual({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
  });

  it("keeps the end of a very long output, reads every turn as it comes, and takes the last message when the file is empty", async () => {
    const { review, used } = await call({
      lines: [THREAD, TURN, DONE(3_000, 0, 30), TURN],
      filler: 60, // 600 KB of events between them: more than the output kept
      after: [MESSAGE("An early thought."), MESSAGE("All good.\nVerdict: approve"), DONE(4_000, 1_000, 40)],
      file: "",
    });
    expect(review).toEqual({ ran: true, text: "All good.\nVerdict: approve" });
    expect(used[0]).toMatchObject({ tokens: { input: 6_000, output: 70, cacheRead: 1_000, cacheWrite: 0 }, turns: 2 });
  });

  it("never takes the raw events for the answer", async () => {
    const { review } = await call({ lines: [THREAD, TURN, DONE(10, 0, 1)], file: "" });
    expect(review).toEqual({ ran: false, reason: "Codex ran but gave no answer." });
  });

  it("still reads the answer when Codex printed plain output by mistake, and records nothing", async () => {
    const { review, used } = await call({
      stderr: "OpenAI Codex v0.174.0\n--------\nmodel: gpt-5.6-sol\nprovider: openai\nreasoning effort: high\n--------\ntokens used\n24,885\n",
      lines: ["The change is sound.", "Verdict: approve"],
    });
    expect(review).toEqual({ ran: true, text: "The change is sound.\nVerdict: approve" });
    expect(used).toEqual([]);
  });

  it("names the model: as given, else as Codex named it, else not known, priced only when known", async () => {
    const named = { type: "thread.started", thread_id: "t", model: "gpt-5.6-sol" };
    // Given wins over what Codex said.
    expect((await call({ lines: [named, DONE(10, 0, 1)], file: ANSWER }, { model: "gpt-given" })).used[0]?.model).toBe("gpt-given");
    // A JSON event that names it.
    const fromEvent = (await call({ lines: [named, DONE(10, 0, 1)], file: ANSWER })).used[0]!;
    expect(fromEvent.model).toBe("gpt-5.6-sol");
    expect(fromEvent.costUsd).not.toBeNull();
    // The plain header on standard error.
    expect((await call({ stderr: "model: gpt-5.6-sol\nprovider: openai\n", lines: [THREAD, DONE(10, 0, 1)], file: ANSWER })).used[0]?.model).toBe("gpt-5.6-sol");
    // Neither: Codex's default model, whose price is not known.
    const unknown = (await call({ lines: [THREAD, DONE(10, 0, 1)], file: ANSWER })).used[0]!;
    expect(unknown).toMatchObject({ model: null, costUsd: null, tokens: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 } });
    // A model with no price: its tokens kept, its cost not known.
    expect((await call({ lines: [THREAD, DONE(10, 0, 1)], file: ANSWER }, { model: "gpt-unpriced" })).used[0]).toMatchObject({ model: "gpt-unpriced", costUsd: null });
  });

  it("asks Codex for its events", async () => {
    await call({ lines: [], file: ANSWER });
    const { readFileSync } = await import("node:fs");
    expect(JSON.parse(readFileSync(path.join(root, "args.json"), "utf8"))).toContain("--json");
  });
});

describe("the model, from Codex's session file", () => {
  const ID = "01a26e0b-80f1-7560-9c54-1bd7492ab1c1";
  const started = { type: "thread.started", thread_id: ID };
  const META = { timestamp: "2026-12-13T06:50:00Z", type: "session_meta", payload: { id: ID, instructions: "x".repeat(19_000) } };
  const context = (payload: Record<string, unknown>) => ({ timestamp: "2026-12-13T06:50:01Z", type: "turn_context", payload });
  const sessions = () => path.join(root, "home", ".codex", "sessions");
  const left = () => (existsSync(sessions()) ? readdirSync(path.join(sessions(), "2026", "12", "13")) : []);

  it("reads the model from the call's own file, prices it, and removes the file", async () => {
    const { used } = await call({
      lines: [started, DONE(10_000, 8_000, 500)],
      session: { id: ID, lines: [META, context({ model: "gpt-6.2-sol", effort: "high" }), { type: "response_item" }] },
      file: ANSWER,
    });
    expect(used[0]).toMatchObject({ model: "gpt-6.2-sol", costUsd: codexCostUsd("gpt-6.2-sol", { input: 2_000, output: 500, cacheRead: 8_000, cacheWrite: 0 }) });
    expect(left()).toEqual([]);
  });

  it("knows no model when the file is missing, another call's, has no model, or starts with a line too long", async () => {
    const other = "0199a213-81c0-7800-8aa1-bbab2a035a53";
    expect((await call({ lines: [started, DONE(10, 0, 1)], file: ANSWER })).used[0]?.model).toBeNull();
    // Another call's file is never read in its place, nor removed.
    const notMine = await call({ lines: [started, DONE(10, 0, 1)], session: { id: other, lines: [META, context({ model: "gpt-6.2-sol" })] }, file: ANSWER });
    expect(notMine.used[0]?.model).toBeNull();
    expect(left()).toHaveLength(1);
    rmSync(sessions(), { recursive: true });
    expect((await call({ lines: [started, DONE(10, 0, 1)], session: { id: ID, lines: [META, context({ effort: "high" })] }, file: ANSWER })).used[0]?.model).toBeNull();
    const huge = { type: "turn_context", payload: { model: "gpt-6.2-sol", pad: "y".repeat(70_000) } };
    expect((await call({ lines: [started, DONE(10, 0, 1)], session: { id: ID, lines: [huge] }, file: ANSWER })).used[0]?.model).toBeNull();
    expect(left()).toEqual([]);
  });

  it("never follows a link put in the file's place", async () => {
    const { used, review } = await call({ lines: [started, DONE(10, 0, 1)], session: { id: ID, link: true }, file: ANSWER });
    expect(review).toEqual({ ran: true, text: ANSWER.trim() });
    expect(used[0]?.model).toBeNull();
  });

  it("removes the file also when the call was given its model, and reads nothing", async () => {
    const { used } = await call(
      { lines: [started, DONE(10, 0, 1)], session: { id: ID, lines: [META, context({ model: "gpt-6.2-sol" })] }, file: ANSWER },
      { model: "gpt-6.1-terra" },
    );
    expect(used[0]?.model).toBe("gpt-6.1-terra");
    expect(left()).toEqual([]);
  });

  it("reads a turn_context line strictly", () => {
    expect(modelOfContext(JSON.stringify(context({ model: "gpt-6.2-sol" })))).toBe("gpt-6.2-sol");
    expect(modelOfContext(JSON.stringify(context({ model: "two words" })))).toBeNull();
    expect(modelOfContext(JSON.stringify({ type: "session_meta", payload: { model: "gpt-6.2-sol" } }))).toBeNull();
    expect(modelOfContext("{nope")).toBeNull();
  });
});

describe("a failed call, in Codex's own words", () => {
  const LIMIT = "You’ve hit your usage limit. Try again at 11:50 PM.";
  it("says why from its error events, never its raw events, with standard error empty", async () => {
    const { review } = await call({
      lines: [
        { type: "thread.started", thread_id: "01a26e0b-80f1-7560-9c54-1bd7492ab1c1" },
        { type: "turn.started" },
        { type: "error", message: LIMIT },
        { type: "turn.failed", error: { message: LIMIT } },
      ],
      code: 1,
    });
    expect(review).toEqual({ ran: false, reason: `Codex exited with 1. ${LIMIT}` });
  });

  it("falls back to standard error, and to plain output only when no events were read", async () => {
    expect((await call({ stderr: "401 Unauthorized\n", lines: [{ type: "turn.started" }], code: 1 })).review).toEqual({ ran: false, reason: "Codex exited with 1. 401 Unauthorized" });
    expect((await call({ lines: [{ type: "turn.started" }], code: 1 })).review).toEqual({ ran: false, reason: "Codex exited with 1." });
    expect((await call({ lines: ["plain words of failure"], code: 1 })).review).toEqual({ ran: false, reason: "Codex exited with 1. plain words of failure" });
  });
});

describe("the event reader", () => {
  it("reads lines split across chunks, and never counts cached input as more than the input", () => {
    const stream = new CodexStream();
    const line = `${JSON.stringify(DONE(100, 40, 9))}\n`;
    stream.take(line.slice(0, 7));
    stream.take(line.slice(7));
    stream.take(JSON.stringify(MESSAGE("last")));
    stream.finish();
    expect(stream.usage()).toEqual({ input: 100, cachedInput: 40, cacheWrite: 0, output: 9, turns: 1 });
    expect(stream.lastMessage()).toBe("last");
    expect(stream.events).toBe(2);
  });

  it("drops a line too long to keep, and reads the next", () => {
    const stream = new CodexStream();
    stream.take(`{"type":"item.completed","item":{"type":"agent_message","text":"${"z".repeat(1_100_000)}`);
    stream.take(`"}}\n${JSON.stringify(DONE(5, 0, 1))}\n`);
    stream.finish();
    expect(stream.lastMessage()).toBeNull();
    expect(stream.usage()?.input).toBe(5);
  });

  it("reads the model from the plain header", () => {
    expect(headerModel("OpenAI Codex\n--------\nworkdir: /x\nmodel: gpt-5.6-sol\nprovider: openai\n")).toBe("gpt-5.6-sol");
    expect(headerModel("no header")).toBeNull();
  });
});
