import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useActions, useWait } from "../../api/actions";
import { ApiError, SignedOutError } from "../../api/client";
import { failureWords, useResource, type Resource } from "../../api/resource";
import type {
  AskAnswer,
  EventsMissing,
  PendingAsk,
  RunEvent,
  ScreenshotLinks,
  TicketRuns,
  TranscriptLink,
} from "../../api/types";
import { runIdsOf, runStarts, runsKey } from "../waits";
import {
  answerAsk,
  getRunEvents,
  getScreenshots,
  getTicketRuns,
  getTranscript,
  sendSessionMessage,
  stopRun,
  type EventsPage,
} from "./api";

/** How often the ticket's runs are asked for again while the page is looked at. */
export const RUNS_REFRESH_MS = 15_000;
/** How often a run's events are asked for while it goes. */
export const POLL_MS = 2_000;
/** How long to wait after a page of events could not be had: longer each time, up to the last. */
export const RETRY_MS = [2_000, 5_000, 10_000, 20_000] as const;
/** A page that has not come by then is given up, so it cannot hold up the next. */
const GIVE_UP_MS = 30_000;
/** How often a run under way that the server cannot find yet is asked for again. */
export const NOT_FOUND_YET_MS = 5_000;

/** After a send: `waiting` for the ticket's new run to show, `late` once 3 minutes went by without it. */
export type SentState = "waiting" | "late";

/**
 * After Start run, or Watch the run on a ticket that is with Autopilot already, or on arriving
 * from Create and start (`sentAt`, when it sent the ticket). It is the wait every screen starts
 * for a run that was sent for (runStarts in screens/waits.ts), so the ticket's page, Home and
 * this page all show it: the ticket's runs are read at once and then every few seconds until
 * its new run shows, for up to 3 minutes; after that the screen says the run has not started.
 * The run shows once one is under way, or once the ticket has a run it did not have when it was
 * sent (for an arrival, one that started after it was sent): then the screen shows that, and
 * the wait is over. So is it once the ticket turns out to be held for the tickets that block it:
 * no run is coming, and the screen says it is held.
 */
export function useSent(
  key: string,
  runs: TicketRuns | null,
  sentAt: number | null = null,
): { sent: SentState | null; started: () => void } {
  const actions = useActions();
  const wait = useWait(key, "run");
  // An arrival that was sent elsewhere waits from its first drawing, before the wait is begun.
  const [arriving, setArriving] = useState(sentAt !== null);
  const waits = useRef(wait !== null);
  useEffect(() => {
    waits.current = wait !== null;
  });
  useEffect(() => {
    if (sentAt === null) return;
    // The screen that sent it may have begun the wait already: then that one goes on.
    if (!waits.current) actions.wait(runStarts(key, { since: sentAt }));
    setArriving(false);
  }, [actions, key, sentAt]);

  const started = useCallback(() => {
    actions.wait(runStarts(key, { known: runs === null ? [] : runIdsOf(runs) }));
  }, [actions, key, runs]);

  // A wait begun on the ticket's page ends a moment after its run shows here: the run counts.
  // A ticket that is held waits for nothing: the page says it is held.
  const shows = runs !== null && (runs.current !== null || runs.held !== undefined);
  return {
    sent: shows ? null : wait !== null ? (wait.late ? "late" : "waiting") : arriving ? "waiting" : null,
    started,
  };
}

/** The ticket's runs: the one under way, and the ones before it. */
export function useTicketRuns(key: string): Resource<TicketRuns> {
  return useResource(runsKey(key), (signal) => getTicketRuns(key, signal), { refreshMs: RUNS_REFRESH_MS });
}

export interface RunEventsState {
  runId: string | null;
  /** Oldest first, each once. */
  events: RunEvent[];
  /** Nothing more will come. */
  done: boolean;
  /** Why there are none, when the server says. */
  missing: EventsMissing | null;
  /** When the last page came, in ms. Null: none has yet. */
  at: number | null;
  /** Why the last page could not be had. The events already shown stay. */
  error: string | null;
  /**
   * The question or plan the session waits on, as the last page said. Null when it waits on
   * none, once the run is over, and from a server that predates sessions.
   */
  pending?: PendingAsk | null;
  /** Whether the server knows sessions: its pages say what the session waits on. */
  sessions?: boolean;
  /** Asks for the next page now, rather than at the next tick. Nothing while one is on its way. */
  refresh?: () => void;
}

export type LoadEvents = (runId: string, after: string | null, signal: AbortSignal) => Promise<EventsPage>;

const noEvents = (runId: string | null): RunEventsState => ({
  runId,
  events: [],
  done: false,
  missing: null,
  at: null,
  error: null,
  pending: null,
  sessions: false,
});

/**
 * A run's events as they come: a page every two seconds, each from where the last one
 * stopped, until the server says nothing more will come. A page that could not be had is
 * asked for again a little later, and what came before stays on screen. A tab in the
 * background asks nothing, and goes on when it is looked at again.
 *
 * `going` says ECS has this run's task under way. A run launched a moment ago may not be
 * listed by ECS yet, and has printed nothing to be found by: the server finds no record of
 * it. While the run is under way that is not the last word, so the run counts as starting
 * and is asked for again from the start every few seconds. A run that was given up on that
 * way is asked for again if it is under way later.
 */
export function useRunEvents(
  runId: string | null,
  load: LoadEvents = getRunEvents,
  going = false,
): RunEventsState {
  const [state, setState] = useState<RunEventsState>(() => noEvents(runId));
  // Another run is another stream: it starts with nothing.
  let shown = state;
  if (state.runId !== runId) {
    shown = noEvents(runId);
    setState(shown);
  }
  const goingNow = useRef(going);
  useEffect(() => {
    goingNow.current = going;
  });
  // Asked again from the start each time this goes up.
  const [round, setRound] = useState(0);
  // Asks for the next page at once, while a round is waiting for its next tick.
  const poke = useRef<(() => void) | null>(null);
  const givenUp = shown.done && shown.events.length === 0 && shown.missing === "no_log";
  useEffect(() => {
    if (going && givenUp) setRound((was) => was + 1);
  }, [going, givenUp]);

  useEffect(() => {
    if (runId === null) return;
    let live = true;
    let timer: number | undefined;
    let flight: AbortController | null = null;
    /** Stopped while the tab is in the background. */
    let waiting = false;
    let cursor: string | null = null;
    let failures = 0;
    const seen = new Set<number>();

    const ask = async () => {
      timer = undefined;
      if (!live) return;
      if (document.visibilityState === "hidden") {
        waiting = true;
        return;
      }
      const controller = new AbortController();
      flight = controller;
      const giveUp = window.setTimeout(() => controller.abort(), GIVE_UP_MS);
      try {
        const page = await load(runId, cursor, controller.signal);
        if (!live) return;
        failures = 0;
        // Each event once, whatever happens to a page on the way.
        const fresh = page.events.filter((event) => !seen.has(event.seq));
        for (const event of fresh) seen.add(event.seq);
        const notFoundYet = page.missing === "no_log" && seen.size === 0 && goingNow.current;
        cursor = notFoundYet ? null : page.next;
        const done = !notFoundYet && (page.done || page.next === null);
        setState((now) => {
          if (now.runId !== runId) return now;
          // A round that starts again may bring events that are already shown.
          const shownSeqs = new Set(now.events.map((event) => event.seq));
          const added = fresh.filter((event) => !shownSeqs.has(event.seq));
          return {
            runId,
            events: added.length > 0 ? [...now.events, ...added] : now.events,
            done,
            missing: notFoundYet ? "starting" : page.missing,
            at: Date.now(),
            error: null,
            // A run that is over waits on nothing, whatever its last page said, unless it left its
            // question for later: that is still answered here, and starts the ticket's next run.
            pending: done && page.pending?.parkedAt === undefined ? null : (page.pending ?? null),
            sessions: now.sessions === true || page.pending !== undefined,
          };
        });
        if (!done) timer = window.setTimeout(ask, notFoundYet ? NOT_FOUND_YET_MS : POLL_MS);
      } catch (cause) {
        // A call that ended the session has nothing to say here: the sign-in screen is shown.
        if (!live || cause instanceof SignedOutError) return;
        failures += 1;
        setState((now) => (now.runId !== runId ? now : { ...now, error: failureWords(cause) }));
        timer = window.setTimeout(ask, RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]);
      } finally {
        window.clearTimeout(giveUp);
        if (flight === controller) flight = null;
      }
    };

    const lookedAt = () => {
      if (!waiting || document.visibilityState === "hidden") return;
      waiting = false;
      void ask();
    };
    poke.current = () => {
      // A page on its way says what is new anyway, and a stream that has ended has no next page.
      if (!live || flight !== null || timer === undefined) return;
      window.clearTimeout(timer);
      void ask();
    };
    document.addEventListener("visibilitychange", lookedAt);
    void ask();
    return () => {
      live = false;
      poke.current = null;
      window.clearTimeout(timer);
      flight?.abort();
      document.removeEventListener("visibilitychange", lookedAt);
    };
  }, [runId, load, round]);

  const refresh = useCallback(() => poke.current?.(), []);
  return useMemo(() => ({ ...shown, refresh }), [shown, refresh]);
}

export type StopStep =
  | { step: "idle" }
  /** Stop run was pressed once: it asks to be sure. */
  | { step: "confirm" }
  | { step: "stopping" }
  /** ECS took the stop. `ticketTold` is false when the ticket could not be told. */
  | { step: "stopped"; ticketTold: boolean }
  /** The run had ended already: there was nothing to stop. */
  | { step: "over" }
  | { step: "failed"; message: string };

export interface StopState {
  now: StopStep;
  ask: () => void;
  confirm: () => void;
  cancel: () => void;
}

/**
 * Stop run takes two presses: Stop run, then Stop run again beside Keep running. A stray
 * click does not end an hour's work. `stopped` is called once ECS has taken the stop.
 */
export function useStopRun(runId: string | null, stopped: () => void = () => {}): StopState {
  const [state, setState] = useState<{ runId: string | null; now: StopStep }>({ runId, now: { step: "idle" } });
  let now = state.now;
  if (state.runId !== runId) {
    now = { step: "idle" };
    setState({ runId, now });
  }
  const after = useRef(stopped);
  useEffect(() => {
    after.current = stopped;
  });
  const busy = useRef(false);

  const set = useCallback(
    (step: StopStep) => setState((was) => (was.runId === runId ? { runId, now: step } : was)),
    [runId],
  );
  const ask = useCallback(() => set({ step: "confirm" }), [set]);
  const cancel = useCallback(() => set({ step: "idle" }), [set]);
  const confirm = useCallback(() => {
    if (runId === null || busy.current) return;
    busy.current = true;
    set({ step: "stopping" });
    stopRun(runId)
      .then(
        (result) => {
          set(result.ok ? { step: "stopped", ticketTold: result.ticketTold !== false } : { step: "over" });
          after.current();
        },
        (cause: unknown) => {
          if (cause instanceof SignedOutError) return;
          set({ step: "failed", message: failureWords(cause) });
        },
      )
      .finally(() => {
        busy.current = false;
      });
  }, [runId, set]);

  return { now, ask, confirm, cancel };
}

export type TranscriptStep =
  | { step: "idle" }
  | { step: "loading" }
  | { step: "ready"; link: TranscriptLink }
  | { step: "failed"; message: string };

export interface TranscriptState {
  now: TranscriptStep;
  /** Asks for an address to download it from. */
  get: () => void;
}

/** The run's transcript: an address to download it from, asked for when the person wants it. */
export function useTranscript(runId: string | null): TranscriptState {
  const [state, setState] = useState<{ runId: string | null; now: TranscriptStep }>({
    runId,
    now: { step: "idle" },
  });
  let now = state.now;
  if (state.runId !== runId) {
    now = { step: "idle" };
    setState({ runId, now });
  }
  const get = useCallback(() => {
    if (runId === null) return;
    const set = (step: TranscriptStep) => setState((was) => (was.runId === runId ? { runId, now: step } : was));
    set({ step: "loading" });
    getTranscript(runId).then(
      (link) => set({ step: "ready", link }),
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        set({ step: "failed", message: failureWords(cause) });
      },
    );
  }, [runId]);
  return { now, get };
}

/** How often the screenshots' addresses are asked for again while the page is looked at: well inside the 15 minutes each works. */
export const SCREENSHOT_LINKS_REFRESH_MS = 10 * 60_000;

/**
 * Addresses to show the run's screenshots from, once its events say how many it saved: none
 * while `count` is 0. A tab that comes back after a while asks again before it shows them.
 */
export function useScreenshots(runId: string | null, count: number): Resource<ScreenshotLinks> {
  const key = runId === null || count === 0 ? null : `/api/runs/${runId}/screenshots?count=${count}`;
  return useResource(key, (signal) => getScreenshots(runId ?? "", count, signal), {
    refreshMs: SCREENSHOT_LINKS_REFRESH_MS,
    freshMs: SCREENSHOT_LINKS_REFRESH_MS / 2,
  });
}

/** The time, every second while `running`: the run's clock. */
export function useTicking(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

/** What a refusal of the server's says in its own words, as a sentence, when it says anything short. */
function saidOr(cause: unknown, otherwise: string): string {
  const said = cause instanceof ApiError ? (cause.said ?? "").trim() : "";
  if (said === "" || said.length > 300) return otherwise;
  const sentence = `${said.charAt(0).toUpperCase()}${said.slice(1)}`;
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/**
 * The answer card after Send answer. `sent`: the server took it, and the card shows it
 * answered until the session's own answer event comes; `resumes` when the run was over and
 * the answer starts the ticket's next run, which picks the session back up. `failed`: it was
 * not taken; `gone` when that is for good, because the ask was answered already or the
 * session is over.
 */
export type AnswerStep =
  | { step: "idle" }
  | { step: "sending"; askId: string; answer: AskAnswer }
  | { step: "sent"; askId: string; answer: AskAnswer; resumes?: true }
  | { step: "failed"; askId: string; message: string; gone: boolean };

export interface AnswerState {
  now: AnswerStep;
  send: (askId: string, answer: AskAnswer) => void;
}

/** An answer that came too late: the first answer wins, and a session that ended takes none. */
export const ANSWER_GONE = "This was answered already, or the session has ended.";

/**
 * An answer to a question left for later, refused because the ticket's next run could not start:
 * the server's words are shown. `gone`: a run is going already, and has the answer. Otherwise
 * the card stays, to send again.
 */
const NOT_STARTED = new Map<string, boolean>([
  ["Autopilot is paused", false],
  ["another post to this ticket is on its way", false],
  ["the post stopped partway: send it again", false],
  ["the run is pausing: send your answer again in a minute", false],
  ["Autopilot is working on this ticket", true],
]);

/** Why an answer was not taken, by what the server answered. */
function answerRefused(cause: unknown): { message: string; gone: boolean } {
  const status = cause instanceof ApiError ? cause.status : null;
  if (status === 409) {
    const gone = NOT_STARTED.get(cause instanceof ApiError ? (cause.said ?? "").trim() : "");
    return gone === undefined ? { message: ANSWER_GONE, gone: true } : { message: saidOr(cause, ANSWER_GONE), gone };
  }
  if (status === 400) return { message: saidOr(cause, "The answer does not fit the question."), gone: false };
  // A server from before sessions has no such route.
  if (status === 404) return { message: "This run takes no answers from the page.", gone: true };
  return { message: failureWords(cause), gone: false };
}

/**
 * Sending the person's answer to the question or plan the session waits on. One answer at a
 * time. Taken or refused, `after` is called, so the page asks at once where the session
 * stands: a refusal that comes too late shows who answered, or that the session ended. It is
 * told when the answer starts the ticket's next run, for the page to wait for that run.
 */
export function useAnswer(runId: string | null, after: (resumes: boolean) => void = () => {}): AnswerState {
  const [state, setState] = useState<{ runId: string | null; now: AnswerStep }>({ runId, now: { step: "idle" } });
  let now = state.now;
  if (state.runId !== runId) {
    now = { step: "idle" };
    setState({ runId, now });
  }
  const then = useRef(after);
  useEffect(() => {
    then.current = after;
  });
  const busy = useRef(false);
  const set = useCallback(
    (step: AnswerStep) => setState((was) => (was.runId === runId ? { runId, now: step } : was)),
    [runId],
  );
  const send = useCallback(
    (askId: string, answer: AskAnswer) => {
      if (runId === null || busy.current) return;
      busy.current = true;
      set({ step: "sending", askId, answer });
      let resumes = false;
      answerAsk(runId, { askId, answer })
        .then(
          (taken) => {
            resumes = taken.resumes === true;
            set({ step: "sent", askId, answer, ...(resumes ? { resumes: true as const } : {}) });
          },
          (cause: unknown) => {
            if (cause instanceof SignedOutError) return;
            set({ step: "failed", askId, ...answerRefused(cause) });
          },
        )
        .finally(() => {
          busy.current = false;
          then.current(resumes);
        });
    },
    [runId, set],
  );
  return { now, send };
}

/** A message sent from this page, shown as on its way until the session shows it. */
export interface SentMessage {
  /** Counts up within the page. */
  id: number;
  text: string;
  /** The newest step's number when it was sent: only a later step can be it. */
  after: number;
}

export type MessageStep = { step: "idle" } | { step: "sending" } | { step: "failed"; message: string };

export interface MessagesState {
  /** Taken by the server, oldest first. */
  sent: SentMessage[];
  now: MessageStep;
  /** Sends one. Resolves true once the server took it. */
  send: (text: string, after: number) => Promise<boolean>;
}

/** Why a message was not taken, by what the server answered. */
function messageRefused(cause: unknown): string {
  const status = cause instanceof ApiError ? cause.status : null;
  if (status === 409) return "The session has ended, so the message was not sent.";
  if (status === 404) return "This run takes no messages from the page.";
  if (status === 400) return saidOr(cause, "The message was refused.");
  return failureWords(cause);
}

/** Messages to Claude while the session runs: one on its way at a time. */
export function useMessages(runId: string | null): MessagesState {
  const [state, setState] = useState<{ runId: string | null; sent: SentMessage[]; now: MessageStep }>({
    runId,
    sent: [],
    now: { step: "idle" },
  });
  let shown = state;
  if (state.runId !== runId) {
    shown = { runId, sent: [], now: { step: "idle" } };
    setState(shown);
  }
  const busy = useRef(false);
  const count = useRef(0);
  const send = useCallback(
    async (text: string, after: number): Promise<boolean> => {
      if (runId === null || busy.current) return false;
      busy.current = true;
      const mine = (change: (was: typeof state) => typeof state) =>
        setState((was) => (was.runId === runId ? change(was) : was));
      mine((was) => ({ ...was, now: { step: "sending" } }));
      try {
        await sendSessionMessage(runId, text);
        count.current += 1;
        const message: SentMessage = { id: count.current, text, after };
        mine((was) => ({ ...was, sent: [...was.sent, message], now: { step: "idle" } }));
        return true;
      } catch (cause) {
        if (!(cause instanceof SignedOutError)) {
          mine((was) => ({ ...was, now: { step: "failed", message: messageRefused(cause) } }));
        }
        return false;
      } finally {
        busy.current = false;
      }
    },
    [runId],
  );
  return { sent: shown.sent, now: shown.now, send };
}
