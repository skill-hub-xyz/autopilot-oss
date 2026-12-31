import path from "node:path";
import { codexCostUsd, isCodexEffort, type SessionUsage, type UsageStep } from "@autopilot/core";
import { CodexStream, commandsSentence, headerModel } from "./codex-output";
import { takeSessionModel } from "./codex-session";
import type { Exec } from "./exec";
import type { RunLog } from "./log";
import type { ReviewNote } from "./prompt";
import type { UsageTally } from "./usage";

/**
 * The Codex check. It informs and never blocks a pull request: its answer is left on the pull
 * request as a comment, and so is the reason when it could not run. On a plan it is a gate:
 * see steps/plan-review.ts. The product doc leaves open how Codex signs
 * in inside a headless task; this is where that is tried, with an API key.
 *
 * Codex gets the ticket and the diff in its prompt, and, in a coding run's reviews, a read-only
 * copy of the repository's tree beside it (steps/review-copy.ts). It runs as its own
 * unprivileged user, in its own folder, in Codex's read-only sandbox, holding only its API key.
 */
/**
 * How hard Codex thinks when nothing else says: high, where its default model would otherwise
 * use low. A review's binding sets its own (Settings → Skills). Its config file is ignored, so
 * the level goes on the command line.
 */
export const CODEX_EFFORT = "high";

/**
 * How long Codex may print nothing before it is taken for stuck and stopped: as long as Claude
 * Code may (QUIET_MS). Codex says what it does on standard error as it goes (each command it runs,
 * and its thinking), and gives its answer on standard output only at the end, so both outputs
 * count. A review wrongly stopped costs more than a hung one found late, so the rule is generous.
 */
export const CODEX_QUIET_MS = 30 * 60_000;

/**
 * What Codex says when its usage limit, a rate limit or its quota stops it. A 429 counts as a
 * number of its own, never as digits inside a longer number or an id.
 */
export const CODEX_LIMIT = /usage limit|rate limit|quota|\b429\b|too many requests/i;

/**
 * Whether Codex said a limit stopped it, when what it printed may quote its prompt. A line the
 * prompt itself holds is the prompt's words, not Codex's, and says nothing: the text from
 * outside may speak of limits, and the mark around it is random.
 */
export function saidLimit(printed: string, prompt: string): boolean {
  return printed.split(/\r?\n/).some((line) => {
    const words = line.trim();
    return CODEX_LIMIT.test(words) && !prompt.includes(words);
  });
}

export function codexArgs(outputFile: string, options: { model?: string; effort?: string; extra?: readonly string[] } = {}): string[] {
  // A review's binding sets the effort (Settings → Skills); anything else is the default.
  const effort = isCodexEffort(options.effort) ? options.effort : CODEX_EFFORT;
  const args = [
    "exec",
    "--sandbox",
    "read-only",
    "--skip-git-repo-check",
    // Not --ephemeral: the session file is where the model is named (codex-session.ts). It is
    // read and removed after each call.
    "--ignore-user-config",
    "--color",
    "never",
    // Its events, one JSON line each, on standard output: what it used is read from them
    // (codex-output.ts). The answer still comes from the file.
    "--json",
    "--output-last-message",
    outputFile,
    "-c",
    `model_reasoning_effort="${effort}"`,
  ];
  if (options.model) args.push("--model", options.model);
  // Only a skill's reading passes more: Codex with no tool (codex-no-tools.ts).
  if (options.extra) args.push(...options.extra);
  args.push("-"); // the prompt comes on standard input
  return args;
}

export async function runCodex(
  exec: Exec,
  options: {
    command: readonly string[] | undefined;
    apiKey: string | undefined;
    cwd: string;
    home: string;
    path: string;
    uid?: number;
    gid?: number;
    prompt: string;
    /** Codex's time limit. Infinity inside a coding run: it has none, and silence ends a hung call. */
    timeoutMs: number;
    /** How long it may print nothing before it is stopped as stuck. Default CODEX_QUIET_MS. */
    quietMs?: number;
    model?: string;
    /** Codex's reasoning effort for this call (CODEX_EFFORTS). Left out: CODEX_EFFORT. */
    effort?: string;
    log: RunLog;
    /**
     * Where what the call used is recorded, and for which step (core's usage.ts): also when the
     * review then fails or is stopped. Left out: nothing is recorded.
     */
    usage?: { tally: UsageTally; step: UsageStep };
    /** More arguments, before the prompt: only a skill's reading gives them (codex-no-tools.ts). Reviews give none. */
    extraArgs?: readonly string[];
    /**
     * The prompt holds text from outside Autopilot (a skill's reading, what changed in one):
     * whatever Codex printed may quote it, so a call that fails puts none of it in the log or in
     * its reason. The log says only fixed words, and the reason only which way it failed.
     */
    outsideText?: true;
  },
): Promise<ReviewNote> {
  const [program, ...prefix] = options.command ?? [];
  if (!program) return { ran: false, reason: "Codex is not installed in the worker." };
  if (!options.apiKey) return { ran: false, reason: "No Codex API key is set." };

  const env = {
    PATH: options.path,
    HOME: options.home,
    LANG: "C.UTF-8",
    TERM: "dumb",
    CODEX_API_KEY: options.apiKey,
  };
  const who = { cwd: options.cwd, uid: options.uid, gid: options.gid };
  const outputFile = path.join(options.cwd, "last-message.txt");

  const started = Date.now();
  const quietMs = options.quietMs ?? CODEX_QUIET_MS;
  const effort = isCodexEffort(options.effort) ? options.effort : CODEX_EFFORT;
  // Its events are read as they come, so a long review's early turns count though only the end
  // of its output is kept.
  const stream = new CodexStream();
  let run;
  try {
    run = await exec(program, [...prefix, ...codexArgs(outputFile, { model: options.model, effort, extra: options.extraArgs })], {
      ...who,
      env,
      input: options.prompt,
      timeoutMs: options.timeoutMs,
      quietMs,
      quietStderr: true,
      maxBytes: 200_000,
      onStdout: (chunk) => stream.take(chunk),
    });
  } catch (error) {
    return { ran: false, reason: `Codex could not be started: ${(error as Error).message}` };
  }
  const ms = Date.now() - started;
  // A stand-in that hands back its output only at the end is read from that.
  if (stream.bytes === 0) stream.take(run.stdout);
  stream.finish();
  // What a call with its tools ran, counted from its events, said whatever happens next: whether
  // its sandbox let it run anything (codex-sandbox.ts measures the sandbox itself). A call with no
  // tool says nothing.
  if (!options.extraArgs) options.log.step(commandsSentence(stream.commands()));
  // The model from the session file, which is removed whatever happens: read only when the call
  // reported usage and was given no model.
  const fromSession = await takeSessionModel(exec, {
    threadId: stream.threadId(),
    read: !options.model && options.usage !== undefined && stream.usage() !== null,
    ...who,
    env: { PATH: env.PATH, HOME: env.HOME, LANG: env.LANG },
  });
  recordCodexUse(stream, run.stderr, { model: options.model, session: fromSession, effort, ms, usage: options.usage });

  if (run.timedOut) {
    options.log.step("Codex was stopped: out of time");
    return { ran: false, reason: "Codex did not answer in time." };
  }
  if (run.quiet) {
    const minutes = ((Date.now() - started) / 60_000).toFixed(1);
    const quiet = Math.max(1, Math.round(quietMs / 60_000));
    options.log.step(`Codex was stopped after ${minutes} min: it printed nothing for ${quiet} min`);
    if (!options.outsideText) {
      options.log.output("codex output", run.stderr);
      // In --json mode standard error is empty: what it last said is in its events.
      if (stream.events > 0) options.log.output("codex events", stream.tail());
    }
    return { ran: false, reason: `Codex printed nothing for ${quiet} minutes, as when it hangs, so Autopilot stopped it.` };
  }
  if (run.code !== 0) {
    options.log.step(`Codex exited with ${run.code ?? run.signal}`);
    if (options.outsideText) {
      // Which way it failed, in fixed words: its own words may quote the outside text.
      const limited = saidLimit(`${stream.failure() ?? ""}\n${run.stderr}`, options.prompt);
      if (limited) options.log.step("Codex said its usage limit was reached");
      return { ran: false, reason: `Codex exited with ${run.code ?? run.signal}.${limited ? " Its usage limit was reached." : ""}` };
    }
    options.log.output("codex output", `${run.stdout}\n${run.stderr}`);
    // Why, in Codex's own words: its error event; else standard error; else its plain output,
    // never its raw events.
    const why = stream.failure() ?? (run.stderr.trim() || (stream.events === 0 ? run.stdout.trim() : ""));
    const said = options.log.cleanTail(why, 400);
    return { ran: false, reason: `Codex exited with ${run.code ?? run.signal}. ${said}`.trim() };
  }

  // The answer file belongs to the reviewer user, so it is read as that user. The runner is
  // root and never opens a file that another user could have replaced with a link.
  // An answer longer than this is kept whole up to it, never cut to its end: a reader that
  // bounds the answer (core's readReviewAnswer) then sees it is too long, rather than a tail that
  // happens to end with a block.
  const answer = await exec("cat", [outputFile], { ...who, env, timeoutMs: 10_000, maxBytes: 200_000, keep: "head" });
  // When the file is empty, or cannot be read: Codex's last message, never its raw events. A
  // Codex that printed no events (plain output) gave its answer as text, as before.
  const filed = answer.code === 0 ? answer.stdout.trim() : "";
  const text = filed || (stream.events > 0 ? (stream.lastMessage() ?? "") : run.stdout).trim();
  if (!text) return { ran: false, reason: "Codex ran but gave no answer." };
  options.log.step("Codex answered");
  return { ran: true, text };
}

/**
 * The model a call used, as best known: the one it was given (a review's binding, or
 * AUTOPILOT_CODEX_MODEL); else the one its session file names; else one Codex named on an event
 * or in its plain header on standard error; else null, said on the page as "Codex's default model".
 */
export function codexModelOf(given: string | undefined, session: string | null, stream: CodexStream, stderr: string): string | null {
  if (given) return given;
  return session ?? stream.model() ?? headerModel(stderr);
}

/** Adds a call's use to the run's record, priced at list prices (core's CODEX_PRICES). A call that said nothing adds nothing. */
function recordCodexUse(
  stream: CodexStream,
  stderr: string,
  at: { model: string | undefined; session: string | null; effort: string; ms: number; usage: { tally: UsageTally; step: UsageStep } | undefined },
): void {
  if (!at.usage) return;
  const used = stream.usage();
  if (used === null) return;
  const model = codexModelOf(at.model, at.session, stream, stderr);
  // The cached input and the input written to the cache are part of the input (a fact for the
  // cached input, from Codex's own record; assumed for the written): the rest is never below 0.
  const tokens = {
    input: Math.max(0, used.input - used.cachedInput - used.cacheWrite),
    output: used.output,
    cacheRead: used.cachedInput,
    cacheWrite: used.cacheWrite,
  };
  const entry: SessionUsage = {
    company: "openai",
    step: at.usage.step,
    model,
    effort: at.effort,
    costUsd: codexCostUsd(model, tokens),
    tokens,
    turns: used.turns,
    ms: Math.max(0, Math.round(at.ms)),
  };
  at.usage.tally.addCall(entry);
  // Codex signs in with the key it was given: CODEX_API_KEY, an API key, is the only way.
  at.usage.tally.saw("openai", "api_key");
}

export type CodexVerdict = "approve" | "request-changes" | "none";

/**
 * What Codex decided. Its answer must end with one line that says exactly "Verdict: approve" or
 * "Verdict: request changes", and only that last line counts. An earlier line may quote what
 * Codex read (the agent's change, a pull request's text), and a verdict in it is not Codex's.
 * "none" when Codex did not run, or its last line is not a verdict.
 */
export function verdictOf(review: ReviewNote): CodexVerdict {
  if (!review.ran) return "none";
  const last = review.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1);
  const said = /^Verdict: (approve|request changes)\.?$/i.exec(last ?? "")?.[1]?.toLowerCase();
  return said === "approve" ? "approve" : said === "request changes" ? "request-changes" : "none";
}

/**
 * The hidden last line of every comment that carries Codex's review of a pull request, from
 * a run or from "Ask Codex", with the commit Codex read. The web app reads the newest one for a
 * pull request's Review, and marks it when the pull request has moved on from that commit.
 */
export function reviewMarker(verdict: CodexVerdict, runId: string, sha?: string): string {
  const id = /^[0-9a-f]{12}$/.test(runId) ? runId : "none";
  const read = sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? ` sha=${sha}` : "";
  return `<!-- autopilot:codex-review verdict=${verdict} run=${id}${read} -->`;
}

/**
 * Codex's review as a comment on the pull request. What Codex wrote read the change, which
 * the agent wrote, so it is treated like the agent's text: credentials out, no mention that
 * would notify anyone, nothing that could pass for the marker.
 */
export function reviewComment(
  review: ReviewNote,
  runId: string,
  clean: (text: string, maxChars: number) => string,
  /** The commit Codex read. */
  sha?: string,
): string {
  const verdict = verdictOf(review);
  const quiet = (text: string, max: number) =>
    clean(text, max)
      .replace(/@(?=[A-Za-z0-9])/g, "@\u200b")
      .replace(/<!--/g, "<\u200b!--")
      .replace(/-->/g, "--\u200b>")
      .trim();
  const quote = (text: string) =>
    text
      .split("\n")
      .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
      .join("\n");
  const lead = !review.ran
    ? "**Codex** did not review this pull request."
    : verdict === "approve"
      ? "**Codex** reviewed this pull request: **approve**."
      : verdict === "request-changes"
        ? "**Codex** reviewed this pull request: **request changes**."
        : "**Codex** reviewed this pull request and gave no verdict.";
  const body = review.ran ? quiet(review.text, 3_000) : `Why: ${quiet(review.reason, 500)}`;
  return [
    lead,
    "",
    quote(body || "(nothing said)"),
    "",
    "<sub>Codex read the diff alone, not the rest of the repository. Its review informs and does not block.</sub>",
    reviewMarker(verdict, runId, sha),
  ].join("\n");
}
