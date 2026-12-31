import { memo, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { PendingAsk, RunEvent, RunState, RunSummary } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { CodeBlock } from "../../components/CodeBlock";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { doingOf, isLive, sinceText, stateWords, transcriptSaved } from "./derive";
import { KindIcon } from "./marks";
import { ReviewCardRow } from "./ReviewCard";
import { answeredHere, lastSeq, transcriptOf, unshown, type Entry } from "./transcript";
import { AnswerSaid, AnswerSent, AskCard, AskSaid, ClaudeSays, MessageSaid, PersonSays } from "./Session";
import type { AnswerState, AnswerStep, RunEventsState, SentMessage, TranscriptState } from "./useRun";

/** How close to the bottom of the list counts as reading the newest step: the list then follows. */
const NEAR_BOTTOM = 48;

/** Why a run has no steps to show, in words for the person at the screen. */
function emptyWords(events: RunEventsState, state: RunState): string {
  switch (events.missing) {
    case "starting":
      return state === "unknown"
        ? "No steps of this run have been found yet."
        : "The worker is starting. Its steps show here as soon as it prints them.";
    case "no_log":
      return "There is no record of this run's steps. They are kept for 30 days, and runs from before the live screen have none.";
    case "not_set_up":
      return "Autopilot cannot read the workers' logs yet, so the run's steps cannot be shown.";
    default:
      if (events.at === null) return "Fetching the run's steps.";
      // That it printed none is said only once every step is in.
      return events.done ? "The run printed no steps." : "No steps yet.";
  }
}

/** One step, as the worker printed it. Text only: nothing in it is ever markup. */
const EventRow = memo(function EventRow({ event, from }: { event: RunEvent; from: string }) {
  const ended = event.kind === "end" && event.status !== undefined ? stateWords(event.status, event.phase, false) : null;
  return (
    <li className="run-event" data-kind={event.kind} data-bad={event.bad === true ? "" : undefined}>
      <span className="run-event__icon">
        <KindIcon kind={event.kind} />
      </span>
      <div className="run-event__body">
        <p className="run-event__line">
          {event.bad === true && <span className="visually-hidden">Went wrong: </span>}
          <span className="run-event__title">{event.title}</span>
          {event.meta !== undefined && event.meta !== "" && <span className="run-event__meta">{event.meta}</span>}
        </p>
        {ended !== null && <StatusMark tone={ended.tone} label={ended.label} />}
        {event.note !== undefined && event.note !== "" && <p className="run-event__note">{event.note}</p>}
        {event.code !== undefined && event.code !== "" && <CodeBlock code={event.code} bad={event.bad === true} />}
        {event.pr !== undefined && <ExternalLink href={event.pr}>The pull request</ExternalLink>}
      </div>
      <time className="run-event__time" dateTime={event.ts}>
        {sinceText(from, event.ts)}
      </time>
    </li>
  );
});

/** The session's side of the stream: what it waits on, the answer, and the messages sent from the page. */
export interface SessionParts {
  /** The question or plan the session waits on, for the person to answer here. Null when none. */
  asking: PendingAsk | null;
  answer: AnswerState;
  /** Messages sent from this page, oldest first. */
  sent: readonly SentMessage[];
  /** The server says what the session waits on: it knows sessions. */
  known: boolean;
  /** Who is signed in: a message the session printed is one sent from here only if they wrote it. */
  login: string | null;
  /**
   * One of the ticket's reviewers reads the page: the ask the session waits on shows in the
   * stream as it is, with no card to answer it. The ticket's person answers.
   */
  reviewer?: boolean;
}

/** Under the ask a session waits on, for a reviewer. */
const PERSON_ANSWERS = "Waiting for the ticket's person.";

const IDLE: AnswerStep = { step: "idle" };

/** Why an ask of Claude's that nobody answered here is not waiting any more, as far as the page knows. */
function unansweredNote(live: boolean, known: boolean): string | undefined {
  if (!live) return "Not answered before the session ended.";
  return known ? "Claude is not waiting on this any more." : undefined;
}

/**
 * The rows of one entry of the transcript. The ask the session waits on is not among them: it
 * is the card under the list. One that was answered shows the answer under it: the session's
 * own answer event once it has come, and until then the answer this page sent.
 */
function rowsOf(entry: Entry, from: string, session: SessionParts | undefined, live: boolean): ReactNode {
  const key = entry.event.seq;
  switch (entry.type) {
    case "step":
      return entry.event.reviewCard ? <ReviewCardRow key={key} event={entry.event} card={entry.event.reviewCard} from={from} /> : <EventRow key={key} event={entry.event} from={from} />;
    case "claude":
      return <ClaudeSays key={key} event={entry.event} from={from} />;
    case "message":
      return <MessageSaid key={key} event={entry.event} from={from} />;
    case "answer":
      return <AnswerSaid key={key} event={entry.event} ask={null} from={from} />;
    case "ask": {
      const { ask, answer, event } = entry;
      if (answer !== null) {
        return [
          <AskSaid key={key} ask={ask} event={event} from={from} byAutopilot={answer.auto === true} />,
          <AnswerSaid key={`${key}-answer`} event={answer} ask={ask} from={from} />,
        ];
      }
      if (session?.asking?.askId === ask.askId) {
        return session.reviewer === true ? <AskSaid key={key} ask={ask} event={event} from={from} note={PERSON_ANSWERS} reviewer /> : null;
      }
      const step = session?.answer.now ?? IDLE;
      if (answeredHere(step, ask.askId) && step.step !== "idle" && step.step !== "failed") {
        return [
          <AskSaid key={key} ask={ask} event={event} from={from} />,
          <AnswerSent
            key={`${key}-sent`}
            ask={ask}
            answer={step.answer}
            sending={step.step === "sending"}
            resumes={step.step === "sent" && step.resumes === true}
            from={from}
          />,
        ];
      }
      return <AskSaid key={key} ask={ask} event={event} from={from} note={unansweredNote(live, session?.known ?? false)} />;
    }
  }
}

/**
 * The now bar: what the run is doing this moment, across the foot of the stream, in the
 * violet of a run under way. A screen reader hears it change.
 */
function RunNow({ text }: { text: string }) {
  return (
    <div className="run-now" role="status">
      <span className="run-now__dot" aria-hidden="true" />
      <span className="run-now__text">{text || "Waiting"}</span>
    </div>
  );
}

/** The transcript: offered once the run says it was saved, fetched when it is wanted. */
function Transcript({ transcript, now }: { transcript: TranscriptState; now: number }) {
  const step = transcript.now;
  const ready = step.step === "ready" && Date.parse(step.link.expiresAt) > now ? step.link : null;
  const loading = step.step === "loading";
  return (
    <div className="run-transcript">
      <p className="run-transcript__line">Claude Code's whole transcript was saved, for 30 days.</p>
      {ready !== null ? (
        <span className="run-transcript__link">
          <ExternalLink href={ready.url}>Download the transcript</ExternalLink>
          <span className="caption">The link works for a few minutes.</span>
        </span>
      ) : (
        <Button
          variant="tertiary"
          size="compact"
          aria-disabled={loading ? "true" : undefined}
          onClick={() => {
            if (!loading) transcript.get();
          }}
        >
          {loading ? "Getting the link" : "Get the transcript"}
        </Button>
      )}
      {step.step === "failed" && (
        <p className="run-transcript__failed" role="alert">
          {`The transcript could not be had: ${step.message}`}
        </p>
      )}
    </div>
  );
}

/**
 * What the agent reads, searches, edits and runs, what Claude says, its questions and plans
 * with their answers, the person's messages and Codex's verdicts, newest at the bottom. The
 * question or plan a session waits on is a card under the list, with its controls. While the
 * run goes, the now bar says what it is doing this moment. The list follows the newest step
 * unless the person has scrolled up to read an older one.
 */
export function Activity({
  run,
  events,
  state,
  transcript,
  session,
  now,
}: {
  run: RunSummary;
  events: RunEventsState;
  state: RunState;
  transcript: TranscriptState;
  /** A run that is a session: its card, its answers and its messages. Left out for one that is not. */
  session?: SessionParts;
  /** The time, for the data's age. Leave it out to use the clock. */
  now?: number;
}) {
  const live = isLive(state);
  const list = useRef<HTMLOListElement>(null);
  const following = useRef(true);
  const entries = useMemo(() => transcriptOf(events.events), [events.events]);
  const left = useMemo(
    () => (session === undefined ? [] : unshown(session.sent, events.events, session.login)),
    [session, events.events],
  );
  const count = entries.length + left.length;
  const asking = session?.asking != null && (live || session.asking.parkedAt !== undefined) ? session.asking : null;
  const askingId = asking?.askId ?? null;
  const step = session?.answer.now ?? IDLE;
  const stepAsk = step.step === "idle" ? null : step.askId;
  const newest = lastSeq(events.events);

  // The list follows what changes in it, not only how many rows it has: a new event (a
  // command's end goes in its start's row, an answer under its ask), a message on its way, the
  // page's own answer taking the card's place, and the run ending.
  useLayoutEffect(() => {
    const box = list.current;
    if (box !== null && following.current) box.scrollTop = box.scrollHeight;
  }, [count, newest, askingId, step.step, stepAsk, live]);

  // Whether the focus is in the card: when the card goes, the focus goes to the transcript.
  const inCard = useRef(false);
  const shownAsk = useRef<string | null>(null);
  useEffect(() => {
    const was = shownAsk.current;
    shownAsk.current = askingId;
    if (was !== null && askingId === null && inCard.current) {
      inCard.current = false;
      list.current?.focus({ preventScroll: true });
    }
  }, [askingId]);

  const doing = doingOf(events.events, run);
  const nowText =
    asking !== null ? (session?.reviewer === true ? "Waiting for the ticket's person" : "Waiting for your answer") : doing === "" ? "" : `${doing}…`;
  const clock = now === undefined ? undefined : () => now;
  const at = now ?? Date.now();
  // An answer that came too late: the card has gone, and this says why, until Claude asks again.
  const refused = step.step === "failed" && step.gone && asking === null ? step.message : null;
  const sentStatus = live ? "Sent. Claude reads it after its current step." : "Sent, but the session ended before Claude read it.";
  return (
    <Card
      title={
        live ? (
          <>
            Live activity
            {/* The heading says it already; the mark is for the eye. */}
            <span className="run-live" aria-hidden="true">
              <span className="run-live__dot" />
              Live
            </span>
          </>
        ) : (
          "Activity"
        )
      }
      end={
        <>
          {live && <span>Streaming from the worker · newest at the bottom</span>}
          <DataAge at={events.at} failed={events.error !== null} now={clock} />
        </>
      }
    >
      {count === 0 && events.error !== null && <Notice>{`The run's steps could not be fetched: ${events.error}`}</Notice>}
      {count === 0 ? (
        events.error === null && asking === null && <p className="run-quiet">{emptyWords(events, state)}</p>
      ) : (
        <ol
          ref={list}
          className="run-events"
          aria-label="Steps, oldest first"
          tabIndex={0}
          onScroll={() => {
            const box = list.current;
            if (box !== null) following.current = box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM;
          }}
        >
          {entries.map((entry) => rowsOf(entry, run.startedAt, session, live))}
          {left.map((message) => (
            <PersonSays
              key={`sent-${message.id}`}
              who={null}
              heading="You"
              status={sentStatus}
              from={run.startedAt}
            >
              <p className="run-say__words">{message.text}</p>
            </PersonSays>
          ))}
        </ol>
      )}
      {session !== undefined && asking !== null && session.reviewer !== true && (
        <div
          className="run-asking"
          onFocus={() => {
            inCard.current = true;
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) inCard.current = false;
          }}
        >
          <AskCard pending={asking} step={step} onSend={session.answer.send} now={at} />
        </div>
      )}
      {refused !== null && (
        <p className="run-asking__news" role="status">
          {`Your answer was not sent. ${refused}`}
        </p>
      )}
      {transcriptSaved(events.events) && <Transcript transcript={transcript} now={at} />}
      {live && <RunNow text={nowText} />}
    </Card>
  );
}
