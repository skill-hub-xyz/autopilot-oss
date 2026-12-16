import { STATUS_ORDER, type ConflictWord, type HomeScreen, type TicketRow } from "@autopilot/core";
import type { Deps } from "../../ports";
import { readNotes, underWay, type FixNote } from "./conflict-fixes";
import { fixNow, fixOf } from "./conflicts";
import { targetOf } from "./facts";

/**
 * A ticket whose pull request has its merge conflicts fixed by Claude, or waits to be merged
 * after that fix, is an agent's work, not a person's: Home, Development and the ticket's page say
 * so (fixes asked for on the ticket's page, conflicts.ts). And once the fix is over without a
 * merge, the ticket waits on the person again, with what became of the fix in its line.
 *
 * It is decided from the fixer's own records: the list of fixes (FIXES_KEY in conflict-fixes.ts),
 * one read of the bucket, and the record of each fix that list names as under way, read as the
 * ticket's page reads it (fixNow): a task that stopped without a word counts as failed there, and
 * here too, so a lost task does not hold a ticket as working.
 */

/** What became of a pull request's last fix, before it is put in words for its ticket. */
interface FixWord {
  state: ConflictWord["state"];
  repo: string;
  number: number;
  why: string | null;
  /** ms */
  at: number;
}

/** "fixing" and "merging": an agent's work. */
export const working = (word: Pick<ConflictWord, "state">) => word.state === "fixing" || word.state === "merging";

const wordOf = (
  note: Pick<FixNote, "repo" | "pull">,
  state: FixNote["state"],
  merge: FixNote["merge"],
  why: string | null,
  startedAt: number,
  endedAt: number | null,
): FixWord | null => {
  const of = (shown: ConflictWord["state"], at: number): FixWord => ({ state: shown, repo: note.repo, number: note.pull, why, at });
  if (state === "fixing") return of("fixing", startedAt);
  if (state === "failed") return of("failed", endedAt ?? startedAt);
  if (merge === "waiting") return of("merging", endedAt ?? startedAt);
  // Merged: GitHub says so, and the ticket shows it.
  if (merge === "merged") return null;
  return of(merge === "stopped" ? "stopped" : "fixed", endedAt ?? startedAt);
};

/** One fix on the list, as it stands now. Throws when the bucket cannot be read. */
async function standing(note: FixNote, deps: Deps): Promise<FixWord | null> {
  if (!underWay(note)) return wordOf(note, note.state, note.merge, note.why ?? null, note.startedAt, note.endedAt ?? null);
  const objects = deps.ui.development.writes;
  const target = targetOf(note.repo);
  if (!objects || !target) return null;
  const { record, stopped } = await fixNow(objects, target, note.pull, deps);
  if (record === null) return null;
  const fix = fixOf(record, stopped, deps.now());
  const ended = fix.merge?.at ?? fix.endedAt;
  return wordOf(
    note,
    fix.state,
    fix.merge?.state,
    fix.error ?? (fix.merge?.state === "stopped" ? fix.merge.note : null),
    record.startedAt,
    ended ? Date.parse(ended) : null,
  );
}

/** The fixes, by ticket key. `keys`: only these tickets'. Empty when the bucket cannot be read. */
export type Fixes = ReadonlyMap<string, readonly FixWord[]>;

/**
 * The fixes of the tickets' pull requests, from the list of fixes. One read of the bucket, and
 * one more for each fix under way. Never throws: without the bucket, there are none.
 */
export async function readFixes(deps: Deps, keys?: ReadonlySet<string>): Promise<Fixes> {
  const fixes = new Map<string, FixWord[]>();
  try {
    const objects = deps.ui.development.writes;
    if (!objects) return fixes;
    const { list } = await readNotes(objects);
    const words = await Promise.all(
      list
        .filter((note) => keys === undefined || keys.has(note.ticket))
        .map(async (note) => ({ ticket: note.ticket, word: await standing(note, deps).catch(() => null) })),
    );
    for (const { ticket, word } of words) if (word) fixes.set(ticket, [...(fixes.get(ticket) ?? []), word]);
  } catch {
    // Without the list, no ticket is held as working: Home shows what GitHub and Linear say.
  }
  return fixes;
}

/** The pull request in the line: "#123", or "site #123" for a ticket with pull requests in several repositories. */
function nameIn(row: Pick<TicketRow, "parts">, word: FixWord): string {
  const several = (row.parts ?? []).filter((part) => part.pull !== null).length > 1;
  return several ? `${word.repo.split("/").pop()} #${word.number}` : `#${word.number}`;
}

const sentence = (why: string | null) => (why ? ` ${why.trim().replace(/([^.!?])$/, "$1.")}` : "");

function lineOf(word: FixWord, name: string): string {
  switch (word.state) {
    case "fixing":
      return `Fixing merge conflicts in ${name}`;
    case "merging":
      return `Merging ${name} once its checks pass`;
    case "fixed":
      return `Conflicts fixed in ${name}. Review and merge.`;
    case "failed":
      return `The conflicts in ${name} were not fixed.${sentence(word.why ?? "Nothing was pushed.")}`;
    case "stopped":
      return `${name} was not merged after its conflicts were fixed.${sentence(word.why)}`;
  }
}

/**
 * The fix that is the ticket's word now, in words, or null. Only a ticket that waits on a person
 * at its open pull requests has one: a fix under way of any of them makes it an agent's work (the
 * first of them is said), and else the last fix that ended without a merge says why it waits,
 * unless the ticket moved on since.
 */
export function conflictsOf(row: Pick<TicketRow, "status" | "parts" | "updatedAt">, words: readonly FixWord[] | undefined): ConflictWord | null {
  if (row.status !== "needs_you" || !words) return null;
  const open = words.filter((word) =>
    (row.parts ?? []).some(
      (part) => part.pull?.state === "open" && part.pull.number === word.number && part.pull.repo.toLowerCase() === word.repo.toLowerCase(),
    ),
  );
  const since = Date.parse(row.updatedAt) || 0;
  const shown =
    open.filter(working).sort((a, b) => a.at - b.at)[0] ??
    open.filter((word) => word.at >= since).sort((a, b) => b.at - a.at)[0];
  if (!shown) return null;
  return {
    state: shown.state,
    repo: shown.repo,
    number: shown.number,
    line: lineOf(shown, nameIn(row, shown)),
    at: new Date(shown.at).toISOString(),
  };
}

/** A ticket's row with its fix: one under way makes it an agent's. */
export function rowWith<T extends TicketRow>(row: T, words: readonly FixWord[] | undefined): T {
  const conflicts = conflictsOf(row, words);
  if (conflicts === null) return row;
  return working(conflicts) ? { ...row, status: "agent_working", actor: "agent", conflicts } : { ...row, conflicts };
}

/**
 * Home with each ticket's fix. A ticket whose fix goes leaves Needs you, and so the counts made
 * from it; its card is gone, and the ticket shows with the work of agents. A ticket whose fix
 * ended without a merge keeps its card, which says what became of the fix.
 */
export function withFixes<T extends HomeScreen>(home: T, fixes: Fixes): T {
  if (fixes.size === 0) return home;
  const tickets = home.tickets.map((row) => rowWith(row, fixes.get(row.key)));
  const busy = new Set(tickets.filter((row) => row.conflicts && working(row.conflicts)).map((row) => row.key));
  const told = new Map(tickets.flatMap((row) => (row.conflicts && !working(row.conflicts) ? [[row.key, row.conflicts.line] as const] : [])));
  const gates = home.gates
    .filter((gate) => !(gate.kind === "ready_to_merge" && busy.has(gate.ticketKey)))
    .map((gate) => (gate.kind === "ready_to_merge" && told.has(gate.ticketKey) ? { ...gate, detail: told.get(gate.ticketKey)! } : gate));
  const cards = { ...home.cards };
  for (const gate of home.gates) if (!gates.some((kept) => kept.id === gate.id)) delete cards[gate.id];
  return {
    ...home,
    tickets,
    gates,
    cards,
    pipeline: STATUS_ORDER.map((status) => ({ status, count: tickets.filter((row) => row.status === status).length })),
  };
}
