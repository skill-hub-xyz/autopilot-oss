import { repositories, parseRunEventLine, usageTotal, type RepoKey, type RunEvent, type SessionUsage, type UsageTotal } from "@autopilot/core";
import type { RunLogsPort } from "./port";

/**
 * A run's events, read back and summed up for a run's row: where it stands, what it is doing,
 * its last command, how many files it has changed.
 */

export interface Folded {
  /** An index into PHASES: the last event's. */
  phase: number;
  doing: string;
  /** The last command it ran, without its output. */
  command: string | null;
  filesChanged: number;
  /** The repository it cloned, as the runner's own event names it. */
  repo: RepoKey | null;
  end: RunEvent | null;
  /** What its Claude Code sessions used, as each said on ending. Null before the first has ended. */
  usage: UsageTotal | null;
}

const COLLECTED = /^Collected the change: (\d+) files?$/;
const CLONED = /^Cloned ([\w.-]+)$/;

export function foldEvents(events: readonly RunEvent[]): Folded {
  const files = new Set<string>();
  let collected: number | null = null;
  let command: string | null = null;
  let repo: RepoKey | null = null;
  let end: RunEvent | null = null;
  const used: SessionUsage[] = [];
  for (const event of events) {
    if (event.used !== undefined) used.push(event.used);
    if ((event.kind === "run" || event.kind === "search") && event.code?.startsWith("$ ")) {
      command = event.code.slice(2).split("\n")[0] ?? null;
    }
    if (event.kind === "edit" && event.file && !event.bad) files.add(event.file);
    if (event.kind === "run") {
      // The runner's own count of the change, once it has one, is the true one: an edit
      // by a command shows as no edit.
      const count = COLLECTED.exec(event.title);
      if (count) collected = Number(count[1]);
      const cloned = CLONED.exec(event.title);
      if (cloned) repo = repositories().find((target) => target.name === cloned[1])?.key ?? repo;
    }
    if (event.kind === "end") end = event;
  }
  const last = events[events.length - 1];
  return {
    phase: last?.phase ?? 0,
    doing: last?.doing ?? "",
    command,
    filesChanged: collected ?? files.size,
    repo,
    end,
    usage: usageTotal(used),
  };
}

/** Calls made to read one run's stream for its row. A run prints a few hundred lines. */
const MAX_READS = 3;

/** A run's events, oldest first, as far as a few reads go. */
export async function readRun(logs: RunLogsPort, taskId: string, runId: string): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  let token: string | undefined;
  for (let read = 0; read < MAX_READS; read++) {
    const page = await logs.read(taskId, token);
    if (!page) break;
    for (const line of page.lines) {
      const event = parseRunEventLine(line.message);
      if (event && event.runId === runId) events.push(event);
    }
    if (page.lines.length === 0 || !page.next || page.next === token) break;
    token = page.next;
  }
  return events;
}
