/**
 * There are no logs. So the function keeps its last few decisions in memory, and the
 * self-check shows them. That is how a delivery that was turned away, and so left nothing
 * on any ticket, can still be seen.
 *
 * It is a peek, not a record: it lasts only while Lambda keeps this copy of the function
 * warm, and each copy has its own.
 *
 * Only decisions are kept: what arrived, what was done about it, and why. Never a body, a
 * header or a token.
 */
export interface Decision {
  at: string;
  what: string;
  outcome: string;
}

export interface Recent {
  note(what: string, outcome: string): void;
  list(): Decision[];
}

export function recentDecisions(now: () => number, max = 30): Recent {
  const kept: Decision[] = [];
  return {
    note(what, outcome) {
      kept.push({
        at: new Date(now()).toISOString(),
        what: what.slice(0, 80),
        outcome: outcome.slice(0, 300),
      });
      if (kept.length > max) kept.shift();
    },
    list: () => [...kept],
  };
}

/** A name taken from a request, reduced to something harmless to show. */
export function plainName(value: unknown): string {
  return typeof value === "string" ? value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) : "";
}
