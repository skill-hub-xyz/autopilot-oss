import { QUICK_CLAUDE_MODEL, SIGN_IN_WITHIN_REACH, claudeTokenKind, type ClaudeRelayFact, type SignInKind } from "@autopilot/core";
import { claudeEnv } from "./claude";
import { startRelay, type Relay, type RelaySeen } from "./claude-relay";
import { NO_EVENTS, type Events } from "./emit";
import type { Exec } from "./exec";
import type { RunLog } from "./log";

/**
 * How a task's Claude Code signs in to the Claude API: through the relay (claude-relay.ts), so
 * that the real token stays with the runner, or, only when the relay is shown not to work, the
 * old way, with the real token in Claude Code's own environment. Every Claude Code call takes its
 * sign-in from here, through claudeEnv: nothing else can give claudeEnv a token.
 *
 * Nothing on this side can prove that the real Claude API takes relayed requests: that needs the
 * real token, which only production holds. So the task checks it once, before its first real
 * call: Claude Code itself, one word, no tools, the smallest model, one turn. What its answers
 * say is verdictOf's to read: a 2xx or a usage-limit answer (429) shows the relay works; any other
 * 4xx, a network failure alone or no request at all means the old way; a 5xx alone says nothing,
 * and the relay stays. A relay that does not work must not break runs: the task then runs the old
 * way and says so, on its result and its page.
 *
 * The choice is made before anything of the repository runs as the agent (decideSignIn, in
 * modes/index.ts), and holds for the whole task. A kind of task that did not decide it then is
 * refused a sign-in later (none): decided late, the repository's code could stop the check and so
 * force the old way.
 */

/** Made only here: a token in claudeEnv's hands comes from this module and no other place. */
const MINT: unique symbol = Symbol("claude sign-in");

/** What claudeEnv puts in Claude Code's environment to sign in. */
export class ClaudeSignIn {
  constructor(
    key: typeof MINT,
    /**
     * The relay's made-up token, given as CLAUDE_CODE_OAUTH_TOKEN whatever the real credential is.
     * The old way, the real one: a plan's token as CLAUDE_CODE_OAUTH_TOKEN, an API key as ANTHROPIC_API_KEY.
     */
    readonly token: string,
    /** ANTHROPIC_BASE_URL: the relay's address. Null the old way. */
    readonly baseUrl: string | null,
    /**
     * The real credential's kind, by its shape (claudeTokenKind): a Claude plan's token or an API
     * key. Null for a shape of neither. Through the relay, Claude Code cannot tell: it holds a
     * made-up token (see signedInAs in claude.ts).
     */
    readonly kind: SignInKind | null,
  ) {
    if (key !== MINT) throw new Error("A Claude sign-in is made only by ClaudeAccess");
  }
}

/**
 * The relay's verdict for the task, as a value only ClaudeAccess can make: given only when the
 * task's Claude Code reaches the API through the relay (throughRelay). An imported skill is staged
 * only with one (skills.ts, stageImported), so no other path can stage one: a value that is not in
 * PROOFS, made any other way, is refused.
 */
export class ThroughRelay {
  private constructor() {
    throw new Error("The relay's verdict is made only by ClaudeAccess");
  }
}

const PROOFS = new WeakSet<object>();

/** Whether a value is a verdict ClaudeAccess made: the task's Claude Code uses the relay. */
export const isThroughRelay = (value: unknown): value is ThroughRelay => typeof value === "object" && value !== null && PROOFS.has(value);

/** Claude Code's check of the relay, run once per task: see claudeCheck. Resolves with how it ended, in a few words. */
export type ClaudeCheck = (signIn: ClaudeSignIn, answered: Promise<void>) => Promise<string>;

/** The smallest model, for the check (core's QUICK_CLAUDE_MODEL). */
export const CHECK_MODEL = QUICK_CLAUDE_MODEL;
/** The check's time limit: one word takes seconds; a busy API is retried for a while. */
export const CHECK_MS = 3 * 60_000;

/**
 * The check as the worker runs it: Claude Code as the agent, with the sign-in the relay gives,
 * asked for one word, with no tool and one turn. Stopped as soon as the relay has seen an answer
 * that shows it works: what Claude Code makes of that answer does not matter.
 */
export function claudeCheck(
  exec: Exec,
  at: { command: readonly string[]; path: string; agent: { uid?: number; gid?: number; home: string } },
): ClaudeCheck {
  return async (signIn, answered) => {
    const [program, ...prefix] = at.command;
    if (!program) return "no Claude Code command";
    const run = await exec(
      program,
      [
        ...prefix,
        "-p",
        "--output-format",
        "json",
        "--max-turns",
        "1",
        "--model",
        CHECK_MODEL,
        "--tools",
        "",
        "--permission-mode",
        "dontAsk",
        "--setting-sources",
        "user",
        "--strict-mcp-config",
        "--no-session-persistence",
      ],
      {
        cwd: at.agent.home,
        uid: at.agent.uid,
        gid: at.agent.gid,
        env: claudeEnv({ home: at.agent.home, path: at.path, signIn }),
        input: "Reply with the single word: ready",
        timeoutMs: CHECK_MS,
        maxBytes: 100_000,
        onStart: (handle) => {
          void answered.then(() => handle.stop?.());
        },
      },
    );
    return run.timedOut ? `no answer in ${CHECK_MS / 60_000} minutes` : `exit ${run.code ?? run.signal}`;
  };
}

interface Relayed {
  token: string;
  check: ClaudeCheck;
  log: RunLog;
  events: Events;
  /** Tests only: a stand-in for the Claude API. The worker never sets it. */
  upstream?: string;
}

export class ClaudeAccess {
  private chosen: Promise<ClaudeSignIn> | null = null;
  private relay: Relay | null = null;
  private said: ClaudeRelayFact | undefined;
  /** The kind of a task that runs no Claude Code, once said (none). */
  private notFor: string | null = null;

  private constructor(
    private readonly realToken: string,
    private readonly relayed: Relayed | null,
  ) {}

  /** The worker's way: through the relay, checked once, before the task's first Claude Code call. */
  static relayed(options: Relayed): ClaudeAccess {
    return new ClaudeAccess(options.token, options);
  }

  /**
   * The old way, without a relay: the token in Claude Code's environment. For tests that are not
   * about the relay, whose Claude Code is a stand-in. Records nothing on the task's result.
   */
  static direct(token: string): ClaudeAccess {
    return new ClaudeAccess(token, null);
  }

  /** The worker was given a token at all. */
  get hasToken(): boolean {
    return this.realToken !== "";
  }

  /**
   * The kind of the credential the worker was given, by its shape, as Settings and Usage read it
   * (claudeTokenKind): a Claude plan's token or an API key. Null for a shape of neither.
   */
  get kind(): SignInKind | null {
    return claudeTokenKind(this.realToken);
  }

  /**
   * Whether the task's Claude Code used the relay, and why not when it did not: for the task's
   * result. Unset until the first call, and for a task that made none.
   */
  fact(): ClaudeRelayFact | undefined {
    return this.said;
  }

  /**
   * The relay's verdict, when the task's Claude Code reaches the API through the relay: the
   * choice decideSignIn made before anything else, which holds for the whole task. Null when the
   * sign-in was not decided yet, went the old way, or the relay has closed.
   */
  throughRelay(): ThroughRelay | null {
    if (this.said?.used !== true || this.relay === null) return null;
    const proof = Object.freeze(Object.create(ThroughRelay.prototype) as ThroughRelay);
    PROOFS.add(proof);
    return proof;
  }

  /**
   * Said for a kind of task that runs no Claude Code (decideSignIn): a sign-in asked for later is
   * refused. It would be decided after the repository's code has run as the agent. Changes nothing
   * once a sign-in was chosen.
   */
  none(kind: string): void {
    if (this.chosen === null) this.notFor = kind;
  }

  /** The sign-in for Claude Code's environment. The first call starts the relay and checks it. */
  signIn(): Promise<ClaudeSignIn> {
    if (this.notFor !== null) {
      return Promise.reject(new Error(`A ${this.notFor} task did not decide Claude's sign-in before it started, so it gets none: list its kind among those that run Claude Code`));
    }
    this.chosen ??= this.relayed === null ? Promise.resolve(new ClaudeSignIn(MINT, this.realToken, null, this.kind)) : this.choose(this.relayed);
    return this.chosen;
  }

  /** Closes the relay, and says what it refused. */
  async close(): Promise<void> {
    const relay = this.relay;
    this.relay = null;
    if (relay === null) return;
    await relay.close().catch(() => undefined);
    const log = this.relayed?.log;
    if (relay.refused.size > 0) {
      const list = [...relay.refused].map(([what, count]) => `${what} (${count})`).join(", ");
      log?.step(`The relay refused what it does not pass on: ${list}`);
    }
    if (relay.signInRefused > 0) log?.step(`The relay refused ${relay.signInRefused} requests with a sign-in it did not make`);
  }

  private async choose(how: Relayed): Promise<ClaudeSignIn> {
    const seen: RelaySeen[] = [];
    let answered: () => void = () => undefined;
    const answeredOnce = new Promise<void>((resolve) => {
      answered = resolve;
    });
    let relay: Relay;
    try {
      relay = await startRelay({
        token: how.token,
        upstream: how.upstream,
        onSeen: (one) => {
          seen.push(one);
          if (verdictOf([one]).kind === "works") answered();
        },
      });
    } catch (error) {
      return this.fallBack(how, `the relay could not start (${error instanceof Error ? how.log.clean(error.message).slice(0, 120) : "unknown error"})`);
    }
    this.relay = relay;
    how.log.addSecret(relay.madeUp);
    how.log.step("Checking that Claude Code reaches the Claude API through the relay");
    const signIn = new ClaudeSignIn(MINT, relay.madeUp, relay.url, this.kind);
    let ended: string;
    try {
      ended = await how.check(signIn, answeredOnce);
    } catch (error) {
      ended = `it could not be started: ${error instanceof Error ? how.log.clean(error.message).slice(0, 120) : "unknown error"}`;
    }
    const verdict = verdictOf(seen);
    if (verdict.kind === "works" || verdict.kind === "unsaid") {
      this.said = { used: true };
      how.log.step(
        verdict.kind === "works"
          ? "Claude Code reaches the Claude API through the relay: Claude's sign-in stays with the runner"
          : `The Claude API answered the check only with ${verdict.status}, which says nothing of the sign-in: the relay stays, and Claude's sign-in with the runner`,
      );
      return signIn;
    }
    // Every later request would fail the same way: the relay goes, and the old way is used.
    await this.close();
    return this.fallBack(how, verdict.kind === "refused" ? verdict.why : verdict.kind === "unreached" ? verdict.why : `Claude Code sent nothing through the relay (${ended})`);
  }

  private fallBack(how: Relayed, why: string): ClaudeSignIn {
    this.said = { used: false, why };
    how.log.step(`Claude Code signs in the old way, with the token in its own environment: ${why}`);
    (how.events ?? NO_EVENTS).emit({
      kind: "run",
      title: SIGN_IN_WITHIN_REACH,
      // Why, as the page says it (signInWithinReachLine): the relay that keeps it with the runner did not work.
      note: `${why.charAt(0).toUpperCase()}${why.slice(1)}.`,
    });
    return new ClaudeSignIn(MINT, this.realToken, null, this.kind);
  }
}

/**
 * What the check's answers say of the relay (claude-access.ts's check). Works: a 2xx, or a 429 (the
 * plan's limit: the sign-in was taken). Refused, so the old way: 401, 403 and every other 4xx, even
 * after a 2xx. No verdict ("unsaid"): 5xx alone, as 529 when the API is busy; the relay stays.
 * Unreached: only network failures. Silent: nothing came back at all.
 */
export type RelayVerdict =
  | { kind: "works" }
  | { kind: "refused"; why: string }
  | { kind: "unsaid"; status: number }
  | { kind: "unreached"; why: string }
  | { kind: "silent" };

export function verdictOf(seen: readonly RelaySeen[]): RelayVerdict {
  const statuses = seen.flatMap((one) => (one.kind === "answer" ? [one.status] : []));
  const refusal = statuses.find((status) => status >= 400 && status < 500 && status !== 429);
  if (refusal !== undefined) {
    return {
      kind: "refused",
      why:
        refusal === 401 || refusal === 403
          ? `the Claude API refused the sign-in sent through the relay (${refusal})`
          : `the Claude API refused the request sent through the relay (${refusal})`,
    };
  }
  if (statuses.some((status) => (status >= 200 && status < 300) || status === 429)) return { kind: "works" };
  const unwell = statuses.find((status) => status >= 500);
  if (unwell !== undefined) return { kind: "unsaid", status: unwell };
  const failure = seen.find((one): one is { kind: "failed"; code: string } => one.kind === "failed");
  if (failure) return { kind: "unreached", why: `the relay could not reach the Claude API (${failure.code})` };
  return { kind: "silent" };
}
