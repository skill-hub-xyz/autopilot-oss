import { URGENT_SEVERITIES, isRecord } from "@autopilot/core";
import { SECURITY_KEYS, isOpenNow, repoIdOfFinding, type KeptFinding } from "@autopilot/core/security";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { ticketFinding } from "./actions";
import type { AfterMerge, TickStep } from "./hooks";
import { changeDoc, readDoc, readSettings } from "./store";
import { bySeverity } from "./ticket-text";

/**
 * The rule that makes a ticket by itself for each new critical or high finding, when a person has
 * turned it on in Settings (KeptSettings.autoTicket). Called after every merge with what the merge
 * found.
 *
 * The ticket is only made: nothing starts on it until a person says so. One ticket covers
 * every finding one change fixes (KeptFinding.fixKey), and is made once however often the rule
 * is called for it (deps.ui.ops.tickets takes an id made from what the ticket is for). A first
 * scan may find hundreds: a call makes a few, and the tick's step makes the rest.
 *
 * What waits is kept at TICKET_RULE_KEY, one finding for each fix. The tick's step (called from
 * the fix loop's) makes a few each minute, and lets a fix go
 * after a few failed tries. Turned off, the rule makes nothing more and forgets what waits.
 */

/** The tickets the rule has still to make. */
export const TICKET_RULE_KEY = SECURITY_KEYS.ticketRule;

export interface Waiting {
  /** One finding of the fix: the ticket covers its fellows too. */
  findingId: string;
  /** owner/name, for what is noted. */
  repo: string;
  /** ISO 8601 */
  at: string;
  /** Failed tries so far. */
  tries: number;
}

export interface TicketRuleDoc {
  v: 1;
  waiting: Waiting[];
}

/** Tickets made after one merge, and on one tick. */
export const AFTER_MERGE = 3;
export const PER_TICK = 5;
/** Tries before a ticket the rule could not make is let go. */
export const TRIES = 5;
/** The most fixes that wait. */
export const MAX_WAITING = 2_000;

const readWaiting = (value: unknown): Waiting | null =>
  isRecord(value) && typeof value.findingId === "string" && repoIdOfFinding(value.findingId) !== null
    ? {
        findingId: value.findingId,
        repo: typeof value.repo === "string" ? value.repo : "",
        at: typeof value.at === "string" ? value.at : new Date(0).toISOString(),
        tries: typeof value.tries === "number" && value.tries > 0 ? Math.floor(value.tries) : 0,
      }
    : null;

export function readTicketRuleDoc(value: unknown): TicketRuleDoc {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.waiting)) return { v: 1, waiting: [] };
  return { v: 1, waiting: value.waiting.map(readWaiting).filter((one): one is Waiting => one !== null) };
}

/** The web app's address, for the links in a ticket. Null while the web app is off. */
const originOf = (deps: Deps): string | null => (deps.env.web.state === "on" ? deps.env.web.config.origin : null);

/**
 * Makes the ticket for one finding, as the rule. True: done, made or not needed any more (the
 * finding has a ticket, or is not open, or is gone). False: Linear failed, to be tried again.
 */
async function makeOne(deps: Deps, findingId: string): Promise<boolean> {
  try {
    const made = await ticketFinding(deps, { findingId, by: null, origin: originOf(deps) });
    if (!("refused" in made) && made.made) deps.recent.note("security", `the ticket rule made ${made.ticket.key} for ${findingId}`);
    return true;
  } catch (error) {
    deps.recent.note("security", `the ticket rule could not make a ticket for ${findingId}: ${safeReason(error)}`);
    return false;
  }
}

/** One finding for each fix among those given, the most severe first: what the rule acts on. */
export function fixesToTicket(findings: readonly KeptFinding[], now: number): KeptFinding[] {
  const seen = new Set<string>();
  return bySeverity(findings).filter((finding) => {
    if (!URGENT_SEVERITIES.includes(finding.severity) || finding.ticket || !isOpenNow(finding, now)) return false;
    if (seen.has(finding.fixKey)) return false;
    seen.add(finding.fixKey);
    return true;
  });
}

export const ticketRule: AfterMerge = async (deps, merged) => {
  const fixes = fixesToTicket([...merged.applied.fresh, ...merged.applied.back], deps.now());
  if (fixes.length === 0) return;
  if (!(await readSettings(deps)).autoTicket.on) return;
  const later: Waiting[] = [];
  const at = new Date(deps.now()).toISOString();
  for (const [index, finding] of fixes.entries()) {
    const done = index < AFTER_MERGE && (await makeOne(deps, finding.id));
    if (!done) later.push({ findingId: finding.id, repo: finding.repo, at, tries: index < AFTER_MERGE ? 1 : 0 });
  }
  if (later.length === 0) return;
  await changeDoc(deps, TICKET_RULE_KEY, readTicketRuleDoc, (doc): TicketRuleDoc | null => {
    const there = new Set(doc.waiting.map((one) => one.findingId));
    const added = later.filter((one) => !there.has(one.findingId));
    if (added.length === 0) return null;
    return { v: 1, waiting: [...doc.waiting, ...added].slice(0, MAX_WAITING) };
  });
};

/** On the tick: a few of the tickets that wait. "" when none waits. */
export const ticketRuleStep: TickStep = async (deps) => {
  const { waiting } = await readDoc(deps, TICKET_RULE_KEY, readTicketRuleDoc);
  if (waiting.length === 0) return "";
  if (!(await readSettings(deps)).autoTicket.on) {
    await changeDoc(deps, TICKET_RULE_KEY, readTicketRuleDoc, (doc): TicketRuleDoc | null => (doc.waiting.length === 0 ? null : { v: 1, waiting: [] }));
    return `the ticket rule is off: ${waiting.length} waiting let go`;
  }
  const outcome = new Map<string, boolean>();
  for (const one of waiting.slice(0, PER_TICK)) outcome.set(one.findingId, await makeOne(deps, one.findingId));
  await changeDoc(deps, TICKET_RULE_KEY, readTicketRuleDoc, (doc): TicketRuleDoc => ({
    v: 1,
    waiting: doc.waiting.flatMap((one) => {
      const done = outcome.get(one.findingId);
      if (done === undefined) return [one];
      return done || one.tries + 1 >= TRIES ? [] : [{ ...one, tries: one.tries + 1 }];
    }),
  }));
  for (const one of waiting.slice(0, PER_TICK)) {
    if (outcome.get(one.findingId) === false && one.tries + 1 >= TRIES) {
      deps.recent.note("security", `the ticket rule let go of ${one.findingId} in ${one.repo} after ${TRIES} tries`);
    }
  }
  const done = [...outcome.values()].filter(Boolean).length;
  return done > 0 ? `the ticket rule saw to ${done} waiting` : "";
};
