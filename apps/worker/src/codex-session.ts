import { isRecord } from "@autopilot/core";
import type { Exec } from "./exec";

/**
 * The model a Codex call used, from Codex's own session file, then the file removed.
 *
 * In `--json` mode Codex names no model on any event and prints nothing on standard error, and
 * with no model given it takes the first of a catalog OpenAI refreshes, so the default moves on
 * its own. Its session file says exactly: Codex writes one for each call made without
 * `--ephemeral`, at `$HOME/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-<date>T<time>-<id>.jsonl`,
 * one JSON object a line, with one `{"type":"turn_context","payload":{"model":…,"effort":…}}`
 * line among the first (seen with Codex 0.169, 2026-12-13). The file runs to megabytes; only its
 * start is read. That the id in the name is `thread.started`'s `thread_id` is assumed.
 *
 * Only the id's own file is read: no other is taken in its place. It is read and removed as the
 * reviewer user, through `exec`, as the answer file is: the runner never opens a file that user
 * could have replaced with a link (`find -type f` lists no link). Removing it leaves nothing of one
 * review for the next to read, as `--ephemeral` did. Every step is bounded in time, and its
 * failure means only that the model is not known: a review never fails or waits on it.
 */

/** A session id as Codex writes it: a UUID. Anything else is never put in a command. */
const THREAD_ID = /^[0-9A-Za-z-]{8,64}$/;
/** A line of the session file longer than this is not read. */
export const SESSION_LINE_MAX = 64 * 1024;
/** How much of the file's start is read: the turn_context line comes within the first lines. */
const READ_BYTES = 1_000_000;
const MODEL_NAME = /^[A-Za-z0-9][\w.:-]{0,59}$/;

/**
 * Finds the id's one file, prints its first turn_context line, then removes it. `$1` is the id,
 * checked above; nothing else of the call reaches the shell.
 */
const SCRIPT = [
  'dir="$HOME/.codex/sessions"',
  '[ -d "$dir" ] || exit 0',
  'found=$(find "$dir" -type f -name "*-$1.jsonl" 2>/dev/null | head -n 2)',
  '[ -n "$found" ] || exit 0',
  // More than one file for one id: not read, both removed.
  'if [ "$(printf "%s\\n" "$found" | wc -l)" -eq 1 ]; then',
  `  head -c ${READ_BYTES} "$found" | grep -m 1 '"type":"turn_context"'`,
  "fi",
  'printf "%s\\n" "$found" | while IFS= read -r one; do rm -f -- "$one"; done',
  "exit 0",
].join("\n");

/** The model a session file's turn_context line names, or null. */
export function modelOfContext(line: string): string | null {
  if (line.length > SESSION_LINE_MAX) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.type !== "turn_context" || !isRecord(value.payload)) return null;
  const model = value.payload.model;
  return typeof model === "string" && MODEL_NAME.test(model) ? model : null;
}

/**
 * The model the session's file names, and the file removed; null when the model is not known.
 * `read` false: the file is only removed (the call was given its model). Never throws.
 */
export async function takeSessionModel(
  exec: Exec,
  at: {
    threadId: string | null;
    read: boolean;
    cwd: string;
    env: Record<string, string>;
    uid?: number;
    gid?: number;
  },
): Promise<string | null> {
  if (at.threadId === null || !THREAD_ID.test(at.threadId)) return null;
  try {
    const run = await exec("sh", ["-c", SCRIPT, "codex-session", at.threadId], {
      cwd: at.cwd,
      env: at.env,
      uid: at.uid,
      gid: at.gid,
      timeoutMs: 5_000,
      maxBytes: SESSION_LINE_MAX + 2,
      keep: "head",
    });
    if (!at.read || run.timedOut || run.code !== 0 || run.truncated) return null;
    const line = run.stdout.split("\n")[0] ?? "";
    return modelOfContext(line.trim());
  } catch {
    return null;
  }
}
