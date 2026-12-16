import type { BallKind, InsightsCost, PersonTurn } from "@autopilot/core/screens";

/** A number and its unit never part at the end of a line: they are joined by a no-break space.
 * "45 m", "6.5 h", "31 h", "2 d 4 h". */
export function hoursText(hours: number | null): string {
  if (hours === null) return "–";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} m`;
  if (hours < 10) return `${Math.round(hours * 10) / 10} h`;
  if (hours < 48) return `${Math.round(hours)} h`;
  const days = Math.floor(hours / 24);
  const rest = Math.round(hours - days * 24);
  return rest === 0 ? `${days} d` : `${days} d ${rest} h`;
}

/** A period's total, in whole hours however long: "31 h", "412 h". Days would hide the sum. */
export function totalText(hours: number): string {
  return hours < 10 ? `${Math.round(hours * 10) / 10} h` : `${Math.round(hours).toLocaleString("en-US")} h`;
}

/** "$412", "$17.40": dollars, at API prices. */
export function moneyText(dollars: number): string {
  return dollars >= 100 ? `$${Math.round(dollars).toLocaleString("en-US")}` : `$${dollars.toFixed(2)}`;
}

/** "62%", of a part and its whole. A dash with no whole. */
export function shareText(part: number, whole: number): string {
  return whole === 0 ? "–" : `${Math.round((part / whole) * 100)}%`;
}

export const KIND_LABEL: Record<BallKind, string> = {
  claude: "Claude working",
  codex: "Codex reviewing",
  checks: "Checks running",
  person: "Waiting on a person",
  limit: "Waiting on the usage limit",
  working: "Autopilot working",
  waiting: "Waiting",
};

/** The same, said of one stretch in a ticket with steps, where "waiting" is nobody's turn. */
export const WAITING_WORDS = "Waiting, nobody's turn";

export const TURN_WORDS: Record<PersonTurn, string> = {
  plan: "to approve the plan",
  question: "to answer a question",
  merge: "to merge",
  again: "to send it again",
};

/** Who, said: a login, or "not recorded" where records do not say. */
export const whoText = (who: string | null | undefined): string => who ?? "not recorded";

/** "up 3 on the 30 days before", "the same as the 30 days before". */
export function changeText(now: number, before: number, period: number, unit = ""): string {
  const change = Math.round((now - before) * 10) / 10;
  if (change === 0) return `the same as the ${period} days before`;
  return `${change > 0 ? "up" : "down"} ${Math.abs(change)}${unit} on the ${period} days before`;
}

/** "11 Nov", from an ISO day. */
export const dayText = (iso: string) =>
  new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/**
 * Claude Code's cost, as the Usage page says it for each way of paying: on a subscription it is
 * what the work would cost at API prices and nothing is charged; paid by the token it is an
 * estimate of what was charged. The two are never added: with both, each is said apart.
 */
export function costParts(cost: InsightsCost): { value: string; words: string; paid: "subscription" | "tokens" }[] {
  const atLeast = cost.missing > 0 ? "at least " : "";
  const parts: { value: string; words: string; paid: "subscription" | "tokens" }[] = [];
  if (cost.subscription !== null) parts.push({ value: `${atLeast}${moneyText(cost.subscription)}`, words: "at API prices, not charged", paid: "subscription" });
  if (cost.tokens !== null) parts.push({ value: `${atLeast}${moneyText(cost.tokens)}`, words: "paid by the token, an estimate", paid: "tokens" });
  return parts;
}

/**
 * One cost over a count (per shipped ticket), only when it was paid one way: null otherwise. When
 * some runs did not say what they cost, the total is "at least", and so is what comes from it.
 */
export function costPer(cost: InsightsCost | null, count: number): string | null {
  if (cost === null || count === 0) return null;
  const parts = [cost.subscription, cost.tokens].filter((one): one is number => one !== null);
  if (parts.length !== 1) return null;
  return `${cost.missing > 0 ? "at least " : ""}${moneyText(parts[0]! / count)}`;
}

/** A repository as people say it: its name without the owner, "backend". */
export const repoName = (repo: string): string => repo.slice(repo.indexOf("/") + 1);
