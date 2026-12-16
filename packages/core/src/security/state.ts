import {
  FINDING_KINDS,
  SECURITY_SAID,
  SEVERITIES,
  isOpenState,
  isWithAutopilot,
  type FindingEvent,
  type FindingKind,
  type FindingState,
  type FindingStateRequest,
  type FindingTotals,
  type Severity,
} from "../screens/security";
import { KEPT_LIMITS, type KeptFinding, type KeptPull, type KeptTicket } from "./model";
import { cleanLine, cleanText, httpsUrl } from "./text";

/**
 * How a finding moves from one state to another, in one place, so that the scan's merge, a
 * person's word, the ticket maker and the fix loop all agree:
 *
 *   new ──ticket──▶ ticket ──pull request──▶ fixing ──a look no longer sees it──▶ fixed
 *    │                 │                        │                                   │
 *    └── a person accepts the risk until a day, or says it is not a problem ───┘    │
 *                        (accepted, dismissed)                 seen again ──▶ new ◀─┘
 *
 * Only a look makes a finding fixed (merge.ts), and only a person accepts or dismisses one.
 * Every function here is pure: it gives the changed finding, or the sentence the web app's
 * contract has for the refusal (SECURITY_SAID), word for word.
 *
 * Browser-safe.
 */

const DAY_MS = 86_400_000;

const iso = (now: number) => new Date(now).toISOString();

/** The state a finding that is open is in, from what it has: a pull request that is not closed, a ticket, or neither. */
export function openState(finding: Pick<KeptFinding, "ticket" | "pull">): FindingState {
  return finding.pull && finding.pull.state !== "closed" ? "fixing" : finding.ticket ? "ticket" : "new";
}

/** When an acceptance runs out: the start of the day after its last day, in UTC. Null when it has no usable day. */
function lapsesAt(finding: Pick<KeptFinding, "accepted">): number | null {
  const until = finding.accepted ? Date.parse(`${finding.accepted.until}T00:00:00Z`) : Number.NaN;
  return Number.isFinite(until) ? until + DAY_MS : null;
}

/**
 * A finding's state now. An acceptance holds through its last day (UTC); from the day after, the
 * finding is open again, without anything having to write that down.
 */
export function stateNow(finding: Pick<KeptFinding, "state" | "accepted" | "ticket" | "pull">, now: number): FindingState {
  if (finding.state !== "accepted") return finding.state;
  const lapses = lapsesAt(finding);
  return lapses !== null && now < lapses ? "accepted" : openState(finding);
}

/** When a finding came to the state it is in now. ISO 8601. */
export function stateSince(
  finding: Pick<KeptFinding, "state" | "stateAt" | "accepted" | "ticket" | "pull">,
  now: number,
): string {
  if (finding.state !== "accepted" || stateNow(finding, now) === "accepted") return finding.stateAt;
  const lapses = lapsesAt(finding);
  return lapses === null ? finding.stateAt : iso(lapses);
}

/** Whether a finding still asks for something, now. */
export const isOpenNow = (finding: Pick<KeptFinding, "state" | "accepted" | "ticket" | "pull">, now: number): boolean =>
  isOpenState(stateNow(finding, now));

/**
 * Whether a finding's ticket is done with it: the pull request of the ticket's run was merged,
 * and the scan after the merge still saw the finding, so it went back to its ticket. A run that
 * covered several fixes may leave one it could not fix safely. Such a finding may be sent again,
 * and its new ticket takes the old one's place; the old one stays in its history.
 */
export const ticketDone = (finding: Pick<KeptFinding, "state" | "ticket" | "pull">): boolean =>
  finding.ticket !== null && finding.state === "ticket" && finding.pull?.state === "merged";

/** Whether a finding may be sent to Autopilot now: it is open, and no ticket is at work on it. */
export const canSend = (finding: Pick<KeptFinding, "state" | "accepted" | "ticket" | "pull">, now: number): boolean =>
  isOpenNow(finding, now) && (finding.ticket === null || ticketDone(finding));

/**
 * A finding whose ticket is done with it, ready for a new one (withTicket): the ticket and its
 * pull request are left to its history. Any other finding is given back as it is.
 */
export const withoutDoneTicket = (finding: KeptFinding): KeptFinding =>
  ticketDone(finding) ? { ...finding, ticket: null, pull: null } : finding;

/** A finding with one more line in its history. The oldest lines go once there are too many. */
export function withEvent(finding: KeptFinding, event: FindingEvent): KeptFinding {
  const text = cleanText(event.text, KEPT_LIMITS.step) || event.kind;
  const by = cleanLine(event.by, 100) || null;
  const history = [...finding.history, { ...event, text, by, url: httpsUrl(event.url, 2_000) }];
  return { ...finding, history: history.slice(Math.max(0, history.length - KEPT_LIMITS.history)) };
}

/**
 * A finding after a person's word, already checked (checkFindingState). Accepting and dismissing
 * are for a finding that is open now; "new" takes an acceptance or a dismissal back, and nothing
 * else. Otherwise the contract's sentence says why not.
 */
export function moveByPerson(
  finding: KeptFinding,
  request: FindingStateRequest,
  who: string,
  now: number,
): KeptFinding | string {
  const at = iso(now);
  if (request.state === "new") {
    if (finding.state !== "accepted" && finding.state !== "dismissed") return SECURITY_SAID.notSetAside;
    return withEvent(
      { ...finding, state: openState(finding), stateAt: at, accepted: null, dismissed: null },
      { at, kind: "reopened", text: "Taken back to new", by: who, url: null },
    );
  }
  if (!isOpenNow(finding, now)) return SECURITY_SAID.notOpen;
  if (request.state === "accepted") {
    return withEvent(
      {
        ...finding,
        state: "accepted",
        stateAt: at,
        accepted: { until: request.until, reason: request.reason, by: who, at },
        dismissed: null,
      },
      { at, kind: "accepted", text: `Risk accepted until ${request.until}: ${request.reason}`, by: who, url: null },
    );
  }
  return withEvent(
    { ...finding, state: "dismissed", stateAt: at, dismissed: { reason: request.reason, by: who, at }, accepted: null },
    { at, kind: "dismissed", text: `Dismissed as not a problem: ${request.reason}`, by: who, url: null },
  );
}

/** A finding once a ticket exists for it. A finding has one ticket, and only an open finding gets one. */
export function withTicket(finding: KeptFinding, ticket: KeptTicket, now: number): KeptFinding | string {
  if (finding.ticket) return SECURITY_SAID.hasTicket;
  if (!isOpenNow(finding, now)) return SECURITY_SAID.notOpen;
  const held = { ...finding, ticket, accepted: null };
  return withEvent(
    { ...held, state: openState(held), stateAt: ticket.at },
    {
      at: ticket.at,
      kind: "ticket",
      text: ticket.started ? `Ticket ${ticket.key} made and sent to Autopilot` : `Ticket ${ticket.key} made`,
      by: ticket.by,
      url: ticket.url,
    },
  );
}

/**
 * A finding once a pull request that fixes it is open. A finding that is fixed, or that already
 * has this pull request, is left as it is; one a person set aside keeps its state and notes the
 * pull request.
 */
export function withPull(finding: KeptFinding, pull: KeptPull): KeptFinding {
  if (finding.state === "fixed") return finding;
  if (finding.pull && finding.pull.repo === pull.repo && finding.pull.number === pull.number) return finding;
  const held = { ...finding, pull };
  const open = finding.state === "new" || finding.state === "ticket" || finding.state === "fixing";
  return withEvent(
    open ? { ...held, state: openState(held), stateAt: pull.at } : held,
    { at: pull.at, kind: "pull", text: `Pull request #${pull.number} opened`, by: null, url: pull.url },
  );
}

/**
 * A finding whose pull request was merged or closed. Merged, it stays as it is until a look no
 * longer sees it: only that makes it fixed. Closed without being merged, it is back with its ticket.
 */
export function pullEnded(finding: KeptFinding, ended: "merged" | "closed", now: number): KeptFinding {
  if (!finding.pull || finding.pull.state !== "open") return finding;
  const at = iso(now);
  const pull = { ...finding.pull, state: ended };
  const held = { ...finding, pull };
  if (ended === "merged") {
    return withEvent(held, { at, kind: "merged", text: `Pull request #${pull.number} merged`, by: null, url: pull.url });
  }
  return withEvent(
    finding.state === "fixing" ? { ...held, state: openState(held), stateAt: at } : held,
    { at, kind: "pull", text: `Pull request #${pull.number} was closed without being merged`, by: null, url: pull.url },
  );
}

/** How a repository's findings stand: what the lists' headers, the sidebar and the Repositories tab show. */
export interface FindingCounts extends FindingTotals {
  /** The open findings, by kind. */
  kinds: Record<FindingKind, number>;
  accepted: number;
  dismissed: number;
  fixed: number;
  /**
   * The first moment an acceptance runs out (ISO 8601): from then on these counts are stale, and
   * are counted again. Null when nothing is accepted.
   */
  staleFrom: string | null;
  /**
   * What still waits on a person's decision (needsDecision): Home's Security card. `exploited`
   * is the part of `count` known to be exploited. Left out by a summary written before it was
   * counted: then there is no card.
   */
  undecided?: { count: number; exploited: number };
}

/**
 * Whether a finding waits on a person's decision: critical, or high and known to be exploited,
 * and new as it stands now (open, with no ticket, neither accepted nor dismissed). One with a
 * ticket is in hand.
 */
export const needsDecision = (finding: Pick<KeptFinding, "severity" | "vulnerability">, state: FindingState): boolean =>
  state === "new" && (finding.severity === "critical" || (finding.severity === "high" && Boolean(finding.vulnerability?.exploited)));

const zeros = <K extends string>(keys: readonly K[]): Record<K, number> =>
  Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

export function countFindings(findings: readonly KeptFinding[], now: number): FindingCounts {
  const open: Record<Severity, number> = zeros(SEVERITIES);
  const sent: Record<Severity, number> = zeros(SEVERITIES);
  const kinds: Record<FindingKind, number> = zeros(FINDING_KINDS);
  const undecided = { count: 0, exploited: 0 };
  const counts: FindingCounts = { open, sent, kinds, exploited: 0, accepted: 0, dismissed: 0, fixed: 0, staleFrom: null, undecided };
  for (const finding of findings) {
    const state = stateNow(finding, now);
    if (needsDecision(finding, state)) {
      undecided.count += 1;
      if (finding.vulnerability?.exploited) undecided.exploited += 1;
    }
    if (isOpenState(state)) {
      open[finding.severity] += 1;
      if (isWithAutopilot({ state, pull: finding.pull })) sent[finding.severity] += 1;
      kinds[finding.kind] += 1;
      if (finding.vulnerability?.exploited) counts.exploited += 1;
    } else if (state === "accepted") {
      counts.accepted += 1;
      const lapses = lapsesAt(finding);
      if (lapses !== null && (counts.staleFrom === null || iso(lapses) < counts.staleFrom)) counts.staleFrom = iso(lapses);
    } else if (state === "dismissed") counts.dismissed += 1;
    else counts.fixed += 1;
  }
  return counts;
}
