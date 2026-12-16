import { readRunEvent, readSessionMessage, readShownAsk } from "@autopilot/core/screens";
import { apiGet, apiPost } from "../../api/client";
import type {
  AnswerAskRequest,
  AnswerAskResult,
  EventsMissing,
  PendingAsk,
  RunEvent,
  RunSummary,
  ScreenshotLinks,
  SessionMessageRequest,
  SessionMessageResult,
  SessionSaid,
  StopRunResult,
  TicketRuns,
  TranscriptLink,
} from "../../api/types";

/**
 * The live run's calls. Only the outline of an answer is checked, as everywhere: the screen
 * copes with a state or a repository it does not know. Events are the exception. Each one
 * is read again with core's own reader, and one that does not read is left out, so a single
 * odd line never costs the person the rest of the run.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRunSummary(value: unknown): value is RunSummary {
  return (
    isRecord(value) &&
    typeof value.runId === "string" &&
    typeof value.state === "string" &&
    typeof value.startedAt === "string" &&
    typeof value.phase === "number"
  );
}

export function isTicketRuns(body: unknown): body is TicketRuns {
  if (!isRecord(body) || !isRecord(body.ticket) || typeof body.generatedAt !== "string") return false;
  const { ticket, current, earlier, held } = body;
  return (
    (held === undefined || (isRecord(held) && Array.isArray(held.blockers) && typeof held.since === "string")) &&
    typeof ticket.key === "string" &&
    typeof ticket.title === "string" &&
    typeof ticket.url === "string" &&
    (current === null || isRunSummary(current)) &&
    Array.isArray(earlier) &&
    earlier.every(isRunSummary)
  );
}

interface EventsOutline {
  runId: string;
  events: unknown[];
  next: string | null;
  done: boolean;
  missing?: unknown;
  pending?: unknown;
}

function isEventsOutline(body: unknown): body is EventsOutline {
  return (
    isRecord(body) &&
    typeof body.runId === "string" &&
    Array.isArray(body.events) &&
    (body.next === null || typeof body.next === "string") &&
    typeof body.done === "boolean"
  );
}

/** A page of a run's events, as the screen uses it. */
export interface EventsPage {
  events: RunEvent[];
  next: string | null;
  done: boolean;
  missing: EventsMissing | null;
  /**
   * The question or plan the session waits on: null when it waits on none. Left out by a server
   * from before sessions, which takes no answers and no messages: the screen then offers neither.
   */
  pending?: PendingAsk | null;
}

/**
 * The ask a page says the session waits on, read again with core's own reader. One that does
 * not read, or is another run's, is not shown: a card with controls must be the real one.
 */
function pendingOf(value: unknown, runId: string): PendingAsk | null {
  const pending = readShownAsk(value);
  return pending !== null && pending.runId === runId ? pending : null;
}

const MISSING: readonly EventsMissing[] = ["starting", "no_log", "not_set_up"];

const TICKET_REFUSED: Readonly<Record<string, string>> = {
  "no such ticket": "Linear has no such ticket.",
};

/** The run a ticket has under way, and the ones before it. */
export function getTicketRuns(key: string, signal?: AbortSignal): Promise<TicketRuns> {
  return apiGet(`/api/tickets/${encodeURIComponent(key)}/runs`, isTicketRuns, signal, TICKET_REFUSED);
}

/** A run's events from the start, or from where the last page stopped. */
export async function getRunEvents(
  runId: string,
  after: string | null,
  signal?: AbortSignal,
): Promise<EventsPage> {
  const query = after === null ? "" : `?after=${encodeURIComponent(after)}`;
  const page = await apiGet(`/api/runs/${encodeURIComponent(runId)}/events${query}`, isEventsOutline, signal);
  const events: RunEvent[] = [];
  for (const value of page.events) {
    const event = readRunEvent(value);
    if (event !== null && event.runId === runId) events.push(event);
  }
  const missing = MISSING.find((reason) => reason === page.missing) ?? null;
  const shown: EventsPage = { events, next: page.next, done: page.done, missing };
  if (Object.hasOwn(page, "pending")) shown.pending = pendingOf(page.pending, runId);
  return shown;
}

const STOP_REFUSED: Readonly<Record<string, string>> = {
  "ECS refused to stop the task": "ECS refused to stop the run's task, so the run goes on.",
  "not an Autopilot task": "The run's task was not started by Autopilot, so it was not stopped.",
  "the task belongs to another run": "The task belongs to another run, so it was not stopped.",
  "no such run": "Autopilot has no such run.",
};

function isStopResult(body: unknown): body is StopRunResult {
  return isRecord(body) && typeof body.ok === "boolean";
}

/** Stops the run's worker. Its ticket is told, and the worker reports what it had done. */
export function stopRun(runId: string): Promise<StopRunResult> {
  return apiPost(`/api/runs/${encodeURIComponent(runId)}/stop`, {}, isStopResult, STOP_REFUSED);
}

function isSessionSaid(body: unknown): body is SessionSaid {
  if (!isRecord(body)) return false;
  if (body.kind === "message") return readSessionMessage(body.message) !== null;
  // The answer's shape is checked against its ask where the ask is at hand: here, its outline.
  return body.kind === "answer" && isRecord(body.record) && isRecord(body.record.answer) && typeof body.record.askId === "string";
}

const SAID_REFUSED: Readonly<Record<string, string>> = {
  "no such answer": "Autopilot no longer has this answer.",
  "no such message": "Autopilot no longer has this message.",
  "no such run": "Autopilot has no such run.",
};

/** The whole of a long answer or message the run's page shows shortened. */
export function getSaid(runId: string, which: { ask: string } | { message: number }, signal?: AbortSignal): Promise<SessionSaid> {
  const query = "ask" in which ? `ask=${encodeURIComponent(which.ask)}` : `message=${which.message}`;
  return apiGet(`/api/runs/${encodeURIComponent(runId)}/said?${query}`, isSessionSaid, signal, SAID_REFUSED);
}

function isTranscriptLink(body: unknown): body is TranscriptLink {
  return isRecord(body) && typeof body.url === "string" && typeof body.expiresAt === "string";
}

const TRANSCRIPT_REFUSED: Readonly<Record<string, string>> = {
  "Autopilot has no bucket for transcripts yet": "Autopilot has nowhere to keep transcripts yet.",
  "no such run": "Autopilot has no such run.",
};

/** An address to download the run's transcript from, for a few minutes. */
export function getTranscript(runId: string, signal?: AbortSignal): Promise<TranscriptLink> {
  return apiGet(`/api/runs/${encodeURIComponent(runId)}/transcript`, isTranscriptLink, signal, TRANSCRIPT_REFUSED);
}

function isScreenshotLinks(body: unknown): body is ScreenshotLinks {
  return (
    isRecord(body) &&
    Array.isArray(body.urls) &&
    body.urls.every((url) => typeof url === "string") &&
    typeof body.expiresAt === "string"
  );
}

const SCREENSHOTS_REFUSED: Readonly<Record<string, string>> = {
  "Autopilot has no bucket for screenshots yet": "Autopilot has nowhere to keep screenshots yet.",
  "no such run": "Autopilot has no such run.",
};

/** An address for each of the run's first `count` screenshots, for a few minutes: `urls[n - 1]` shows number n. */
export function getScreenshots(runId: string, count: number, signal?: AbortSignal): Promise<ScreenshotLinks> {
  return apiGet(
    `/api/runs/${encodeURIComponent(runId)}/screenshots?count=${count}`,
    isScreenshotLinks,
    signal,
    SCREENSHOTS_REFUSED,
  );
}

const isOk = (body: unknown): body is AnswerAskResult => isRecord(body) && body.ok === true;

/**
 * Answers the question or plan the session waits on. The first answer wins: one that comes
 * after it, or after the session ended, is refused (409). One that does not fit the ask is
 * refused too (400), with the server's words for what is wrong. The screen tells them apart by
 * the status, so no refusal is mapped to words here.
 */
export function answerAsk(runId: string, request: AnswerAskRequest): Promise<AnswerAskResult> {
  return apiPost(`/api/runs/${encodeURIComponent(runId)}/answer`, request, isOk);
}

function isMessageResult(body: unknown): body is SessionMessageResult {
  return isRecord(body) && body.ok === true && typeof body.seq === "number";
}

/** Words for Claude while the session runs. Refused (409) once it has ended. */
export function sendSessionMessage(runId: string, text: string): Promise<SessionMessageResult> {
  const request: SessionMessageRequest = { text };
  return apiPost(`/api/runs/${encodeURIComponent(runId)}/messages`, request, isMessageResult);
}
