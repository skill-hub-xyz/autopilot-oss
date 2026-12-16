import {
  SECURITY_LIMITS,
  SEVERITIES,
  isRecord,
  type HomeSecurity,
  type PushAlert,
  type Severity,
  type TrendPoint,
} from "@autopilot/core";
import { SECURITY_KEYS, needsDecision, stateNow, type KeptFinding, type SummaryDoc } from "@autopilot/core/security";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { clip, sendAlert } from "../alerts/push";
import type { AfterMerge, Merged } from "./hooks";
import { changeDoc, readDoc, readSummary } from "./store";

/**
 * Telling people, and how the open findings moved.
 *
 * After every merge: a new critical finding (applied.fresh, and applied.back for one that is
 * open again) is alerted, and the day's line of the trend is written (SECURITY_KEYS.trend):
 * what is open by severity, in every repository, and how many were found and fixed that day.
 *
 * - One alert a merge, however many findings it brought: a first scan does not ring a hundred
 *   times. A known-exploited high finding counts as critical here. The alert goes the one way
 *   Autopilot sends alerts (alerts/push.ts) to every browser that takes them. One finding opens
 *   its page; several open Security cut to their repository. An alert says nothing of a
 *   secret: not its rule's words, not its file.
 * - The trend keeps one line a day (UTC), the last write of the day standing for the day:
 *   what is open after that merge, across every repository (the summary, with this
 *   repository's counts as the merge left them), and what that day's merges found and fixed,
 *   added up. At most SECURITY_LIMITS.trendDays lines are kept.
 * - Neither may fail the merge, nor the other: what fails is noted.
 *
 * Home's card (homeSecurity) counts what waits on a decision, from the summary alone: one read, and none of it fails
 * Home.
 */
export const noteMerge: AfterMerge = async (deps, merged) => {
  try {
    await alertMerge(deps, merged);
  } catch (error) {
    deps.recent.note("security", `the alert for ${merged.pass.repo} was not sent: ${safeReason(error)}`);
  }
  try {
    await keepTrend(deps, merged);
  } catch (error) {
    deps.recent.note("security", `the trend was not written after ${merged.pass.repo}: ${safeReason(error)}`);
  }
};


/** What a finding is called in an alert. A secret is only said to be one. */
function nameOf(finding: KeptFinding): string {
  if (finding.kind === "secret") return "a leaked secret";
  const vulnerability = finding.vulnerability;
  if (vulnerability) return vulnerability.cve ?? vulnerability.id;
  return finding.title;
}

/** The most names an alert lists. */
const NAMES = 3;

/** The alert for what a merge brought that is pressing. Null when it brought nothing pressing. */
export function mergeAlert(merged: Merged, now: number): Omit<PushAlert, "v"> | null {
  const { pass, applied } = merged;
  // Critical, or high and known to be exploited, and waiting on a person: what Home's card counts too.
  const pressing = [...applied.fresh, ...applied.back].filter((finding) => needsDecision(finding, stateNow(finding, now)));
  if (pressing.length === 0) return null;
  const one = pressing.length === 1 ? pressing[0]! : null;
  const names = [...new Set(pressing.map(nameOf))];
  const listed = names.slice(0, NAMES).join(", ");
  const more = names.length > NAMES ? ` and ${names.length - NAMES} more` : "";
  const exploited = pressing.filter((finding) => finding.vulnerability?.exploited).length;
  const known = exploited === 0 ? "" : exploited === pressing.length ? " Known to be exploited." : ` ${exploited} known to be exploited.`;
  const body =
    one !== null && one.kind !== "secret" && one.vulnerability
      ? `${nameOf(one)}: ${one.title}.${known}`
      : `${listed.charAt(0).toUpperCase()}${listed.slice(1)}${more}.${known}`;
  return {
    id: `security:${pass.repoId}:${pass.scan ?? pass.at}`,
    title: clip(
      one !== null ? `New critical finding in ${pass.repo}` : `${pressing.length} new critical findings in ${pass.repo}`,
      120,
    ),
    body: clip(body, 300),
    path: one !== null ? `/security/findings/${encodeURIComponent(one.id)}` : `/security?${new URLSearchParams({ repo: pass.repo })}`,
  };
}

/** Autopilot's own https address, for the push services: null when it is not known yet. */
function contactOf(deps: Deps): string | null {
  const own = deps.publicBaseUrl ?? deps.webMemory.callbackBase ?? null;
  return own !== null && own.startsWith("https://") ? own.replace(/\/+$/, "") : null;
}

async function alertMerge(deps: Deps, merged: Merged): Promise<void> {
  const alert = mergeAlert(merged, deps.now());
  if (alert === null) return;
  const contact = contactOf(deps);
  if (contact === null) {
    deps.recent.note("security", `${alert.id} not sent: Autopilot's own address is not known yet`);
    return;
  }
  await sendAlert(deps, alert, contact);
}

/** config/security/trend.json */
interface TrendDoc {
  v: 1;
  /** Oldest first, one a day. */
  days: TrendPoint[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

function readPoint(value: unknown): TrendPoint | null {
  if (!isRecord(value) || typeof value.day !== "string" || !DAY.test(value.day) || !isRecord(value.open)) return null;
  const open = value.open;
  if (!SEVERITIES.every((severity) => isCount(open[severity])) || !isCount(value.found) || !isCount(value.fixed)) return null;
  return {
    day: value.day,
    open: Object.fromEntries(SEVERITIES.map((severity) => [severity, open[severity]])) as Record<Severity, number>,
    found: value.found,
    fixed: value.fixed,
  };
}

/** The trend as kept. Nothing kept, or what is not one, is no days: the next merge starts it again. */
function readTrendDoc(value: unknown): TrendDoc {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.days)) return { v: 1, days: [] };
  const days = value.days.map(readPoint).filter((point): point is TrendPoint => point !== null);
  days.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return { v: 1, days: days.filter((point, index) => days[index + 1]?.day !== point.day).slice(-SECURITY_LIMITS.trendDays) };
}

/** What is open in every repository, by severity: the summary, with this repository as the merge left it. */
function openNow(summary: SummaryDoc, merged: Merged): Record<Severity, number> {
  const open = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0])) as Record<Severity, number>;
  const counts = Object.entries(summary.repositories)
    .filter(([id]) => id !== String(merged.pass.repoId))
    .map(([, entry]) => entry.counts)
    .concat([merged.applied.counts]);
  for (const one of counts) {
    if (one === null) continue;
    for (const severity of SEVERITIES) open[severity] += isCount(one.open[severity]) ? one.open[severity] : 0;
  }
  return open;
}

async function keepTrend(deps: Deps, merged: Merged): Promise<void> {
  const open = openNow(await readSummary(deps), merged);
  const day = new Date(deps.now()).toISOString().slice(0, 10);
  const found = merged.applied.fresh.length + merged.applied.back.length;
  const fixed = merged.applied.fixed.length;
  await changeDoc(deps, SECURITY_KEYS.trend, readTrendDoc, (doc): TrendDoc => {
    const today = doc.days.find((point) => point.day === day);
    const point: TrendPoint = { day, open, found: (today?.found ?? 0) + found, fixed: (today?.fixed ?? 0) + fixed };
    const days = [...doc.days.filter((one) => one.day !== day), point].sort((a, b) => (a.day < b.day ? -1 : 1));
    return { v: 1, days: days.slice(-SECURITY_LIMITS.trendDays) };
  });
}

/**
 * The trend the list shows: one line a day, oldest first, at most SECURITY_LIMITS.trendDays.
 * Without a bucket, or when it cannot be read, there is none: the list goes on without it.
 */
export async function trendOf(deps: Deps): Promise<TrendPoint[]> {
  if (!deps.ui.security.objects) return [];
  try {
    return (await readDoc(deps, SECURITY_KEYS.trend, readTrendDoc)).days;
  } catch (error) {
    deps.recent.note("security", `the trend could not be read: ${safeReason(error)}`);
    return [];
  }
}

/**
 * Home's Security card: the findings that wait on a person's decision, each once, the part of
 * them known to be exploited, and in how many repositories, from the summary (one read).
 * Undefined when there are none, without a bucket, when the summary cannot be read, and for a
 * repository whose counts are from before they were counted: Home goes on without the card.
 */
export async function homeSecurity(deps: Deps): Promise<HomeSecurity | undefined> {
  if (!deps.ui.security.objects) return undefined;
  let summary: SummaryDoc;
  try {
    summary = await readSummary(deps);
  } catch (error) {
    deps.recent.note("security", `Home's card could not read the summary: ${safeReason(error)}`);
    return undefined;
  }
  let count = 0;
  let exploited = 0;
  let repos = 0;
  for (const entry of Object.values(summary.repositories)) {
    const undecided = entry.counts?.undecided;
    if (!undecided || undecided.count === 0) continue;
    count += undecided.count;
    exploited += undecided.exploited;
    repos += 1;
  }
  return count > 0 ? { count, exploited, repos } : undefined;
}
