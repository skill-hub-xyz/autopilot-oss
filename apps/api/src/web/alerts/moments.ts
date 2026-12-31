import { createHash, randomUUID } from "node:crypto";
import { isRecord, type FeatureDetail, type HomeScreen, type PushAlert, type TicketGate } from "@autopilot/core";
import { safeReason } from "../../errors";
import { loadHome, questionsIn } from "../../home";
import { readNote, type NoteKind } from "../../messages";
import type { Deps } from "../../ports";
import { promisesRestart } from "../../restart";
import type { TaggedObjects } from "../ops/port";
import { PUSH_LIST_KEY, clip, deliverAlert, savedBrowsers } from "./push";

/**
 * The alerts besides Claude's asks (docs/alerts.md). The rule: whatever newly puts a ticket under
 * "Needs you" with nobody at the screen alerts once. A run that stopped and waits on a person
 * without having asked, a run that changed nothing, a start that was refused or could not be
 * made, and a ticket that is ready to merge. Claude's asks (push.ts) are sent where they are made,
 * and given as these are (alertOnce). All go through the one send (deliverAlert), so only
 * to the browsers of people who may use Autopilot, and each is given once: it is claimed first,
 * for a minute (ALERT_LEASE_MS), with a write over the version read of one small list in the
 * bucket (ALERTED_KEY), however many copies of the function see it. It counts as given once a
 * push service took it, or there was nobody to send it to; one that no push service took is
 * tried again by the tick each minute, for ALERT_RETRY_MS (retryAlerts).
 *
 * A stop is sent where its note is written: the worker's last call (POST /runs/result), whoever
 * finds its task stopped without a word (endStopped in watch.ts), or the start of a run (start.ts,
 * next.ts). A ticket becomes ready to merge with nobody calling Autopilot (its checks end on
 * GitHub), so the tick looks each minute (watchReady).
 */

/** What was alerted, when the tick last looked for tickets ready to merge, and when it asked about each. */
export const ALERTED_KEY = "config/alerted.json";
/** The most alerts kept in that list: a stop or a commit is not alerted of again once it is this far back. */
export const ALERTED_KEPT = 300;

/**
 * The run endings that alert nobody. A run's every other ending that is not a finish (a pull
 * request, a plan) waits on a person, and alerts once it is final: not while Autopilot starts it
 * again by itself, and not when Claude asked, which alerted already.
 *
 * - "stopped": a person pressed Stop.
 * - "pull_over": its pull request was merged or closed on GitHub, so Autopilot stopped the run:
 *   finished business.
 *
 * Add a kind here to keep it quiet.
 */
export const QUIET_STOPS: readonly NoteKind[] = ["stopped", "pull_over"];

/** Endings that are a finish, not a stop: a pull request, or a plan whose parts come next. */
const FINISHES: readonly NoteKind[] = ["pr_opened", "planned"];

/** Starts not made that put nothing under "Needs you": a run goes already, or the plan's pull requests wait on a merge. */
const NOT_WAITING: readonly NoteKind[] = ["already_running", "plan_waiting"];

/** Why a run stopped, in a few words, by the kind of its note. */
const WHY: Partial<Record<NoteKind, string>> = {
  blocked: "The run ended without pushing anything.",
  no_plan: "Claude could not pick the repository for the ticket.",
  timed_out: "The run stopped at its time limit.",
  failed: "The run could not finish.",
  interrupted: "AWS stopped the run before it finished.",
  worker_not_started: "The run's worker did not start.",
  worker_quiet: "The run stopped without reporting a result.",
};

const featurePath = (key: string) => `/features/${encodeURIComponent(key)}`;
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * The alert for a note Autopilot wrote on a ticket, or null when it alerts nobody: it is not an
 * ending or a start not made, it is one of QUIET_STOPS, it asked Claude's questions (alerted as an
 * ask), Autopilot starts the run again by itself, or the ticket goes on (`goesOn`: a run that
 * changed nothing while a part of its plan comes next, or a pull request waits).
 *
 * A start not made is alerted whoever asked for it: a press in the web app adds the label in
 * Linear, as a person in Linear does, and the start cannot tell the two apart. A start a person
 * called off by taking the label off is not.
 */
export function stopAlert(ticketKey: string, comment: string, context: { goesOn?: boolean } = {}): Omit<PushAlert, "v"> | null {
  const note = readNote(comment);
  if (!note) return null;
  const path = featurePath(ticketKey);
  if (note.state === "did not start") {
    if (NOT_WAITING.includes(note.kind) || /no longer carries the /.test(note.headline)) return null;
    const why = /^did not start: (.+)$/.exec(note.headline)?.[1];
    return {
      id: `start:${note.runId}`,
      title: clip(`${ticketKey} did not start`, 120),
      body: clip(`${why ? sentence(why) : "Autopilot could not start the run."} Open the ticket to see why.`, 300),
      path,
    };
  }
  if (note.state !== "ended") return null;
  if (FINISHES.includes(note.kind) || QUIET_STOPS.includes(note.kind)) return null;
  if (questionsIn(comment).length > 0 || promisesRestart(comment)) return null;
  if (note.kind === "no_changes") {
    if (context.goesOn) return null;
    return {
      id: `stop:${note.runId}`,
      title: clip(`Nothing changed on ${ticketKey}`, 120),
      body: `The run on ${ticketKey} finished without changing anything. Open the ticket to see why and try again.`,
      path,
    };
  }
  return {
    id: `stop:${note.runId}`,
    title: clip(`A run stopped on ${ticketKey}`, 120),
    body: `${note.kind === "interrupted" && note.by === "install" ? "Autopilot was stopped or upgraded before the run finished." : (WHY[note.kind] ?? "The run stopped.")} Open the ticket to see why and try again.`,
    path,
  };
}

/** The alert for a ticket whose every open pull request may be merged now, at these commits. */
export function readyAlert(ticketKey: string, ticketTitle: string, commits: readonly string[], checksFailed: boolean): Omit<PushAlert, "v"> {
  const hash = createHash("sha256").update([...commits].sort().join("\n")).digest("hex").slice(0, 16);
  return {
    id: `merge:${ticketKey}:${hash}`,
    title: clip(`${ticketKey} is ready to merge`, 120),
    body: clip(checksFailed ? `${ticketTitle} A check failed: look before you merge.` : ticketTitle || "Open Autopilot to merge it.", 300),
    path: featurePath(ticketKey),
  };
}

/** How long one copy of the function holds an alert it is sending: another may take it over after. */
export const ALERT_LEASE_MS = 60_000;
/** How long an alert no push service took is tried again: after that it is about something long past. */
export const ALERT_RETRY_MS = 10 * 60_000;

/** No alert is tried again once the tick's retries have taken this long: the rest wait for the next minute. */
export const RETRY_BUDGET_MS = 10_000;

/** An alert claimed and not given yet: being sent, or to be tried again. */
interface Pending {
  alert: Omit<PushAlert, "v">;
  /** Autopilot's own address, for the push services (contactHere). */
  contact: string;
  /** ISO 8601: when it was first claimed. */
  since: string;
  /** ISO 8601: until when the copy that claimed it last holds it. */
  until: string;
  /** The accounts it is for, by GitHub's number. Left out: whoever's view holds its ticket. */
  to?: number[];
}

/** The list in the bucket. */
interface Alerted {
  v: 1;
  /** The alerts given, or given up, oldest first. */
  ids: string[];
  /** The alerts claimed and not given yet, by id. Left out by versions before 2026-12-12. */
  pending?: Record<string, Pending>;
  /** ISO 8601: when the tick last looked for tickets ready to merge. Left out before it first did. */
  looked?: string;
  /** When the tick last read each waiting ticket's page, by its card's id: what a copy that just started goes by. */
  asked?: Record<string, Asked>;
}

/** The last read of one waiting ticket's page. */
export interface Asked {
  /** ISO 8601 */
  at: string;
  /** What the open pull requests' list said then: their commits, checks and drafts (signatureOf). Null when it could not be read. */
  sig: string | null;
  /** Whether the page offered "Merge feature". */
  ready: boolean;
}

function readAsked(value: unknown): Record<string, Asked> {
  const asked: Record<string, Asked> = {};
  if (!isRecord(value)) return asked;
  for (const [id, entry] of Object.entries(value)) {
    if (!isRecord(entry) || typeof entry.at !== "string" || typeof entry.ready !== "boolean") continue;
    asked[id] = { at: entry.at, sig: typeof entry.sig === "string" ? entry.sig : null, ready: entry.ready };
  }
  return asked;
}

function readPending(value: unknown): Record<string, Pending> {
  const pending: Record<string, Pending> = {};
  if (!isRecord(value)) return pending;
  const text = (item: unknown): item is string => typeof item === "string";
  for (const [id, entry] of Object.entries(value)) {
    if (!isRecord(entry) || !text(entry.contact) || !text(entry.since) || !text(entry.until) || !isRecord(entry.alert)) continue;
    const { id: alertId, title, body, path } = entry.alert;
    if (alertId !== id || !text(title) || !text(body) || !text(path)) continue;
    const to = Array.isArray(entry.to) ? entry.to.filter((one): one is number => typeof one === "number") : undefined;
    pending[id] = { alert: { id, title, body, path }, contact: entry.contact, since: entry.since, until: entry.until, ...(to ? { to } : {}) };
  }
  return pending;
}

function readAlerted(value: unknown): Alerted {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.ids)) return { v: 1, ids: [] };
  const ids = value.ids.filter((id): id is string => typeof id === "string");
  return {
    v: 1,
    ids,
    ...(value.pending !== undefined ? { pending: readPending(value.pending) } : {}),
    ...(typeof value.looked === "string" ? { looked: value.looked } : {}),
    ...(value.asked !== undefined ? { asked: readAsked(value.asked) } : {}),
  };
}

/**
 * Changes the list over the version read, and tries again when another copy wrote first.
 * `change` gives the new list, or null to write nothing. Gives what `change` last gave.
 */
async function changeAlerted<T>(
  objects: TaggedObjects,
  change: (alerted: Alerted) => { next: Alerted | null; out: T },
): Promise<T> {
  for (let tries = 0; tries < 5; tries++) {
    const read = await objects.getJsonTagged(ALERTED_KEY);
    const { next, out } = change(readAlerted(read?.value ?? null));
    if (next === null) return out;
    // Each write is its own, even of the same list: a copy that wrote second must not take it for its own.
    const kept = { ...next, ids: next.ids.slice(-ALERTED_KEPT), write: randomUUID() };
    const wrote = await objects.putJsonIf(ALERTED_KEY, kept, read ? { ifMatch: read.etag } : { ifNoneMatch: "*" });
    if (wrote !== null) return out;
  }
  throw new Error(`${ALERTED_KEY} kept changing under this write`);
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Whether an alert is given, or held by a copy of the function that is sending it. */
const isTaken = (alerted: Alerted, id: string, nowMs: number): boolean => {
  if (alerted.ids.includes(id)) return true;
  const held = alerted.pending?.[id];
  return held !== undefined && Date.parse(held.until) > nowMs;
};

/** The list with an alert held from now, for ALERT_LEASE_MS: since when it is tried is kept, and whom it is for. */
const holding = (alerted: Alerted, alert: Omit<PushAlert, "v">, contact: string, nowMs: number, to?: readonly number[]): Alerted => {
  const since = alerted.pending?.[alert.id]?.since ?? iso(nowMs);
  const held: Pending = { alert, contact, since, until: iso(nowMs + ALERT_LEASE_MS), ...(to ? { to: [...to] } : {}) };
  return { ...alerted, pending: { ...alerted.pending, [alert.id]: held } };
};

/**
 * Claims one alert: true for the one caller that is to send it now, false when it was given, or
 * another copy holds it. A claim runs out after ALERT_LEASE_MS, so one whose copy died is taken over.
 */
export async function claimAlert(objects: TaggedObjects, alert: Omit<PushAlert, "v">, contact: string, nowMs: number, to?: readonly number[]): Promise<boolean> {
  return await changeAlerted(objects, (alerted) =>
    isTaken(alerted, alert.id, nowMs) ? { next: null, out: false } : { next: holding(alerted, alert, contact, nowMs, to), out: true },
  );
}

/** Writes what came of a claimed alert: given (or given up) is kept for good; not given is let go, for the tick to try again. */
async function settleAlert(objects: TaggedObjects, id: string, given: boolean, nowMs: number): Promise<void> {
  await changeAlerted(objects, (alerted) => {
    const { [id]: held, ...rest } = alerted.pending ?? {};
    if (given) return { next: { ...alerted, ids: alerted.ids.includes(id) ? alerted.ids : [...alerted.ids, id], pending: rest }, out: undefined };
    if (held === undefined) return { next: null, out: undefined };
    return { next: { ...alerted, pending: { ...rest, [id]: { ...held, until: iso(nowMs) } } }, out: undefined };
  });
}

/** Sends an alert this copy claimed, and keeps what came of it. True when it was given. Never throws. */
export async function sendClaimed(deps: Deps, objects: TaggedObjects, alert: Omit<PushAlert, "v">, contact: string, to?: readonly number[]): Promise<boolean> {
  const given = await deliverAlert(deps, alert, contact, to);
  try {
    await settleAlert(objects, alert.id, given, deps.now());
  } catch (error) {
    deps.recent.note("push", `${alert.id}: what came of it was not kept: ${safeReason(error)}`);
  }
  return given;
}

/**
 * The tick's second try at alerts no push service took (each minute): each one no copy holds is
 * claimed and sent again, until ALERT_RETRY_MS after it was first claimed; then it is given up,
 * and said in the recent notes. None is tried once this tick's tries have taken RETRY_BUDGET_MS:
 * the tick has a minute for everything, and each send may take PUSH_TIMEOUT_MS. Gives what it sent, for the tick's outcome: empty when nothing
 * was given. Never throws.
 */
export async function retryAlerts(deps: Deps): Promise<string> {
  const objects = deps.ui.alerts.objects;
  if (!objects) return "";
  const given: string[] = [];
  const began = deps.now();
  try {
    const pending = readAlerted((await objects.getJsonTagged(ALERTED_KEY))?.value ?? null).pending ?? {};
    for (const entry of Object.values(pending)) {
      const now = deps.now();
      if (now - began >= RETRY_BUDGET_MS) break;
      if (Date.parse(entry.until) > now) continue;
      const since = Date.parse(entry.since);
      if (!Number.isFinite(since) || now - since >= ALERT_RETRY_MS) {
        const dropped = await changeAlerted(objects, (alerted) => {
          const held = alerted.pending?.[entry.alert.id];
          if (held === undefined || Date.parse(held.until) > now) return { next: null, out: false };
          const { [entry.alert.id]: _gone, ...rest } = alerted.pending ?? {};
          return { next: { ...alerted, ids: [...alerted.ids, entry.alert.id], pending: rest }, out: true };
        });
        if (dropped) deps.recent.note("push", `${entry.alert.id} given up: no push service took it in ${ALERT_RETRY_MS / 60_000} minutes`);
        continue;
      }
      if (!(await claimAlert(objects, entry.alert, entry.contact, now, entry.to))) continue;
      if (await sendClaimed(deps, objects, entry.alert, entry.contact, entry.to)) given.push(entry.alert.id);
    }
  } catch (error) {
    deps.recent.note("push", `the alerts to try again could not be read: ${safeReason(error)}`);
  }
  return given.length === 0 ? "" : `alerted ${given.join(", ")} again`;
}

/** Whether any browser takes alerts: when none does, nothing is looked at. */
export async function anyBrowser(objects: TaggedObjects): Promise<boolean> {
  return (savedBrowsers((await objects.getJsonTagged(PUSH_LIST_KEY))?.value ?? null) ?? []).length > 0;
}

/** Autopilot's own https address, for the push services (contactOf): this function's, or the web app's. */
export function contactHere(deps: Deps, own?: string): string | null {
  return own ?? deps.publicBaseUrl ?? deps.webMemory.callbackBase ?? (deps.env.web.state === "on" ? deps.env.web.config.origin : null);
}

/**
 * Sends an alert once, and keeps it to try again: it is claimed first, so it is given once however
 * many copies of the function, or calls from one worker, send it; one not given is tried again by
 * the tick (retryAlerts). `to` as for deliverAlert. True when it was given now. Never throws: an
 * alert that cannot be claimed is noted.
 */
export async function alertOnce(deps: Deps, alert: Omit<PushAlert, "v">, contact: string | null, to?: readonly number[]): Promise<boolean> {
  const objects = deps.ui.alerts.objects;
  if (!objects || contact === null) return false;
  try {
    // A list that cannot be read now does not end the alert: it is claimed, and the delivery
    // keeps it to try again. Only a list that names no browser ends it here.
    if (!(await anyBrowser(objects).catch(() => true))) return false;
    if (!(await claimAlert(objects, alert, contact, deps.now(), to))) return false;
    return await sendClaimed(deps, objects, alert, contact, to);
  } catch (error) {
    deps.recent.note("push", `${alert.id} was not alerted: ${safeReason(error)}`);
    return false;
  }
}

/**
 * A run's ending note was written on its ticket: when it is a stop that waits on a person, every
 * browser that takes alerts is told, once (alertOnce). Never throws: an alert that does not go out is noted.
 */
export async function alertStop(
  deps: Deps,
  ending: { ticketKey: string | (() => Promise<string | null>); comment: string; byPerson?: boolean; goesOn?: boolean },
  contact: string | null,
): Promise<void> {
  if (!deps.ui.alerts.objects || contact === null || ending.byPerson) return;
  let alert: Omit<PushAlert, "v"> | null;
  try {
    const key = typeof ending.ticketKey === "string" ? ending.ticketKey : await ending.ticketKey();
    alert = key === null ? null : stopAlert(key, ending.comment, { goesOn: ending.goesOn });
  } catch (error) {
    deps.recent.note("push", `a stop was not alerted: ${safeReason(error)}`);
    return;
  }
  if (alert !== null) await alertOnce(deps, alert, contact);
}

/** How long the tick may go without looking before what waits is taken as already waiting: a fresh start. */
export const LOOK_GAP_MS = 10 * 60_000;
/** The most ticket pages one tick reads: the function has a minute, and a page is its heaviest read. */
export const PAGES_PER_TICK = 3;
/** No page read is started once the look has taken this long: the rest wait for the next minutes. */
export const LOOK_BUDGET_MS = 10_000;

const MINUTE = 60_000;

/**
 * How long after its last read a waiting ticket's page is read again, by how long it has waited
 * on a merge. One not ready yet (checks running, no verdict): each minute in its first half hour,
 * every five minutes until two hours, then every half hour. One that was offered to merge can only
 * become ready again through a new commit, which its list shows (signatureOf) without a page read:
 * it is read again only then, or, while its list cannot be read, every five minutes until two
 * hours and every half hour after.
 */
export function askAgainAfter(entry: Pick<Asked, "ready" | "sig">, waitedMs: number): number | null {
  if (entry.ready && entry.sig !== null) return null;
  if (!entry.ready && waitedMs < 30 * MINUTE) return MINUTE;
  return waitedMs < 120 * MINUTE ? 5 * MINUTE : 30 * MINUTE;
}

/** What the tick needs to look for tickets ready to merge. Tests give their own. */
export interface ReadyLook {
  home: (deps: Deps) => Promise<Pick<HomeScreen, "gates">>;
  /**
   * What the open pull requests a card waits on are now, from the lists Home reads anyway: their
   * commits, checks and drafts. It changes when the page may say something new. Null when a list
   * could not be read.
   */
  signature: (deps: Deps, gate: TicketGate) => Promise<string | null>;
  /** What the ticket's page offers to merge: one entry per open pull request, or none. Null when it cannot be read. */
  offer: (deps: Deps, key: string) => Promise<FeatureDetail["can"]["merge"] | null>;
}

/**
 * The ticket's page, as it is read to show it: so that the alert and the page's Merge feature
 * agree. A ticket Autopilot is about to merge by itself (Settings, Runs' "Merge automatically",
 * with nothing holding it) is offered to nobody: its alert would be about a merge nobody needs to
 * make. One the switch holds back is offered as before.
 */
export function offerOf(detail: Pick<FeatureDetail, "can" | "autoMerge">): FeatureDetail["can"]["merge"] {
  return detail.autoMerge && detail.autoMerge.waits === null ? [] : detail.can.merge;
}

async function pageOffer(deps: Deps, key: string): Promise<FeatureDetail["can"]["merge"] | null> {
  const { featureDetail } = await import("../development/features");
  const response = await featureDetail(key, deps);
  if (response.statusCode !== 200) return null;
  return offerOf(JSON.parse(response.body) as FeatureDetail);
}

/** A card's open pull requests as the repositories' lists have them (kept half a minute, and read by Home too). */
async function signatureOf(deps: Deps, gate: TicketGate): Promise<string | null> {
  const { openPullsOf, pullsIn, targetOf } = await import("../development/facts");
  const open = (gate.parts ?? []).flatMap((part) => (part.pull?.state === "open" ? [part.pull] : []));
  if (open.length === 0) return null;
  const said: string[] = [];
  for (const ref of open) {
    const target = targetOf(ref.repo);
    const list = target ? await openPullsOf(deps, target).catch(() => null) : null;
    const pull = list ? pullsIn(list).find((each) => each.number === ref.number) : undefined;
    if (!pull || pull.checksStale) return null;
    said.push(`${ref.repo}#${ref.number}@${pull.headSha}:${pull.checks}${pull.draft ? ":draft" : ""}`.toLowerCase());
  }
  return said.sort().join(" ");
}

const LOOK: ReadyLook = { home: (deps) => loadHome(deps, 60_000), signature: signatureOf, offer: pageOffer };

/**
 * The tick's look for tickets that became ready to merge: each whose page now offers "Merge
 * feature", at commits not alerted of before, is alerted once. Every part of a ticket that spans
 * repositories is in the one offer, so such a ticket alerts once, when the whole of it is ready.
 *
 * A page is read only when it may say something new (askAgainAfter), at most PAGES_PER_TICK in one
 * tick and none started after LOOK_BUDGET_MS: those never read first, then those read longest ago.
 * When each was read is kept in the list, in the one write the look makes, so a copy that just
 * started goes on from there.
 *
 * The first look, and one after a gap (LOOK_GAP_MS: alerts went live, or nobody took them for a
 * while), alerts nothing: what is ready then was already waiting, and is only taken note of.
 * Nothing is read while no browser takes alerts. Gives what it did, for the tick's outcome:
 * empty when nothing was sent.
 */
export async function watchReady(deps: Deps, look: ReadyLook = LOOK): Promise<string> {
  const objects = deps.ui.alerts.objects;
  const contact = contactHere(deps);
  if (!objects || contact === null || deps.env.web.state !== "on") return "";
  const began = deps.now();
  try {
    if (!(await anyBrowser(objects))) return "";
    const home = await look.home(deps);
    const waiting = home.gates.filter((gate): gate is TicketGate => gate.kind === "ready_to_merge");
    const before = readAlerted((await objects.getJsonTagged(ALERTED_KEY))?.value ?? null).asked ?? {};

    // The cards whose page is due, those never read first, then those read longest ago.
    const due: { gate: TicketGate; sig: string | null; last: number }[] = [];
    for (const gate of waiting) {
      const sig = await look.signature(deps, gate).catch(() => null);
      const entry = before[gate.id];
      if (entry === undefined) {
        due.push({ gate, sig, last: -1 });
        continue;
      }
      const last = Date.parse(entry.at) || 0;
      const changed = sig !== null && entry.sig !== null && sig !== entry.sig;
      const after = askAgainAfter(entry, deps.now() - (Date.parse(gate.waitingSince) || deps.now()));
      if (changed || (after !== null && deps.now() - last >= after)) due.push({ gate, sig, last });
    }
    due.sort((a, b) => a.last - b.last);

    const read: Record<string, Asked> = {};
    const ready: Omit<PushAlert, "v">[] = [];
    for (const { gate, sig } of due.slice(0, PAGES_PER_TICK)) {
      if (deps.now() - began > LOOK_BUDGET_MS) break;
      const offer = await look.offer(deps, gate.ticketKey).catch(() => null);
      // Not read: asked again as one not ready, and its list's word is not taken as seen.
      read[gate.id] = { at: new Date(deps.now()).toISOString(), sig: offer === null ? null : sig, ready: (offer ?? []).length > 0 };
      if (offer === null || offer.length === 0) continue;
      const commits = offer.map((pull) => `${pull.repo}#${pull.number}@${pull.sha}`.toLowerCase());
      ready.push(readyAlert(gate.ticketKey, gate.ticketTitle, commits, offer.some((pull) => (pull.failedChecks ?? []).length > 0)));
    }

    // One write claims every new one, keeps when each page was read, and says when this look was.
    const looked = new Date(deps.now()).toISOString();
    const ids = new Set(waiting.map((gate) => gate.id));
    let fresh = false;
    const claimed = await changeAlerted(objects, (alerted) => {
      const since = alerted.looked === undefined ? Number.NaN : Date.parse(alerted.looked);
      fresh = Number.isNaN(since) || deps.now() - since >= LOOK_GAP_MS;
      const isNew = ready.filter((alert) => !isTaken(alerted, alert.id, deps.now()));
      const kept = Object.keys(alerted.asked ?? {}).filter((id) => !ids.has(id));
      // Nothing read, nothing gone, and the last look's time recent enough: nothing to write.
      if (Object.keys(read).length === 0 && kept.length === 0 && !fresh && deps.now() - since < LOOK_GAP_MS / 2) {
        return { next: null, out: [] };
      }
      const asked = Object.fromEntries(
        Object.entries({ ...alerted.asked, ...read }).filter(([id]) => ids.has(id)),
      );
      // What was ready already at a fresh start is kept as given; the rest is held while it is sent.
      const claimedNow = fresh ? [] : isNew;
      const held = claimedNow.reduce((list, alert) => holding(list, alert, contact, deps.now()), alerted);
      const givenIds = fresh ? [...alerted.ids, ...isNew.map((alert) => alert.id)] : alerted.ids;
      return { next: { ...held, ids: givenIds, looked, asked }, out: claimedNow };
    });
    if (fresh && ready.length > 0) deps.recent.note("push", `${ready.length} ready to merge already: taken note of, not alerted`);
    const given: Omit<PushAlert, "v">[] = [];
    for (const alert of claimed) if (await sendClaimed(deps, objects, alert, contact)) given.push(alert);
    return given.length === 0 ? "" : `alerted ${given.map((alert) => alert.path.split("/").pop()).join(", ")} ready to merge`;
  } catch (error) {
    deps.recent.note("push", `the look for tickets ready to merge failed: ${safeReason(error)}`);
    return "";
  }
}
