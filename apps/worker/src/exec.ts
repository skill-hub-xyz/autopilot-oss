import { spawn, type ChildProcess } from "node:child_process";

export interface ExecOptions {
  cwd?: string;
  /** The complete environment of the process. Nothing is inherited from the runner. */
  env: Record<string, string>;
  /** Run as this user. Only root can do that. */
  uid?: number;
  gid?: number;
  /** Written to the process's standard input. Secrets and long text go here, never in args. */
  input?: string | Buffer;
  /** The time limit, counted only while the clock runs (see ExecHandle.pause). Infinity: none. */
  timeoutMs: number;
  /**
   * Stops the process when it prints nothing on standard output for this long while its clock
   * runs. The pauses of the clock pause this too. The result then says `quiet`.
   */
  quietMs?: number;
  /**
   * Output on standard error counts too: the silence is then of both outputs. For a program that
   * says what it does on standard error and gives its answer on standard output at the end, as
   * Codex does.
   */
  quietStderr?: boolean;
  /** Most bytes kept per stream. Default 1 MB. */
  maxBytes?: number;
  /** Which part of standard output to keep when it is longer than maxBytes. Default "tail". */
  keep?: "head" | "tail";
  /** Called with each chunk of standard output as it arrives. A listener that throws is ignored. */
  onStdout?: (chunk: Buffer) => void;
  /**
   * Keeps standard input open after `input`: the caller writes more through the handle that
   * `onStart` is given, and closes it. Left out, standard input is closed after `input`.
   */
  keepInput?: boolean;
  /** Called once the process has started, with a handle on its standard input and its clock. */
  onStart?: (handle: ExecHandle) => void;
}

/** What a caller can do with a process while it runs. */
export interface ExecHandle {
  /** Writes to standard input. False once it is closed: nothing was written. */
  write(text: string): boolean;
  /** Closes standard input. */
  end(): void;
  /**
   * Stops the clock on timeoutMs until resume: that time does not count against the limit.
   * Pauses nest: the clock runs again once every pause has been resumed.
   */
  pause(): void;
  resume(): void;
  /** Ends the program, as its time limit does: asked to stop, then killed if it does not. */
  stop?(): void;
}

export interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  /** Standard output as bytes: a patch is not always valid UTF-8. */
  raw: Buffer;
  stderr: string;
  timedOut: boolean;
  /** Set when it was stopped for printing nothing for `quietMs`. */
  quiet?: true;
  /** True when standard output was longer than maxBytes. */
  truncated: boolean;
}

export type Exec = (
  command: string,
  args: readonly string[],
  options: ExecOptions,
) => Promise<ExecResult>;

const DEFAULT_MAX_BYTES = 1_000_000;
/** The longest delay setTimeout takes: 2^31 - 1 milliseconds. */
const MAX_TIMEOUT_MS = 2_147_483_647;
const KILL_GRACE_MS = 5_000;
/** A process that has exited but whose output never closes is given up on after this long. */
const CLOSE_GRACE_MS = 10_000;

class Collector {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(
    private readonly maxBytes: number,
    private readonly keep: "head" | "tail",
  ) {}

  push(chunk: Buffer): void {
    if (this.keep === "head") {
      const room = this.maxBytes - this.size;
      if (room <= 0) {
        this.truncated = true;
        return;
      }
      if (chunk.length > room) {
        this.truncated = true;
        chunk = chunk.subarray(0, room);
      }
      this.chunks.push(chunk);
      this.size += chunk.length;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.maxBytes && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const excess = this.size - this.maxBytes;
      this.truncated = true;
      if (first.length <= excess) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.size -= excess;
      }
    }
  }

  bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

const running = new Set<ChildProcess>();

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    // Each process is started as the leader of its own group, so this reaches its children.
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

/** Stops everything the runner started. Used when the runner itself is told to stop. */
export function killRunning(signal: NodeJS.Signals = "SIGKILL"): void {
  for (const child of running) signalGroup(child, signal);
}

/**
 * Runs a program, never through a shell, with an explicit environment.
 * Resolves whatever the exit status is. Rejects only when the program cannot be started.
 */
export const exec: Exec = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      // Never the runner's own environment, which holds its credentials: a caller that gives
      // none gives an empty one (spawn would otherwise pass the runner's on).
      env: options.env ?? {},
      uid: options.uid,
      gid: options.gid,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    running.add(child);

    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const out = new Collector(maxBytes, options.keep ?? "tail");
    const err = new Collector(Math.min(maxBytes, 200_000), "tail");
    child.stdout!.on("data", (chunk: Buffer) => {
      out.push(chunk);
      silence?.restart();
      try {
        options.onStdout?.(chunk);
      } catch {
        // A listener that fails never costs the output that is kept.
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      err.push(chunk);
      if (options.quietStderr) silence?.restart();
    });

    let timedOut = false;
    let quiet = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    const end = () => {
      signalGroup(child, "SIGTERM");
      killTimer ??= setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS);
    };
    // The time limit counts only while the clock runs (see ExecHandle.pause).
    const clock = new PausableTimer(() => {
      timedOut = true;
      end();
    }, options.timeoutMs);
    // Silence, counted the same way, and from the start again with each chunk of output.
    const silence =
      options.quietMs === undefined
        ? null
        : new PausableTimer(() => {
            quiet = true;
            end();
          }, options.quietMs);
    const pause = () => {
      clock.pause();
      silence?.pause();
    };
    const resume = () => {
      clock.resume();
      silence?.resume();
    };

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clock.stop();
      silence?.stop();
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      running.delete(child);
      const raw = out.bytes();
      resolve({
        code,
        signal,
        stdout: raw.toString("utf8"),
        raw,
        stderr: err.bytes().toString("utf8"),
        timedOut,
        ...(quiet ? { quiet: true as const } : {}),
        truncated: out.truncated,
      });
    };

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clock.stop();
      silence?.stop();
      clearTimeout(killTimer);
      running.delete(child);
      reject(error);
    });
    // "close" waits for the output pipes. Something the process left behind can hold them
    // open for ever, so after "exit" the wait is bounded.
    child.on("exit", (code, signal) => {
      closeTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, signal);
      }, CLOSE_GRACE_MS);
    });
    child.on("close", (code, signal) => finish(code, signal));

    const stdin = child.stdin!;
    stdin.on("error", () => {
      // The process may exit without reading its input.
    });
    if (!options.keepInput) {
      stdin.end(options.input ?? "");
      options.onStart?.({ write: () => false, end: () => {}, pause, resume, stop: end });
      return;
    }
    if (options.input !== undefined) stdin.write(options.input);
    const open = () => !stdin.writableEnded && !stdin.destroyed && !settled;
    options.onStart?.({
      write: (text) => {
        if (!open()) return false;
        stdin.write(text);
        return true;
      },
      end: () => {
        if (open()) stdin.end();
      },
      pause,
      resume,
      stop: end,
    });
  });

/**
 * A timer whose clock can stop: what is left of its time is kept while it is paused. Pauses
 * nest, so two callers each pausing and resuming once leave it running. A time that is not
 * finite, Infinity, never runs out: a run has no time limit (docs/sessions.md).
 */
export class PausableTimer {
  private left: number;
  private since: number;
  private timer: NodeJS.Timeout | undefined;
  private pauses = 0;
  private done = false;

  constructor(
    private readonly fire: () => void,
    private readonly ms: number,
    private readonly now: () => number = Date.now,
  ) {
    this.left = ms;
    this.since = now();
    this.start();
  }

  /** Counts its whole time again from now, as if it were new. One that is paused stays paused. */
  restart(): void {
    if (this.done) return;
    clearTimeout(this.timer);
    this.left = this.ms;
    this.since = this.now();
    if (this.pauses === 0) this.start();
  }

  pause(): void {
    if (this.done) return;
    if (this.pauses++ > 0) return;
    clearTimeout(this.timer);
    this.left -= this.now() - this.since;
  }

  resume(): void {
    if (this.done || this.pauses === 0) return;
    if (--this.pauses > 0) return;
    this.since = this.now();
    this.start();
  }

  /** Ends it for good: it never fires after this. */
  stop(): void {
    this.done = true;
    clearTimeout(this.timer);
  }

  private start(): void {
    // setTimeout takes at most about 24.8 days, and fires at once for anything longer.
    if (!Number.isFinite(this.left) || this.left > MAX_TIMEOUT_MS) return;
    this.timer = setTimeout(() => {
      this.done = true;
      this.fire();
    }, Math.max(0, this.left));
  }
}
