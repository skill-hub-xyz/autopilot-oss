import type { HeldWord, QueueTicket } from "../../api/types";

/** Whether a held ticket waits only for tickets: not for its turn, and not for others that wait on it. */
export const waitsForTickets = (held: HeldWord): boolean => held.turn === null && held.circle === null;

/**
 * How the Queue is laid out, as GitHub lays out a workflow run's jobs: a column for how far along
 * the chain a ticket is (a ticket that starts after nothing shown is in the first; one that starts
 * after tickets of the first is in the second, and so on, by the longest chain before it), and
 * within a column, tickets near the ones they start after. In the first column the tickets that
 * start a chain come first, then those nothing connects; past FIRST_COLUMN of those, the rest fold
 * behind one "Show N more". Tickets that wait for one another in a circle have no order to give a
 * column, and stand where the rest of their chain puts them, with their lines drawn all the same.
 */

/** How many tickets the first column shows before those nothing connects fold away. */
export const FIRST_COLUMN = 8;

export interface QueueLine {
  /** The ticket that goes first. */
  from: string;
  /** The ticket that starts after it. */
  to: string;
  /** Between two tickets of a circle: it orders nothing, and is drawn round the side. */
  circle?: true;
}

export interface QueueLayout {
  columns: QueueTicket[][];
  lines: QueueLine[];
  /** Each ticket that waits in a circle, with the others of its circle. */
  circle: ReadonlyMap<string, readonly string[]>;
  /** How many tickets nothing connects are folded away in the first column. */
  folded: number;
}

/** The keys reachable from `key` by what each ticket starts after. */
function reaches(key: string, after: ReadonlyMap<string, readonly string[]>): Set<string> {
  const seen = new Set<string>();
  const todo = [...(after.get(key) ?? [])];
  while (todo.length > 0) {
    const next = todo.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    todo.push(...(after.get(next) ?? []));
  }
  return seen;
}

export function layoutOf(tickets: readonly QueueTicket[], showAll = false): QueueLayout {
  const shown = new Set(tickets.map((ticket) => ticket.key));
  const after = new Map(tickets.map((ticket) => [ticket.key, ticket.after.map((wait) => wait.key).filter((key) => shown.has(key))]));
  const reach = new Map(tickets.map((ticket) => [ticket.key, reaches(ticket.key, after)]));
  const inCircle = (from: string, to: string) => from !== to && (reach.get(from)?.has(to) ?? false) && (reach.get(to)?.has(from) ?? false);
  const circle = new Map<string, string[]>();
  for (const ticket of tickets) {
    const mates = tickets.filter((other) => inCircle(ticket.key, other.key)).map((other) => other.key);
    if (mates.length > 0) circle.set(ticket.key, mates);
  }
  const lines: QueueLine[] = tickets.flatMap((ticket) =>
    (after.get(ticket.key) ?? []).map((key): QueueLine => (inCircle(key, ticket.key) ? { from: key, to: ticket.key, circle: true } : { from: key, to: ticket.key })),
  );
  // A line between two tickets of a circle orders nothing.
  const before = new Map<string, string[]>();
  for (const line of lines) if (!line.circle) before.set(line.to, [...(before.get(line.to) ?? []), line.from]);

  const depth = new Map<string, number>();
  const depthOf = (key: string): number => {
    const known = depth.get(key);
    if (known !== undefined) return known;
    depth.set(key, 0);
    const deep = Math.max(-1, ...(before.get(key) ?? []).map(depthOf)) + 1;
    depth.set(key, deep);
    return deep;
  };
  for (const ticket of tickets) depthOf(ticket.key);

  const connected = new Set(lines.flatMap((line) => [line.from, line.to]));
  const columns: QueueTicket[][] = [];
  for (const ticket of tickets) (columns[depth.get(ticket.key) ?? 0] ??= []).push(ticket);
  const row = new Map<string, number>();
  let folded = 0;
  columns.forEach((column, index) => {
    let ordered: QueueTicket[];
    if (index === 0) {
      // A chain's tickets first, then those nothing connects, each in the order given.
      const chained = column.filter((ticket) => connected.has(ticket.key));
      const alone = column.filter((ticket) => !connected.has(ticket.key));
      const room = showAll ? alone.length : Math.max(0, FIRST_COLUMN - chained.length);
      folded = alone.length - Math.min(alone.length, room);
      ordered = [...chained, ...alone.slice(0, room)];
    } else {
      // Near what it starts after: by the highest row among those, the order given breaking ties.
      ordered = column
        .map((ticket, at) => ({ ticket, at, near: Math.min(...(before.get(ticket.key) ?? []).map((key) => row.get(key) ?? 0)) }))
        .sort((a, b) => a.near - b.near || a.at - b.at)
        .map((each) => each.ticket);
    }
    ordered.forEach((ticket, at) => row.set(ticket.key, at));
    columns[index] = ordered;
  });
  return { columns: columns.filter((column) => column !== undefined), lines, circle, folded };
}

/** "First", "Second" … : a column's name where the drawing is a list (a phone, a screen reader). */
export function columnName(index: number): string {
  const names = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth", "Tenth"];
  return names[index] ?? `Number ${index + 1}`;
}

/**
 * A line's path between two boxes, as GitHub draws one: out of the right side of the first, across
 * to the gap before the second, up or down there with rounded bends, and into its left side.
 */
export function linePath(x1: number, y1: number, x2: number, y2: number, gap: number): string {
  const bend = x2 - gap / 2;
  const rise = y2 - y1;
  if (Math.abs(rise) < 1) return `M ${x1} ${y1} H ${x2}`;
  const radius = Math.min(10, Math.abs(rise) / 2, gap / 4);
  const down = rise > 0 ? 1 : -1;
  return [
    `M ${x1} ${y1}`,
    `H ${bend - radius}`,
    `Q ${bend} ${y1} ${bend} ${y1 + down * radius}`,
    `V ${y2 - down * radius}`,
    `Q ${bend} ${y2} ${bend + radius} ${y2}`,
    `H ${x2}`,
  ].join(" ");
}

/**
 * A line between two tickets of a circle: out of the right side of one, round by the gap to the
 * right of both, and back into the right side of the other, so it crosses no box.
 */
export function loopPath(x1: number, y1: number, x2: number, y2: number, out: number): string {
  const side = Math.max(x1, x2) + out;
  const rise = y2 - y1;
  if (Math.abs(rise) < 1) return `M ${x1} ${y1} H ${side} H ${x2}`;
  const radius = Math.min(10, Math.abs(rise) / 2, out / 2);
  const down = rise > 0 ? 1 : -1;
  return [
    `M ${x1} ${y1}`,
    `H ${side - radius}`,
    `Q ${side} ${y1} ${side} ${y1 + down * radius}`,
    `V ${y2 - down * radius}`,
    `Q ${side} ${y2} ${side - radius} ${y2}`,
    `H ${x2}`,
  ].join(" ");
}
