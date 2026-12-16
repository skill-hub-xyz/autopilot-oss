import type { Ask, PendingAsk, RunEvent } from "../../api/types";
import { stepsShown } from "./derive";
import type { AnswerStep, SentMessage } from "./useRun";

/**
 * What the session page reads from a run's events, besides what derive.ts reads for every run:
 * Claude's own words, its questions and plans with their answers, the person's messages, and
 * the skill it uses. docs/sessions.md has the round trip.
 */

/** The title of a note that is Claude Code's own words, as the worker prints it. */
export const CLAUDE = "Claude";

/** One entry of a session's transcript, oldest first. */
export type Entry =
  /** A step: a file read, a search, an edit, a command, and every other event. */
  | { type: "step"; event: RunEvent }
  /** What Claude said between its steps. */
  | { type: "claude"; event: RunEvent }
  /** A question or a plan for the person, with the answer event that answered it, once there is one. */
  | { type: "ask"; event: RunEvent; ask: Ask; answer: RunEvent | null }
  /** An answer whose ask is not among the events: a line that was lost. */
  | { type: "answer"; event: RunEvent }
  /** Something the person wrote to Claude. */
  | { type: "message"; event: RunEvent };

/**
 * The transcript: the steps as the activity stream shows them (a command's start and end are
 * one row), Claude's words, each ask with its answer, and the person's messages. An answer is
 * shown under its ask, and on its own only when its ask is not there.
 */
export function transcriptOf(events: readonly RunEvent[]): Entry[] {
  const shown = stepsShown(events);
  const answers = new Map<string, RunEvent>();
  const asked = new Set<string>();
  for (const event of shown) {
    if (event.kind === "answer" && event.askId !== undefined && !answers.has(event.askId)) answers.set(event.askId, event);
    if (event.kind === "ask" && event.ask !== undefined) asked.add(event.ask.askId);
  }
  const entries: Entry[] = [];
  for (const event of shown) {
    if (event.kind === "ask" && event.ask !== undefined) {
      entries.push({ type: "ask", event, ask: event.ask, answer: answers.get(event.ask.askId) ?? null });
    } else if (event.kind === "answer") {
      if (event.askId === undefined || !asked.has(event.askId)) entries.push({ type: "answer", event });
    } else if (event.kind === "message") {
      entries.push({ type: "message", event });
    } else if (event.kind === "note" && event.title === CLAUDE) {
      entries.push({ type: "claude", event });
    } else {
      entries.push({ type: "step", event });
    }
  }
  return entries;
}

/** The skill Claude Code said it uses: the last event that names one. Null while none has. */
export function skillOf(events: readonly RunEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const skill = events[index]?.skill;
    if (skill !== undefined) return skill;
  }
  return null;
}

/**
 * "Using the repo's team-task skill". A plugin's skill (`plugin:skill`) is not the repository's, and
 * one named `ap-…` is Autopilot's own: "Using Autopilot's ap-feature skill". One the run was
 * given from outside reads "Using the imported safe-migrations skill".
 */
export function skillWords(skill: string, imported = false): string {
  if (imported) return `Using the imported ${skill} skill`;
  if (skill.startsWith("ap-")) return `Using Autopilot's ${skill} skill`;
  return skill.includes(":") ? `Using the ${skill} skill` : `Using the repo's ${skill} skill`;
}

/** Whether this page sent the answer to an ask, and the server has it or is being asked. */
export function answeredHere(answer: AnswerStep, askId: string): boolean {
  return (answer.step === "sending" || answer.step === "sent") && answer.askId === askId;
}

/**
 * The ask the session waits on, for the person to answer here: the one the last page named,
 * unless this page has answered it, the server refused this page's answer to it for good, or
 * its answer is among the events already. Null when the session waits on nothing.
 */
export function waitingOn(
  pending: PendingAsk | null | undefined,
  answer: AnswerStep,
  events: readonly RunEvent[],
): PendingAsk | null {
  if (pending === null || pending === undefined) return null;
  if (answeredHere(answer, pending.askId)) return null;
  // Answered already, or the session is over: not waited on, though a page that came late, or
  // could not be had since, still names it. A page that names another ask is waited on again.
  if (answer.step === "failed" && answer.gone && answer.askId === pending.askId) return null;
  if (events.some((event) => event.kind === "answer" && event.askId === pending.askId)) return null;
  return pending;
}

/**
 * The messages sent from this page that the session has not shown yet. The worker prints a
 * message as a `message` event once Claude has it, with who wrote it. Oldest first, a message
 * is matched to the first such event after it was sent that the signed-in person (`login`)
 * wrote, in the same words. Any other stays sent and unread: a message another person wrote
 * at the same moment is not it, nor is one whose words the worker cleaned of a credential.
 * Without a login, none is matched. GitHub reads a login in any case, and so does this.
 */
export function unshown(sent: readonly SentMessage[], events: readonly RunEvent[], login: string | null): SentMessage[] {
  if (login === null) return [...sent];
  const who = login.toLowerCase();
  const mine = events.filter((event) => event.kind === "message" && event.by?.toLowerCase() === who);
  const used = new Set<number>();
  return sent.filter((message) => {
    const words = message.text.trim();
    const match = mine.find((event) => event.seq > message.after && !used.has(event.seq) && event.note?.trim() === words);
    if (match === undefined) return true;
    used.add(match.seq);
    return false;
  });
}

/** The newest event's number: a message sent now comes after it. */
export const lastSeq = (events: readonly RunEvent[]) => events.reduce((most, event) => Math.max(most, event.seq), 0);

const MINUTE = 60_000;

/** A stretch of time in plain words: "under a minute", "12 min", "1 h 5 min", "2 h". */
export function spanWords(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** A time of day as this browser writes it: "4:12 PM", or "16:12". "" for one that cannot be read. */
export function clockAt(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "" : new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/**
 * How long the session will wait for the answer, in plain words. After that it stops waiting:
 * Autopilot saves Claude's work and pauses the run, and the question stays open on the page
 * (docs/sessions.md, Waiting).
 */
export function waitWords(waitUntil: string, now: number): string {
  const until = Date.parse(waitUntil);
  if (Number.isNaN(until)) return "";
  const at = clockAt(waitUntil);
  if (until <= now) return `It stopped waiting at ${at}, and pauses with this question open.`;
  return `It waits for your answer until ${at}, ${spanWords(until - now)} from now. Then it pauses, with Claude's work saved and this question open.`;
}

/** How long ago Claude asked: "asked just now", "asked 6 min ago". */
export function askedWords(askedAt: string, now: number): string {
  const at = Date.parse(askedAt);
  if (Number.isNaN(at)) return "";
  const ms = now - at;
  return ms < MINUTE ? "asked just now" : `asked ${spanWords(ms)} ago`;
}
