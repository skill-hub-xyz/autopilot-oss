import type { MatchBasis, MatchConfidence } from "@autopilot/core";

/**
 * Who is who in Linear, from what GitHub and Linear say of each person: never from the person's
 * own word. Each pair of a person in the team and a Linear account is scored:
 *
 * - sure: a verified GitHub email of theirs is the Linear account's email.
 * - likely: the same full name on both, after case, accents, spacing and the order of first and
 *   last name are set aside; or their public or commit email is the Linear account's email; or
 *   the Linear email, before the "@", is their GitHub login.
 *
 * A pair counts only when each is the other's one candidate: a person whom two Linear accounts
 * fit, or a Linear account that fits two people, by any rule, is matched to nobody. That is also
 * what makes each rule's "unique on both sides" hold: an email, a name or a login two people
 * share fits both of them, so neither is matched by it.
 *
 * Pure: emails come in as keyed hashes (core's emailHash), on both sides.
 */

export type EmailKind = "verified" | "public" | "commit";

/** A person in the team, as GitHub has them. */
export interface GitHubSide {
  id: number;
  login: string;
  /** Their profile name. Null: none known (they have not signed in, or set none). */
  name: string | null;
  emails: readonly { hash: string; kind: EmailKind }[];
}

/** A person in the Linear team. */
export interface LinearSide {
  id: string;
  name: string;
  displayName: string | null;
  /** Their email as its keyed hash. Null: Linear gives none. */
  emailHash: string | null;
  /** Their email's part before the "@", lower case, any "+tag" taken off. Null: no email. */
  localPart: string | null;
}

/** A person's match: one Linear account, how sure, and on what. Or nobody, with why. */
export type MatchOutcome = { account: string; confidence: MatchConfidence; basis: MatchBasis } | { none: "no-match" | "two-fit" };

/** What each rule is worth, the strongest first: a pair keeps its strongest. */
const STRENGTH: readonly MatchBasis[] = ["verified-email", "public-email", "commit-email", "name", "login"];

const BASIS_OF: Record<EmailKind, MatchBasis> = { verified: "verified-email", public: "public-email", commit: "commit-email" };

/**
 * A full name as it is compared: accents, case, punctuation and spacing taken off, the parts in
 * order. Null for fewer than two parts: one word is not a full name.
 */
export function normalName(name: string | null | undefined): string | null {
  if (!name) return null;
  const parts = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((part) => part !== "");
  return parts.length >= 2 ? parts.sort().join(" ") : null;
}

/** An email's part before the "@", as compared with a GitHub login. Null: not an email. */
export function localPartOf(email: string | null | undefined): string | null {
  const at = email?.lastIndexOf("@") ?? -1;
  if (!email || at <= 0) return null;
  const local = email.slice(0, at).trim().toLowerCase().split("+")[0] ?? "";
  return local === "" ? null : local;
}

/** Every person's match, by GitHub id. Everyone in `github` has an outcome. */
export function matchPeople(github: readonly GitHubSide[], linear: readonly LinearSide[]): Map<number, MatchOutcome> {
  // Each pair that fits, by any rule, with the strongest rule it fits by.
  const fits = new Map<number, Map<string, MatchBasis>>();
  const fitted = new Map<string, Set<number>>();
  const fit = (person: number, account: string, basis: MatchBasis) => {
    const mine = fits.get(person) ?? new Map<string, MatchBasis>();
    const before = mine.get(account);
    if (before === undefined || STRENGTH.indexOf(basis) < STRENGTH.indexOf(before)) mine.set(account, basis);
    fits.set(person, mine);
    fitted.set(account, (fitted.get(account) ?? new Set()).add(person));
  };

  const byEmail = new Map<string, string[]>();
  const byName = new Map<string, string[]>();
  const byLocal = new Map<string, string[]>();
  const add = (index: Map<string, string[]>, key: string | null, id: string) => {
    if (key !== null) index.set(key, [...(index.get(key) ?? []), id]);
  };
  for (const one of linear) {
    add(byEmail, one.emailHash, one.id);
    const names = new Set([normalName(one.name), normalName(one.displayName)]);
    for (const name of names) add(byName, name, one.id);
    add(byLocal, one.localPart, one.id);
  }

  for (const person of github) {
    for (const email of person.emails) for (const account of byEmail.get(email.hash) ?? []) fit(person.id, account, BASIS_OF[email.kind]);
    for (const account of byName.get(normalName(person.name) ?? "") ?? []) fit(person.id, account, "name");
    for (const account of byLocal.get(person.login.toLowerCase()) ?? []) fit(person.id, account, "login");
  }

  const outcomes = new Map<number, MatchOutcome>();
  for (const person of github) {
    const mine = fits.get(person.id);
    if (!mine || mine.size === 0) {
      outcomes.set(person.id, { none: "no-match" });
      continue;
    }
    const [account, basis] = [...mine.entries()][0]!;
    if (mine.size > 1 || (fitted.get(account)?.size ?? 0) > 1) {
      outcomes.set(person.id, { none: "two-fit" });
      continue;
    }
    outcomes.set(person.id, { account, basis, confidence: basis === "verified-email" ? "sure" : "likely" });
  }
  return outcomes;
}
