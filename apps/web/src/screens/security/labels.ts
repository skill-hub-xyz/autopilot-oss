/**
 * Security's words for the server's values, and the colour each takes. The one place they are
 * mapped, as lib/labels.ts is for the rest of the app.
 */
import type { StateChoice } from "@autopilot/core/screens";
import type { FindingBase, FindingEpss, FindingEventKind, FindingKind, FindingPackage, FindingPlace, FindingRow, FindingState, RepoImage, Severity } from "../../api/types";
import type { Tone } from "../../lib/labels";

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
  info: "Info",
};

/** Red, amber, then the pending tag's olive; low and info are grey, and the word tells them apart. */
const SEVERITY_TONE: Record<Severity, Tone> = {
  critical: "error",
  high: "attention",
  medium: "pending",
  low: "neutral",
  info: "archived",
};

const KIND_LABEL: Record<FindingKind, string> = {
  dependency: "Dependency",
  code: "Code",
  secret: "Secret",
  image: "Image",
  workflow: "Workflow",
};

/** The Repositories tab's column for each kind: what a scan counts there. */
const KIND_PLURAL: Record<FindingKind, string> = {
  dependency: "Dependencies",
  code: "Code",
  secret: "Secrets",
  image: "Images",
  workflow: "Workflows",
};

const STATE_LABEL: Record<FindingState, string> = {
  new: "New",
  ticket: "Ticket",
  fixing: "Fixing",
  fixed: "Fixed",
  accepted: "Accepted",
  dismissed: "Dismissed",
};

/**
 * A new finding waits for a person, so it takes the amber of needs input. A ticket waits its
 * turn; a pull request is work under way; fixed is done; what was set aside is grey.
 */
const STATE_TONE: Record<FindingState, Tone> = {
  new: "attention",
  ticket: "neutral",
  fixing: "primary",
  fixed: "success",
  accepted: "archived",
  dismissed: "archived",
};

const EVENT_TONE: Record<FindingEventKind, Tone> = {
  found: "attention",
  ticket: "neutral",
  pull: "primary",
  merged: "primary",
  fixed: "success",
  accepted: "archived",
  dismissed: "archived",
  reopened: "attention",
};

/** "2 dependencies", "1 in code", "1 secret": how many of a kind, inside a sentence. */
export function kindCount(kind: FindingKind, count: number): string {
  if (kind === "code") return `${count} in code`;
  const one = kind === "dependency" ? "dependency" : kind;
  const many = kind === "dependency" ? "dependencies" : `${kind}s`;
  return `${count} ${count === 1 ? one : many}`;
}

export const severityLabel = (severity: Severity): string => SEVERITY_LABEL[severity];
export const severityTone = (severity: Severity): Tone => SEVERITY_TONE[severity];
export const kindLabel = (kind: FindingKind): string => KIND_LABEL[kind];
export const kindPlural = (kind: FindingKind): string => KIND_PLURAL[kind];
export const stateLabel = (state: FindingState): string => STATE_LABEL[state];
export const stateTone = (state: FindingState): Tone => STATE_TONE[state];
export const eventTone = (kind: FindingEventKind): Tone => EVENT_TONE[kind];

/** A CVSS score as it is written: one decimal, "10.0". */
export const scoreText = (score: number): string => score.toFixed(1);

/** "2.14.1 → 2.15.0", "2.14.1, no fix yet", or what is known of the two. Null: neither is known. */
export function versionsText(found: FindingPackage["found"], fixed: FindingPackage["fixed"]): string | null {
  if (found !== null && fixed !== null) return `${found} → ${fixed}`;
  if (found !== null) return `${found}, no fix yet`;
  if (fixed !== null) return `fixed in ${fixed}`;
  return null;
}

/** The platform a base image is read for unless its FROM names another: said only when it is another. */
export const USUAL_PLATFORM = "linux/amd64";

/** "node:22-bookworm-slim", or "node:22-bookworm-slim, linux/arm64" when it is read for another platform. */
export const baseText = (base: Pick<FindingBase, "image" | "platform">): string =>
  base.platform === USUAL_PLATFORM ? base.image : `${base.image}, ${base.platform}`;

/** The mark on a CVE in a base image that no newer build of that base fixes yet. */
export const NO_BASE_FIX = "No fix in this base yet";

/** "1,100": counts that can run to thousands, read at a glance. */
const countWords = (count: number): string => count.toLocaleString("en-GB");

/**
 * What a base image brought, as the Repositories tab says it. Only a base that ships lists
 * findings, and only the ones with a fix; its other CVEs are counted, never listed. For a
 * shipping base: "14 with a fix · 55 more have no fix yet", "No fix yet for 12 critical or
 * high", "Nothing found". For a build stage: "build stage, does not ship · 705 critical or high,
 * 16 with a fix", or "... · nothing critical or high". Counts, not alerts.
 */
export function imageCountText(image: Pick<RepoImage, "found" | "ships" | "severe" | "severeFixed">): string {
  const { found, severe, severeFixed } = image;
  if (!image.ships) {
    const stage = "build stage, does not ship";
    if (severe === 0) return `${stage} · nothing critical or high`;
    return `${stage} · ${countWords(severe)} critical or high${severeFixed > 0 ? `, ${countWords(severeFixed)} with a fix` : ""}`;
  }
  const noFix = Math.max(severe - severeFixed, 0);
  if (found === 0) return noFix === 0 ? "Nothing found" : `No fix yet for ${countWords(noFix)} critical or high`;
  const listed = `${countWords(found)} with a fix`;
  return noFix === 0 ? listed : `${listed} · ${countWords(noFix)} more ${noFix === 1 ? "has" : "have"} no fix yet`;
}

/** "pom.xml:49", or the file alone. */
export const placeText = (place: FindingPlace): string => (place.line === null ? place.path : `${place.path}:${place.line}`);

/** A repository's name without its owner. */
export const repoName = (fullName: string): string => fullName.slice(fullName.indexOf("/") + 1);

/**
 * How to name repositories in a list: by name alone while they all have one owner, which then
 * says nothing; in full once there are several owners, or one name would stand for two.
 */
export function repoNamer(fullNames: readonly string[]): (fullName: string) => string {
  const owners = new Set(fullNames.map((name) => name.slice(0, Math.max(0, name.indexOf("/"))).toLowerCase()));
  return owners.size <= 1 ? repoName : (fullName) => fullName;
}

/** A day as a person reads it: "9 Feb 2027". The day is a UTC one, and is shown as that day. */
export function dayText(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** A day of the trend, short: "9 Feb". */
export function shortDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

/**
 * The State filter's choices, in words. "open" is what an address from before them asks for
 * (state=open): what needs you and what was sent, together, as the list then opened.
 */
const STATE_CHOICE_LABEL: Record<StateChoice | "open", string> = {
  need: "Needs you",
  sent: "Sent to Autopilot",
  fixed: "Fixed",
  accepted: "Accepted",
  dismissed: "Dismissed",
  all: "All",
  open: "Needs you and sent",
};

export const stateChoiceLabel = (choice: StateChoice | "open"): string => STATE_CHOICE_LABEL[choice];

/** How far the ticket of a finding sent to Autopilot is, as its row says it in place of "Ticket" or "Fixing". */
export interface TicketProgress {
  label: string;
  tone: Tone;
  /** Autopilot is at work on it now: the dot pulses. */
  working: boolean;
  /** What comes next, under the words. Null: nothing to add. */
  next: string | null;
}

const progress = (label: string, tone: Tone, next: string | null = null, working = false): TicketProgress => ({ label, tone, working, next });

/** A merged fix is proven by a scan: only that makes the finding fixed. */
export const NEXT_SCAN_CONFIRMS = "The next scan confirms it";

/**
 * How far a finding's ticket is, from what the list already has: the pull request the fix loop
 * keeps, then where Autopilot has the ticket (its status), then whether it was sent at all.
 * Null for a finding that has no ticket at work, or when nothing more than its state is known:
 * the row then says its state, "Ticket" or "Fixing", as before.
 */
export function ticketProgress(row: Pick<FindingRow, "state" | "ticket" | "pull">): TicketProgress | null {
  const { state, ticket, pull } = row;
  if (state !== "ticket" && state !== "fixing") return null;
  // The fix was merged, and the scan after still saw it: it waits on a person again.
  if (state === "ticket" && pull?.state === "merged") return progress("Fix fell short", "attention");
  if (pull?.state === "merged") return progress("Fix merged", "primary", NEXT_SCAN_CONFIRMS);
  if (pull?.state === "open") return progress("Pull request open", "primary");
  switch (ticket?.status ?? null) {
    case "agent_working":
      return progress("In progress", "primary", null, true);
    case "queued":
      return progress("Waiting to start", "neutral");
    case "needs_you":
      return progress("Pull request open", "primary");
    case "blocked":
    case "failed":
      return progress("Stopped", "attention");
    case "merged":
      return progress("Fix merged", "primary", NEXT_SCAN_CONFIRMS);
    case "done":
    case "cancelled":
      return progress(pull?.state === "closed" ? "Pull request closed" : "Ticket closed", "neutral");
    default:
      // Made in Linear, and never sent: nothing starts on it until a person does.
      return ticket?.sent === false ? progress("Not started", "neutral") : null;
  }
}

/** What a finding's state adds to its word: the ticket, the pull request, or the day it is accepted until. */
export function stateDetail(row: FindingRow): string | null {
  if (row.state === "accepted" && row.acceptedUntil !== null) return `until ${dayText(row.acceptedUntil)}`;
  const parts = [row.ticket?.key ?? null, row.pull === null ? null : `#${row.pull.number}`].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

/** What a finding is known as, first: its CVE id, or else the first of its other names. Null: it has no name but its title. */
export const leadName = (row: FindingRow): string | null => row.cve ?? row.names[0] ?? null;

/** The names beside the lead one. */
export const otherNames = (row: FindingRow): string[] => (row.cve === null ? row.names.slice(1) : row.names);

/** A share as a person reads it: "4%", "0.3%", "0%". */
function percentText(share: number): string {
  const value = Math.min(Math.max(share, 0), 1) * 100;
  if (value === 0) return "0%";
  if (value >= 1) return `${Math.round(value)}%`;
  return `${Number(value.toPrecision(1))}%`;
}

/**
 * A CVE's EPSS score in plain words: "Likely to be exploited in the next 30 days: 4% (higher
 * than 91% of CVEs)".
 */
export function epssText(epss: FindingEpss): string {
  const above = Math.min(Math.floor(Math.min(Math.max(epss.percentile, 0), 1) * 100 + 1e-9), 99);
  const rank = above >= 1 ? `higher than ${above}% of CVEs` : "among the lowest of all CVEs";
  return `Likely to be exploited in the next 30 days: ${percentText(epss.probability)} (${rank})`;
}

/**
 * Whether a finding waits on a person's decision, as Home's card counts it: critical, or high
 * and known to be exploited, and new (no ticket, not set aside). The engine counts the same
 * (needsDecision in the shared package's security folder).
 */
export const needsDecision = (row: Pick<FindingRow, "state" | "severity" | "exploited">): boolean =>
  row.state === "new" && (row.severity === "critical" || (row.severity === "high" && row.exploited === true));
