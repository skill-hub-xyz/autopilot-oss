import type { Exec, ExecResult } from "./exec";
import type { RunLog } from "./log";
import { oneLine } from "./steps/kit";

/**
 * Does Codex's own sandbox start on this machine? A measurement, and nothing more.
 *
 * A review's Codex keeps its tools and relies on its sandbox (`--sandbox read-only`). On Linux
 * that sandbox is bubblewrap, which must create user namespaces: in the worker's image under
 * Docker it cannot ("bwrap: No permissions to create a new namespace", Codex 0.174.0). On
 * Fargate nobody had measured it. So before a task first asks Codex with its
 * tools (the plan review, the code review, the review on request), the pinned Codex's `sandbox`
 * command runs `/bin/true` once: as the reviewer, in the review's folder, with the reviewer's
 * home and the same PATH, with no API key in its environment, for at most SANDBOX_PROBE_MS. Its
 * answer is one step in the task's log. Whatever it is, the review goes on exactly as before: the
 * probe never throws and never waits past its limit.
 */
export const SANDBOX_PROBE_MS = 20_000;

/** The tasks already probed, by their log: once per task, not per round. */
const probed = new WeakSet<RunLog>();

export interface SandboxProbe {
  exec: Exec;
  /** The pinned Codex, as the reviews call it. */
  command: readonly string[] | undefined;
  cwd: string;
  home: string;
  path: string;
  uid?: number;
  gid?: number;
  log: RunLog;
  /** Its time limit. Default SANDBOX_PROBE_MS; tests make it short. */
  timeoutMs?: number;
}

/** What the probe found, in Autopilot's own words: one sentence for the log. */
export async function sandboxSentence(at: SandboxProbe): Promise<string> {
  const limit = at.timeoutMs ?? SANDBOX_PROBE_MS;
  const [program, ...prefix] = at.command ?? [];
  if (!program) return "Codex's sandbox could not be tried: Codex is not installed in the worker.";
  // No API key, nor anything else from the runner: what a sandbox needs is the machine.
  const env = { PATH: at.path, HOME: at.home, LANG: "C.UTF-8", TERM: "dumb" };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<{ late: true }>((resolve) => {
    timer = setTimeout(() => resolve({ late: true }), limit);
    timer.unref?.();
  });
  const running = Promise.resolve()
    .then(() =>
      at.exec(program, [...prefix, "sandbox", "--", "/bin/true"], {
        cwd: at.cwd,
        uid: at.uid,
        gid: at.gid,
        env,
        input: "",
        timeoutMs: limit,
        maxBytes: 20_000,
        keep: "head",
      }),
    )
    .then(
      (run): { run: ExecResult } => ({ run }),
      (error: unknown): { error: unknown } => ({ error }),
    );
  // Its own clock as well as exec's: a program that will not die is left to exec, not waited for.
  const got = await Promise.race([running, late]).finally(() => clearTimeout(timer));
  const seconds = Math.max(1, Math.round(limit / 1_000));
  if ("late" in got) return `Codex's sandbox could not be tried: it gave no answer in ${seconds} s.`;
  if ("error" in got) {
    const why = got.error instanceof Error ? got.error.message : String(got.error);
    return `Codex's sandbox could not be tried: ${said(at.log, why) || "it could not be started"}.`;
  }
  const { run } = got;
  if (run.timedOut || run.quiet) return `Codex's sandbox could not be tried: it gave no answer in ${seconds} s.`;
  if (run.code === 0) return "Codex's sandbox starts on this machine.";
  const words = said(at.log, firstLine(run.stderr) ?? firstLine(run.stdout) ?? "") || `it exited with ${run.code ?? run.signal} and said nothing`;
  return `Codex's sandbox cannot start on this machine: ${words}.`;
}

/**
 * The probe, once per task, said in its log. Never throws: a review never fails because of it,
 * and waits for it at most its time limit.
 */
export async function probeSandboxOnce(at: SandboxProbe): Promise<void> {
  try {
    if (probed.has(at.log)) return;
    probed.add(at.log);
    at.log.step(await sandboxSentence(at));
  } catch {
    // A measurement that could not be said changes nothing.
  }
}

/** The first line that says something, or null. */
function firstLine(text: string): string | null {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? null
  );
}

/** Codex's own words, cleaned as other program output is, on one line of at most 200 characters, without a closing full stop. */
function said(log: RunLog, text: string): string {
  return oneLine(log.cleanTail(text.slice(0, 1_000), 1_000), 200).replace(/[.\s]+$/, "");
}
