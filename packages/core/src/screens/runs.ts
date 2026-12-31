/**
 * Runs as the web app sees them: the live run screen, the in-flight card on Home, the
 * in-progress row in Development and the agent rows on Runners.
 * Browser-safe: types and constants only.
 */
import type { AnswerRecord, AskAnswer, PendingAsk, SessionMessage } from "../ask";
import type { ClaudeChoice } from "../claude";
import type { UsageTotal } from "../usage";
import type { EndStatus, RunEvent } from "../events";
import type { HeldWord, RepoKey } from "../web";
import type { ViewWord } from "./team";

/**
 * What a task does. "run" is a coding or planning run on a ticket. "scan" is Security's scan of
 * one repository, and "advisories" its gathering of the vulnerability data.
 */
export type TaskKind = "run" | "draft" | "review" | "explain" | "conflicts" | "mcp-test" | "connector-test" | "scan" | "advisories" | "skill-reading" | "plan-read" | "runner-check" | "model-check" | "queue-order";

/**
 * How a run stands. `unknown`: the ticket has no ending for it, and ECS could not be asked
 * about its task, could not describe it, or no longer has it. Whether it still goes cannot
 * be told, so it is shown neither as working nor as over.
 */
export type RunState = "starting" | "running" | "unknown" | EndStatus;

export interface RunSummary {
  runId: string;
  kind: TaskKind;
  /** The ticket it works on. Null for a draft or a tool test. */
  ticketKey: string | null;
  ticketTitle: string | null;
  ticketUrl: string | null;
  repo: RepoKey | null;
  state: RunState;
  /** An index into PHASES. 0 when the run's events were not read. */
  phase: number;
  /** The now bar's text. May be empty. */
  doing: string;
  /** The last command it ran, as the in-flight card shows it. */
  command: string | null;
  filesChanged: number;
  /** ISO 8601 */
  startedAt: string;
  /** ISO 8601. Null while it runs. */
  endedAt: string | null;
  /** The pull request it opened or added to. */
  pullUrl: string | null;
  /** The branch it works on, as its note on the ticket names it. Null for a planning run. */
  branch?: string | null;
  /** Whether the run plans the ticket rather than changing code. */
  planning?: boolean;
  /** Who stopped it from the web app, by GitHub login. */
  stoppedBy?: string | null;
  /**
   * The run stopped by itself because the pull request it worked on was merged or closed on
   * GitHub, outside Autopilot: which, and who merged it when GitHub says. Null or left out
   * otherwise.
   */
  pullOver?: PullOver | null;
  /**
   * The model and effort its Claude Code was started with, as its start note says. Null when
   * the note does not say: a run started before 2026-12-09, or a part whose note came late.
   */
  claude?: ClaudeChoice | null;
  /**
   * What its Claude Code used, added up over its sessions (usage.ts): from its end note once it
   * has ended, from its events while it goes. Null or left out when nothing was recorded: a run
   * from before this was kept, or one whose first session has not ended yet.
   */
  usage?: UsageTotal | null;
  /**
   * Why Claude's sign-in was within reach of the commands its Claude Code ran: the relay that
   * keeps it with the runner did not work, and the run went the old way (the worker's
   * claude-access.ts). From its end note. Null or left out when the relay was used, and for older runs.
   */
  signInWithinReach?: string | null;
}

/** The title of the run event that says Claude's sign-in is within reach of its commands. */
export const SIGN_IN_WITHIN_REACH = "Claude's sign-in is within reach of this run's commands";

/** The one calm line the run's page and its end note give for it. */
export function signInWithinReachLine(why: string): string {
  return `Claude's sign-in was within reach of this run's commands: ${why.replace(/\.+$/, "")}.`;
}

/** Why, as a note's line says it (signInWithinReachLine). Null when it has none. */
export function readSignInWithinReach(body: string): string | null {
  const found = /^Claude's sign-in was within reach of this run's commands: ([^\n]{1,300})\.$/m.exec(body.replace(/\r\n?/g, "\n"));
  return found ? found[1]!.trim() : null;
}

/** Why a run stopped by itself: its pull request was merged or closed on GitHub. */
export interface PullOver {
  /** Null when GitHub could not say which, as the run ended. */
  state: "merged" | "closed" | null;
  /** Who merged it, by GitHub login. Null when GitHub does not say (it never does for a close). */
  by: string | null;
}

/** A run that stopped because its pull request was merged or closed on GitHub, in plain words. */
export function pullOverWords(over: PullOver): string {
  if (over.state === "merged") return `Its pull request was merged on GitHub${over.by ? ` by ${over.by}` : ""}, so the run stopped by itself.`;
  return `Its pull request was ${over.state ?? "merged or closed"} on GitHub, so the run stopped by itself.`;
}

/** GET /api/runs/active */
export interface ActiveRuns {
  runs: RunSummary[];
  /** ISO 8601 */
  generatedAt: string;
  /** Whose tickets it holds (Team, step 2). Left out by a server from before. */
  view?: ViewWord;
}

/** GET /api/tickets/:key/runs: the run a ticket has now, and the ones before it. */
export interface TicketRuns {
  /** The ticket as Linear has it. */
  ticket: { key: string; title: string; url: string };
  /** The run under way. Null when none is. */
  current: RunSummary | null;
  /** Newest first. */
  earlier: RunSummary[];
  /**
   * Autopilot holds the ticket for the tickets that block it in Linear, as its ticket page and
   * Home say it (the same record): no run comes until they are merged, or a person starts it
   * anyway. Left out while a run is under way, and for a ticket that is not held.
   */
  held?: HeldWord;
  /**
   * "reviewer": the caller reads the ticket as one of its reviewers (docs/how-it-works.md,
   * "Reviewers"). The run page then offers nothing to steer: no Stop, no answer, no message,
   * no plan approval, no Try again. Left out for its person, an admin, and anyone else.
   */
  viewer?: "reviewer";
  /** ISO 8601 */
  generatedAt: string;
}

/**
 * Why a page of events has none to give:
 * - `starting`: the worker task has not printed anything yet.
 * - `no_log`: there is no record of the run's events. They are kept for 30 days, and a run
 *   from before the live screen has none.
 * - `not_set_up`: the control function has no log group to read.
 */
export type EventsMissing = "starting" | "no_log" | "not_set_up";

/** GET /api/runs/:id/events?after=<cursor> */
export interface RunEventsPage {
  runId: string;
  /** Oldest first, each once. */
  events: RunEvent[];
  /** Ask again with this. Null once the run has ended and every event was given. */
  next: string | null;
  /** True once nothing more will come: the `end` event was given, or the run is over without one. */
  done: boolean;
  missing?: EventsMissing;
  /**
   * The question or plan the session waits on, if any: the card the session page shows with
   * its controls. Absent from an API that predates sessions. docs/sessions.md.
   */
  pending?: PendingAsk | null;
}

/** POST /api/runs/:id/answer. The first answer to an ask wins: a later one is refused (409). */
export interface AnswerAskRequest {
  askId: string;
  answer: AskAnswer;
}

export interface AnswerAskResult {
  ok: true;
  /** True when the run was over: the answer starts the ticket's next run, which picks the session back up. */
  resumes?: true;
}

/** POST /api/runs/:id/messages: words for Claude while the session runs. Refused (409) once it has ended. */
export interface SessionMessageRequest {
  text: string;
}

export interface SessionMessageResult {
  ok: true;
  seq: number;
}

/**
 * GET /api/runs/:id/said?ask=<askId> or ?message=<seq>: the whole of what a person sent, for the
 * page that shows a long answer or message shortened (its event's `whole`). 404 when there is none.
 */
export type SessionSaid = { kind: "answer"; record: AnswerRecord } | { kind: "message"; message: SessionMessage };

/** POST /api/runs/:id/stop */
export interface StopRunResult {
  ok: boolean;
  /** Already over: there was nothing to stop. */
  alreadyOver?: boolean;
  /** False when the stop went through but the ticket could not be told. */
  ticketTold?: boolean;
}

/** GET /api/runs/:id/transcript: an address to download it from, for a few minutes. */
export interface TranscriptLink {
  url: string;
  /** ISO 8601 */
  expiresAt: string;
}

/**
 * GET /api/runs/:id/screenshots?count=N: an address for each of the run's first N screenshots,
 * for a few minutes. `urls[i]` shows the picture numbered i + 1 (Screenshot.n).
 */
export interface ScreenshotLinks {
  urls: string[];
  /** ISO 8601 */
  expiresAt: string;
}

/**
 * The title of the event a run prints once its transcript is saved. The live run screen
 * offers the transcript only when it has seen this event.
 */
export const TRANSCRIPT_SAVED = "Saved the transcript";
