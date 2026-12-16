import { useCallback, useEffect, useState } from "react";
import { useActions, useUpdating, useWait } from "../../api/actions";
import { failureWords } from "../../api/resource";
import { useSignedIn } from "../../api/signed-in";
import type { Params } from "../../lib/router";
import { startAnyway } from "../development/api";
import { sendAsk } from "../send/SendControl";
import { runStops } from "../waits";
import { getRunEvents } from "./api";
import { endOf, isLive, linksFor, shotsOf } from "./derive";
import { RunView, shownRunOf, type StartAnywayState } from "./Run";
import {
  useAnswer,
  useMessages,
  useRunEvents,
  useScreenshots,
  useSent,
  useStopRun,
  useTicketRuns,
  useTranscript,
} from "./useRun";

/**
 * Live run, as the router shows it at /run/:ticket. Every Send button, Home's in-flight card
 * and Development's in-progress row open it.
 *
 * The ticket's runs are read every 15 seconds; the run shown has its events read every 2,
 * until it is over. Once its events say it has ended, the ticket's runs are read again, so
 * that how it ended, and its pull request, come from the ticket's own notes. A ticket that
 * has had no run shows the Send sheet, and so does any ticket with no run under way when Send
 * opened the page (?send=1); once it is sent, the page waits for the run, reading its runs
 * every few seconds until it shows (see useSent). Create and start opens the page waiting for
 * that run (?sent=<when>). Stop run is waited for the same way, until the run has ended.
 * A coding run is a session: the person answers what it asks, and messages it, from here.
 * Once a web run's events say it saved screenshots, their addresses are asked for, and again
 * every 10 minutes while the page is looked at: each works for 15. A ticket Autopilot holds for
 * the tickets that block it says so, and may be started anyway from here as from its ticket's
 * page: the run is then waited for as after a send.
 */
export function RunPage({ params }: { params: Params }) {
  const key = (params.ticket ?? "").toUpperCase();
  // What the address asks for, read once.
  const [ask] = useState(() => sendAsk(window.location.search));
  // Whether the Send sheet was asked for, and whether it has sent the ticket since.
  const [asking, setAsking] = useState<"asked" | "sent" | "no">(ask.send ? "asked" : "no");
  const runs = useTicketRuns(key);
  const data = runs.data;
  const actions = useActions();
  const { sent, started } = useSent(key, data, ask.sentAt);
  useEffect(() => {
    // The wait has begun: a reload shows the page as it is, not the arrival again.
    if (ask.sentAt !== null) forgetAsk();
  }, [ask.sentAt]);
  const onStarted = useCallback(() => {
    setAsking((was) => (was === "asked" ? "sent" : was));
    forgetAsk();
    started();
  }, [started]);
  const run = data === null ? null : shownRunOf(data);
  const runId = run?.runId ?? null;
  const current = runs.data?.current ?? null;
  const currentId = current?.runId ?? null;
  // ECS has the run's task under way: a stream the server cannot find yet is still to come.
  const going = current !== null && current.runId === runId && isLive(current.state);
  const events = useRunEvents(runId, getRunEvents, going);
  const { reload } = runs;
  // ECS took the stop: the page, and every other screen, waits for the worker to end the run.
  const stopped = useCallback(() => {
    if (runId !== null) actions.wait(runStops(key, runId));
  }, [actions, key, runId]);
  const stop = useStopRun(runId, stopped);
  const stopping = useWait(key, "stop");
  const updating = useUpdating(key);
  const transcript = useTranscript(runId);
  // Taken or refused, an answer has the page ask at once where the session stands. An answer to
  // a question the run left for later starts the ticket's next run: the page waits for it.
  const { refresh } = events;
  const afterAnswer = useCallback(
    (resumes: boolean) => {
      refresh?.();
      if (resumes) started();
    },
    [refresh, started],
  );
  const answer = useAnswer(runId, afterAnswer);
  const [starting, setStarting] = useState(false);
  const [startFailed, setStartFailed] = useState<string | null>(null);
  const heldNow = data?.held !== undefined;
  useEffect(() => {
    if (!heldNow) setStarting(false);
  }, [heldNow]);
  const start: StartAnywayState = {
    starting,
    failed: startFailed,
    press: () => {
      setStarting(true);
      setStartFailed(null);
      startAnyway(key).then(
        // It reads as starting until the page reads it as no longer held.
        () => started(),
        (cause: unknown) => {
          setStarting(false);
          setStartFailed(`Not started. ${failureWords(cause)}`);
        },
      );
    },
    dismiss: () => setStartFailed(null),
  };
  const messages = useMessages(runId);
  // A message the session printed is this page's only if the signed-in person wrote it.
  const login = useSignedIn()?.login ?? null;

  const mine = run !== null && events.runId === runId;
  const overByEvents = mine && (events.done || endOf(events.events) !== null);
  const screenshots = useScreenshots(runId, mine ? linksFor(shotsOf(events.events)) : 0);
  useEffect(() => {
    // The run under way has ended by its events: the ticket says how.
    if (overByEvents && currentId !== null && currentId === runId) reload();
  }, [overByEvents, currentId, runId, reload]);

  return (
    <RunView
      ticketKey={key}
      runs={runs}
      events={events}
      stop={stop}
      transcript={transcript}
      sent={sent}
      stopping={stopping}
      onStopLate={() => actions.end(key, "stop")}
      updating={updating}
      // The run the sheet sent for has not shown in time: the sheet is offered again.
      asked={asking === "asked" || (asking === "sent" && sent === "late")}
      onStarted={onStarted}
      answer={answer}
      messages={messages}
      login={login}
      screenshots={screenshots}
      startAnyway={start}
    />
  );
}

/** Takes the ask out of the address bar, leaving the page where it is. */
function forgetAsk(): void {
  if (window.location.search !== "") window.history.replaceState(window.history.state, "", window.location.pathname);
}
