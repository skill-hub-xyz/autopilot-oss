import { pullOverWords } from "@autopilot/core/screens";
import { useEffect, useRef, useState } from "react";
import type { Wait } from "../../api/actions";
import type { Resource } from "../../api/resource";
import type { RunEvent, RunState, RunSummary, ScreenshotLinks, TicketRuns } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { Notice } from "../../components/Notice";
import { PhaseBar } from "../../components/PhaseBar";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { repoLabel } from "../../lib/labels";
import { Link } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { HeldCard, HeldPill } from "../held";
import { SendSheet } from "../send/SendSheet";
import { TicketTop } from "../ticket/TicketTop";
import { Activity, type SessionParts } from "./Activity";
import { clockText, elapsedMs, endOf, isLive, isOver, phaseOf, shotsOf, stateOf, stateWords, stepsRead } from "./derive";
import { NextStep } from "./NextStep";
import { Screenshots } from "./Screenshots";
import { SkillLine, skillLineOf } from "./SkillLine";
import { lastSeq, skillOf, waitingOn } from "./transcript";
import { ReplyBox, SkillChip, ThisSession } from "./Session";
import { Changes, Plan, WorkingFrom } from "./Side";
import {
  useTicking,
  type AnswerState,
  type MessagesState,
  type RunEventsState,
  type SentState,
  type StopState,
  type TranscriptState,
} from "./useRun";
import "./run.css";
import { NotYours, isNotYours } from "../mine";

/** The run the screen shows: the one under way, or else the ticket's last one. */
export function shownRunOf(data: TicketRuns): RunSummary | null {
  return data.current ?? data.earlier[0] ?? null;
}

const wasStopped = (run: RunSummary) => run.stoppedBy !== null && run.stoppedBy !== undefined;

/**
 * How the phase bar shows the phase a run is in. While it goes: under way. Once over: done only
 * when the run finished it. A run that ends as done may still have been cut short after its pull
 * request opened, by a stop or its time limit, before the checks or Codex's review had finished:
 * its end says so. For a worker from before it did, a stop is taken to have cut it short.
 */
function phaseEnd(state: RunState, end: RunEvent | null, stopped: boolean): "done" | "stopped" | undefined {
  if (!isOver(state)) return undefined;
  if (state !== "done") return "stopped";
  return (end?.cutShort ?? stopped) ? "stopped" : "done";
}

/**
 * The run's clock: it counts while the run goes, and stands at its length once it is over.
 * A run whose state is not known has none.
 */
function Clock({ run, events, live, now }: { run: RunSummary; events: readonly RunEvent[]; live: boolean; now?: number }) {
  const ticking = useTicking(live && now === undefined);
  const elapsed = elapsedMs(run, events, live ? (now ?? ticking) : null);
  return (
    <span className="run-clock" role="timer" aria-label={live ? "Time so far" : "How long it ran"}>
      {elapsed === null ? "–:––" : clockText(elapsed)}
    </span>
  );
}

/**
 * Stop run, and what it turns into: a question, then Stopping. A stop that did not end the run
 * in time (`late`) is offered again.
 */
function StopControl({ stop, late = false }: { stop: StopState; late?: boolean }) {
  const group = useRef<HTMLSpanElement>(null);
  const step = late && stop.now.step === "stopped" ? "idle" : stop.now.step;
  useEffect(() => {
    // The question takes the focus, so it is read out; Keep running is one key away.
    if (step === "confirm") group.current?.querySelector("button")?.focus();
  }, [step]);
  if (step === "confirm") {
    return (
      <span className="run-stop" ref={group} role="group" aria-label="Stop this run?">
        <span className="run-stop__ask">Stop this run?</span>
        <Button variant="destructive" onClick={stop.confirm}>
          Stop run
        </Button>
        <Button variant="tertiary" onClick={stop.cancel}>
          Keep running
        </Button>
      </span>
    );
  }
  if (step === "stopping") {
    return (
      <Button variant="destructive" aria-disabled="true">
        Stopping
      </Button>
    );
  }
  if (step === "stopped" || step === "over") return null;
  return (
    <Button variant="destructive" onClick={stop.ask}>
      Stop run
    </Button>
  );
}

/**
 * What came of Stop run, or who stopped the run, in a line under the header. A stop that has
 * not ended the run in time says so itself (`late`): then this line gives way to that.
 */
function StopNews({ stop, run, live, late }: { stop: StopState; run: RunSummary; live: boolean; late: boolean }) {
  const now = stop.now;
  if (now.step === "failed") return <Notice>{`The run was not stopped: ${now.message}`}</Notice>;
  if (late && live) return null;
  let words: string | null = null;
  if (now.step === "over") words = "The run had already ended, so there was nothing to stop.";
  else if (now.step === "stopped" && !live) words = "You stopped this run.";
  else if (now.step === "stopped") {
    words = now.ticketTold
      ? "Stop sent. The worker is ending the run, and reports on the ticket what it had done."
      : "Stop sent. The ticket could not be told, but the worker still reports there what it had done.";
  } else if (run.pullOver) {
    // Its pull request was merged or closed on GitHub: Autopilot stopped the run, which is no failure.
    words = pullOverWords(run.pullOver);
  } else if (live && wasStopped(run)) {
    words = run.stoppedBy
      ? `${run.stoppedBy} stopped this run. The worker is ending it, and reports on the ticket what it had done.`
      : "This run was stopped. The worker is ending it, and reports on the ticket what it had done.";
  }
  return words === null ? null : (
    <p className="run-page__news" role="status">
      {words}
    </p>
  );
}

/**
 * After a send, until the ticket's new run shows. Once 3 minutes have gone by without it, the
 * page says so, and offers what started it again below.
 */
function SentNews({ sent }: { sent: SentState }) {
  if (sent === "waiting") {
    return (
      <p className="run-page__news" role="status">
        Sent to Autopilot. The run shows here once it starts.
      </p>
    );
  }
  return (
    <p className="run-page__news" role="status">
      {"Sent to Autopilot, but its run has not started after 3 minutes. See "}
      {isReady(PATHS.runners) ? <Link href={PATHS.runners}>Runners</Link> : "Runners"}
      {" for what the agents are doing."}
    </p>
  );
}

/** How the header reads while the ticket's run is on its way, in the place of the last run's state. */
const STARTING = { label: "Starting", tone: "primary", pulse: true } as const;

/** The ticket's runs before the one shown, newest first. */
function Earlier({ runs, resource, now }: { runs: RunSummary[]; resource: Resource<TicketRuns>; now: number }) {
  if (runs.length === 0) return null;
  return (
    <Card
      title="Earlier runs"
      end={<DataAge at={resource.at} failed={resource.error !== null} now={() => now} />}
    >
      <ul className="run-earlier">
        {runs.map((run) => {
          const words = stateWords(run.state, null, false);
          const length = elapsedMs(run, [], null);
          return (
            <li key={run.runId} className="run-earlier__row">
              <StatusMark tone={words.tone} label={words.label} />
              <span>
                <time dateTime={run.startedAt}>{`Started ${formatAgo(run.startedAt, now) || "at a time not known"}`}</time>
                {length !== null && `, ran ${clockText(length)}`}
              </span>
              {run.planning === true && <span className="caption">Repository check</span>}
              {wasStopped(run) && <span className="caption">{run.stoppedBy ? `Stopped by ${run.stoppedBy}` : "Stopped"}</span>}
              {run.pullOver && (
                <span className="caption">{`Pull request ${run.pullOver.state ?? "merged or closed"} on GitHub`}</span>
              )}
              {run.pullUrl !== null && <ExternalLink href={run.pullUrl}>The pull request</ExternalLink>}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/** Start anyway, for a ticket Autopilot holds: the press, whether it is on its way, and what went wrong. */
export interface StartAnywayState {
  starting: boolean;
  failed: string | null;
  press: () => void;
  dismiss: () => void;
}

export interface RunViewProps {
  ticketKey: string;
  runs: Resource<TicketRuns>;
  events: RunEventsState;
  stop: StopState;
  transcript: TranscriptState;
  /** After a send, until the ticket's new run shows. */
  sent?: SentState | null;
  /** After Stop run, here or on another screen, until the run has ended (see runStops). */
  stopping?: Wait | null;
  /** Dismisses the word that the stop has not ended the run in time. */
  onStopLate?: () => void;
  /** The page is read again and again for a change that is on its way: its age line says so. */
  updating?: boolean;
  /** Send opened the page: show the Send sheet while no run is under way. */
  asked?: boolean;
  /** The Send sheet's Start run went through, or Watch the run was pressed. */
  onStarted?: (already: boolean) => void;
  /** Answers to what a session asks. Left out, the page takes none. */
  answer?: AnswerState;
  /** Messages to a session. Left out, the page sends none. */
  messages?: MessagesState;
  /** Who is signed in: a message the session printed is one this page sent only if they wrote it. */
  login?: string | null;
  /** Addresses for the run's screenshots (see useScreenshots). Left out, the page shows none. */
  screenshots?: Resource<ScreenshotLinks>;
  /** Start anyway, offered while the ticket is held. Left out, it is not offered. */
  startAnyway?: StartAnywayState;
  /** The time. Leave it out to use the clock. */
  now?: number;
}

/** What a reviewer reads in the place of Stop, the answer, the message box and Try again. */
export const REVIEWER_STEERS_NONE = "The ticket's person steers the run: you review it.";

/** A run that has been a session: it asked, was answered or written to, or used a skill. */
const SESSION_KINDS = new Set(["ask", "answer", "message"]);
const wasSession = (events: readonly RunEvent[]) =>
  events.some((event) => SESSION_KINDS.has(event.kind) || event.skill !== undefined);

/**
 * Live run: one ticket's run as it goes. The top is the one the ticket's page has too (TicketTop):
 * the way back, how the run stands with its clock and Stop run on the right, and the switch to
 * the ticket's page, in every state. Under it, the phase bar, then the activity stream with the
 * now bar, and beside it the plan, the changes so far and what the run works from. The
 * screenshots a web run took of the pages it changed show under the stream once the run has
 * saved them. A ticket with no run under way says first what it waits for now, with the way to
 * it on the ticket's page (NextStep), and its last run below. A ticket that has had no run shows
 * the Send sheet instead, which carries the page's heading, and so does a ticket that Send
 * opened the page for while no run is under way, with its runs below; once it is sent, the page
 * says so until the run shows. A ticket Autopilot holds for the tickets that block it in Linear
 * says so instead, as its ticket page does: the Held pill, what it waits for, and Start anyway.
 * No run is coming, so nothing on the page promises one; once it starts, the page shows the run.
 */
export function RunView({
  ticketKey,
  runs,
  events,
  stop,
  transcript,
  sent = null,
  stopping = null,
  onStopLate = () => {},
  updating = false,
  asked = false,
  onStarted = () => {},
  answer,
  messages,
  login = null,
  screenshots,
  startAnyway,
  now,
}: RunViewProps) {
  const clock = useNow();
  const at = now ?? clock;
  const data = runs.data;
  // The run this page has seen live: its reply box stays, disabled, once it ends.
  const [seenLive, setSeenLive] = useState<string | null>(null);
  const shown = data === null ? null : shownRunOf(data);
  const shownId = shown?.runId ?? null;
  const shownLive = shown !== null && events.runId === shown.runId && isLive(stateOf(events.events, shown));
  useEffect(() => {
    if (shownLive && shownId !== null) setSeenLive(shownId);
  }, [shownLive, shownId]);
  // Another person's ticket, for a member (Team, step 2): whose it is, and nothing of it.
  if (isNotYours(runs.error)) {
    return (
      <div className="run-page">
        <TicketTop ticketKey={ticketKey} on="run" title={ticketKey} />
        <NotYours line={runs.error} />
      </div>
    );
  }
  if (data === null) {
    return (
      <div className="run-page">
        <TicketTop ticketKey={ticketKey} on="run" title={ticketKey} meta={<DataAge at={null} failed={runs.error !== null} />} />
        {runs.error === null ? (
          <p className="run-quiet" role="status">
            Loading the ticket's runs.
          </p>
        ) : (
          <Notice
            action={
              <Button variant="tertiary" size="compact" onClick={runs.reload}>
                Try again
              </Button>
            }
          >
            {`The ticket's runs could not be loaded: ${runs.error}`}
          </Notice>
        )}
      </div>
    );
  }

  const { ticket } = data;
  // One of the ticket's reviewers: the same view, and nothing to steer (docs/how-it-works.md, "Reviewers").
  const reviewer = data.viewer === "reviewer";
  // Held: no run is coming until what blocks it is in, or a person starts it anyway.
  const held = data.current === null ? (data.held ?? null) : null;
  const neverRun = data.current === null && data.earlier.length === 0;
  const runsNotice = runs.error !== null && (
    <Notice
      action={
        <Button variant="tertiary" size="compact" onClick={runs.reload}>
          Try again
        </Button>
      }
    >
      {`The ticket's runs could not be refreshed: ${runs.error}`}
    </Notice>
  );

  // The Send sheet is the top of the page, with the page's heading, until the ticket is sent.
  // A run that has not shown in time has the sheet back, under the word that says so.
  if (!reviewer && (neverRun || asked) && data.current === null && sent !== "waiting" && held === null) {
    return (
      <div className="run-page">
        {/* The sheet carries the page's heading: over it, only the way back and the switch. */}
        <TicketTop ticketKey={ticketKey} on="run" />
        {runsNotice}
        {sent !== null && <SentNews sent={sent} />}
        <SendSheet ticketKey={ticket.key} onStarted={onStarted} />
        <Earlier runs={data.earlier} resource={runs} now={at} />
      </div>
    );
  }

  const run = shownRunOf(data);
  const own: RunEventsState =
    run !== null && events.runId === run.runId
      ? events
      : { ...events, events: [] as RunEvent[], at: null, error: null, missing: null, done: false, pending: null, sessions: false };
  const state = run === null ? null : stateOf(own.events, run);
  const live = state !== null && isLive(state);
  const steps = stepsRead(own);
  const phase = run === null || state === null ? null : phaseOf(own.events, run, steps, state);
  // A stop that has not ended the run in time is said so, and Stop run is back.
  const stopLate = stopping !== null && stopping.late;
  const stopped =
    run !== null && !stopLate && (stop.now.step === "stopped" || wasStopped(run) || stopping !== null);
  // A coding run is a session, once the server says what it waits on; a planning run is not.
  const known = own.sessions === true;
  const sessionRun =
    run !== null &&
    run.planning !== true &&
    known &&
    answer !== undefined &&
    messages !== undefined &&
    (live || seenLive === run.runId || wasSession(own.events) || messages.sent.length > 0);
  // A run that is over still asks what it left for later: its answer starts the next run.
  const asking = sessionRun && (live || own.pending?.parkedAt !== undefined) ? waitingOn(own.pending, answer.now, own.events) : null;
  // Sent, and the run is on its way: the header says Starting, not how the last run ended.
  const words =
    sent === "waiting" && !live ? STARTING : state === null ? null : stateWords(state, phase, stopped, asking !== null);
  const skill = skillOf(own.events);
  const shots = shotsOf(own.events);
  const parts: SessionParts | undefined =
    sessionRun && answer !== undefined && messages !== undefined
      ? { asking, answer, sent: messages.sent, known, login, ...(reviewer ? { reviewer } : {}) }
      : undefined;
  const eventsAge = { at: own.at, failed: own.error !== null, now };
  const runsAge = { at: runs.at, failed: runs.error !== null, now };
  const waiting = held === null && (updating || sent === "waiting");
  // The state and the phase in the header come from the run's steps once any have been read.
  const headerAge = own.at !== null ? eventsAge : runsAge;
  const shownSteps = { steps, done: own.done };

  return (
    <div className="run-page">
      <TicketTop
        ticketKey={ticketKey}
        on="run"
        title={ticket.title || ticket.key}
        meta={
          <>
            <ExternalLink href={ticket.url}>{`${ticket.key} in Linear`}</ExternalLink>
            {run?.repo != null && <span className="run-page__repo">{repoLabel(run.repo)}</span>}
            {skill !== null && <SkillChip skill={skill} imported={skillLineOf(own.events)?.imported?.some((one) => one.name === skill) === true} />}
            {/* A screen reader hears the state change: a phase, then how the run ended. */}
            {held !== null ? (
              <span className="run-page__state" role="status" aria-atomic="true" aria-label="How the ticket stands">
                <HeldPill />
              </span>
            ) : (
              words !== null && (
                <span className="run-page__state" role="status" aria-atomic="true" aria-label="How the run stands">
                  <StatusMark tone={words.tone} label={words.label} variant="pill" pulse={words.pulse} />
                </span>
              )
            )}
            <DataAge
              at={headerAge.at}
              failed={headerAge.failed}
              updating={waiting}
              now={now === undefined ? undefined : () => now}
            />
          </>
        }
      >
        {run !== null && state !== null && (live || isOver(state)) && (
          <Clock run={run} events={own.events} live={live} now={now} />
        )}
        {/* Stop run only while ECS has the run's task under way: there is a task to reach. */}
        {!reviewer && run !== null && live && (stopLate || (!wasStopped(run) && stopping === null)) && (
          <StopControl stop={stop} late={stopLate} />
        )}
      </TicketTop>
      <SkillLine events={own.events} />
      {reviewer && <p className="caption run-page__viewer">{REVIEWER_STEERS_NONE}</p>}

      {runsNotice}
      {state === "unknown" && (
        <p className="run-page__news" role="status">
          ECS did not say how this run's task stands, so the screen cannot tell whether the run still goes, or stop it.
        </p>
      )}
      {run !== null && <StopNews stop={stop} run={run} live={live} late={stopLate} />}
      {!reviewer && stopLate && live && (
        <Notice
          action={
            <Button variant="ghost" size="compact" onClick={onStopLate}>
              Dismiss
            </Button>
          }
        >
          {`${stopping.lateWords} It can be stopped again.`}
        </Notice>
      )}
      {held !== null && startAnyway?.failed != null && (
        <Notice
          action={
            <Button variant="ghost" size="compact" onClick={startAnyway.dismiss}>
              Dismiss
            </Button>
          }
        >
          {startAnyway.failed}
        </Notice>
      )}
      {held !== null && (
        <HeldCard
          held={held}
          ticketKey={ticket.key}
          starting={startAnyway?.starting ?? false}
          onStart={reviewer ? undefined : startAnyway?.press}
        />
      )}
      {sent !== null && held === null && <SentNews sent={sent} />}
      {data.current === null && run !== null && sent !== "waiting" && held === null && (
        <NextStep ticket={ticket} runs={runs} now={now} onStarted={onStarted} reviewer={reviewer} />
      )}

      {run !== null && state !== null && (
        <>
          {data.current === null && <h2 className="section-title">Last run</h2>}
          <div className="run-page__phases">
            {phase === null ? (
              <p className="run-quiet">
                {steps === "loading" ? "Fetching the run's phase." : "The run's phase is not known."}
              </p>
            ) : (
              <PhaseBar phase={phase} end={phaseEnd(state, endOf(own.events), stopped)} waiting={asking !== null} />
            )}
          </div>
          <div className="run-body">
            <div className="run-body__main">
              <Activity run={run} events={own} state={state} transcript={transcript} session={parts} now={now} />
              {!reviewer && parts !== undefined && messages !== undefined && (
                <ReplyBox open={live} state={messages} after={lastSeq(own.events)} />
              )}
              {screenshots !== undefined && shots.length > 0 && (
                <Screenshots shots={shots} links={screenshots} now={now} />
              )}
            </div>
            <div className="run-body__side">
              <Plan events={own.events} over={isOver(state)} steps={shownSteps} age={eventsAge} />
              <Changes events={own.events} live={live} steps={shownSteps} age={eventsAge} />
              <WorkingFrom
                ticket={ticket}
                run={run}
                events={own.events}
                steps={shownSteps}
                age={runsAge}
                eventsAge={eventsAge}
                now={at}
              />
              {parts !== undefined && <ThisSession skill={skill} live={live} />}
            </div>
          </div>
        </>
      )}

      <Earlier runs={data.earlier.filter((earlier) => earlier.runId !== run?.runId)} resource={runs} now={at} />
    </div>
  );
}
