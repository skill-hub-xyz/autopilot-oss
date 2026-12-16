import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { PUSH_STATE_IDS, alertWords } from "@autopilot/core/screens";
import { alertsOfferDeclined, alertsTurnedOff, declineAlertsOffer, turnAlertsOff } from "../api/client";
import type { PushSent, ShellAsk } from "../api/types";
import { navigate, pathTo } from "../lib/router";
import { PATHS } from "../routes";
import { canPush, isTestAlert, onAlertClicked, onAlertShown, pushChecked, pushOff, pushOn, pushState, pushTest, pushedHere } from "./push";

/**
 * Where browser alerts stand: the browser has none, it blocks Autopilot's, they are off, or on.
 * A page cannot take back the browser's permission, so turning them off is kept in the browser (see the client module).
 */
export type AlertState = "unsupported" | "blocked" | "off" | "on";

const notifications = (): typeof Notification | null =>
  typeof window !== "undefined" && "Notification" in window ? window.Notification : null;

export function alertState(): AlertState {
  const api = notifications();
  if (!api) return "unsupported";
  if (api.permission === "denied") return "blocked";
  if (api.permission !== "granted") return "off";
  return alertsTurnedOff() ? "off" : "on";
}

/**
 * Whether the line under the top bar offers alerts: while this browser has never been asked,
 * and the person has neither answered Not now nor turned them off here. The top bar's button is
 * easy to miss, and without alerts nothing tells a person that Claude asked, that a run stopped
 * or that a ticket is ready to merge.
 */
export function offersAlerts(): boolean {
  const api = notifications();
  return api !== null && api.permission === "default" && !alertsTurnedOff() && !alertsOfferDeclined();
}

/** What a page needs of the alerts to say, at the right moment, that they are off: the ticket's page while a run goes. */
export interface AlertsHere {
  state: AlertState;
  /** The line under the top bar offers them now: a page says nothing more. */
  offered: boolean;
  turnOn: () => void;
}

/** The frame's alerts, for its pages. Without a frame (a test of one page): alerts are not known, and nothing is said. */
export const AlertsContext = createContext<AlertsHere>({ state: "unsupported", offered: false, turnOn: () => {} });

export const useAlertsHere = (): AlertsHere => useContext(AlertsContext);

/**
 * Where an alert leads: the ticket's page, whatever asks. It takes every answer, a session's
 * question too, which it shows at its top; the run's page is the live view. An older API's
 * `page` is not followed.
 */
export const askPath = (ask: ShellAsk): string => pathTo(PATHS.feature, { key: ask.ticketKey });

/**
 * Where alerts reach a person: on the computer, with Autopilot open or not (pushed, push.ts), or
 * only while Autopilot is open in a tab (the page's own).
 */
export type AlertReach = "computer" | "tab";

/** One alert. A click brings Autopilot forward on the ticket's page, where it is answered. */
function show(ask: ShellAsk): void {
  const api = notifications();
  if (!api) return;
  const { title, body } = alertWords(ask);
  try {
    // The same tag in two tabs is one alert: the second takes the first's place.
    const alert = new api(title, { body, tag: ask.id });
    alert.onclick = () => {
      window.focus();
      navigate(askPath(ask));
      alert.close();
    };
  } catch {
    // Some browsers make alerts only through a service worker. Autopilot has none: no alert.
  }
}

/**
 * Where a test alert stands. `sent`: it was handed over, and should show on the computer now.
 * Pushed by Autopilot, `got` says whether this browser has it from its push service: the
 * service worker says so when it shows it. A page cannot see whether the computer then showed
 * it: the computer may hide a browser's alerts, and tells nobody (hiddenHelp). `failed`: it
 * did not go out, and `words` say why.
 */
export type AlertTest =
  | { step: "idle" }
  | { step: "sending" }
  | { step: "sent"; by: "push"; got: "waiting" | "yes" | "no" }
  | { step: "sent"; by: "tab" }
  | { step: "failed"; words: string };

const IDLE: AlertTest = { step: "idle" };

/** How long a pushed test alert may take to reach the browser before the panel says it has not come. */
export const GOT_WAIT_MS = 10_000;

/**
 * How long a page waits to ask again about an ask Autopilot knows no push for: the page can see
 * an ask while its push is still going out (a push may take 4 seconds), and only then is what
 * came of it kept.
 */
export const RESULT_WAIT_MS = 6_000;

/** The page's own test alert, as Autopilot pushes one to a browser that asks. False when the browser made none. */
function showTest(): boolean {
  const api = notifications();
  if (!api) return false;
  try {
    new api("Autopilot test alert", {
      body: "Alerts reach this computer. When Claude asks, one like this comes, while Autopilot is open in a tab.",
      tag: `autopilot:test:${Date.now()}`,
    });
    return true;
  } catch {
    // As in show(): a browser that makes alerts only through a service worker shows none.
    return false;
  }
}

/** The page's own test alert, and what it came to. */
const tabTest = (): AlertTest =>
  showTest() ? { step: "sent", by: "tab" } : { step: "failed", words: "This browser could not show an alert from this tab." };

/** Why a push service did not take an alert, for the person. */
const refusedWords = (status: number): string =>
  status === 0
    ? "The browser's push service could not be reached. Try again in a minute."
    : `The browser's push service did not take the alert (it answered ${status}). Turn alerts off and on again.`;

/**
 * What to do when an alert was handed over and nothing showed. The computer decides whether a
 * browser's alerts show, and a page cannot see what it decided, so the person is told where
 * to look. `platform` is the browser's name for the computer, such as "macOS" or "MacIntel".
 */
export function hiddenHelp(platform: string): string {
  if (/mac/i.test(platform)) {
    return "Nothing showed? Then this Mac is hiding this browser's alerts. Open System Settings, then Notifications, pick this browser, and turn on Allow notifications. A Focus hides them too.";
  }
  if (/win/i.test(platform)) {
    return "Nothing showed? Then Windows is hiding this browser's alerts. Open Settings, then System, then Notifications, and turn this browser on. Do not disturb hides them too.";
  }
  return "Nothing showed? Then this computer is hiding this browser's alerts. Allow them in the computer's notification settings, and check that Do not disturb is off.";
}

/** The browser's name for the computer it runs on. Empty when it does not say. */
export function platformHere(): string {
  if (typeof navigator === "undefined") return "";
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  return data?.platform || navigator.platform || "";
}

/**
 * Alerts for what Claude asks. Turned on in a browser that can take pushed alerts, it is
 * subscribed to them: Autopilot pushes each new ask, and the service worker shows it on the
 * computer, with Autopilot open or not. Elsewhere the page makes its own, while Autopilot is
 * open in a tab: one for each ask that appears after the page opened. What already waited when
 * it opened is on Home and in the top bar's count. `asks` is the frame's data, asked for again
 * every 30 seconds.
 *
 * The page does not take it on trust that pushed alerts come. Each visit, and each time the
 * alerts panel opens (`opened`), it checks that Autopilot still pushes here. For each new ask
 * it sees, it asks whether Autopilot's push for that ask went out, and makes the alert itself
 * when it did not, or when Autopilot knows of none for it a few seconds on: once, and not when
 * the service worker already showed it. Turning alerts on brings a first alert at once, and `sendTest` another whenever it is
 * asked for: the one way to see that alerts reach the computer. `last` is what the browser's
 * push service said to the last alert Autopilot pushed here.
 */
export function useAskAlerts(asks: readonly ShellAsk[] | null | undefined): {
  state: AlertState;
  reach: AlertReach;
  turnOn: () => Promise<void>;
  turnOff: () => void;
  test: AlertTest;
  sendTest: () => Promise<void>;
  last: PushSent | null;
  opened: () => void;
  /** The line under the top bar offers alerts (offersAlerts). */
  offered: boolean;
  /** Not now: the offer goes, and this browser keeps that. */
  later: () => void;
} {
  const [state, setState] = useState<AlertState>(alertState);
  const [offered, setOffered] = useState(offersAlerts);
  const [pushed, setPushed] = useState(pushedHere);
  const [test, setTest] = useState<AlertTest>(IDLE);
  const [last, setLast] = useState<PushSent | null>(null);
  const seen = useRef<Set<string> | null>(null);
  /** The alerts the service worker said it showed: the page makes none of its own for these. */
  const shownByWorker = useRef(new Set<string>());
  const live = useRef(true);
  /** Whether the service worker showed a test alert since the last one was asked for. */
  const got = useRef(false);
  /** The wait for the browser to get a pushed test alert. */
  const waiting = useRef<number | null>(null);
  const checking = useRef<Promise<void> | null>(null);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      if (waiting.current !== null) window.clearTimeout(waiting.current);
    };
  }, []);

  // The subscription, and whether Autopilot still pushes to it. One check at a time.
  const check = useCallback((): Promise<void> => {
    if (alertState() !== "on" || !canPush()) return Promise.resolve();
    checking.current ??= pushChecked(Date.now())
      .then((checked) => {
        if (!live.current || alertState() !== "on") return;
        setPushed(checked.pushed);
        if (checked.last !== undefined) setLast(checked.last);
      })
      .finally(() => {
        checking.current = null;
      });
    return checking.current;
  }, []);
  useEffect(() => {
    void check();
  }, [check]);

  // A click on a pushed alert moves an open page to where the ask is answered.
  useEffect(() => onAlertClicked((path) => navigate(path)), []);
  // The service worker showed a test alert: this browser has it from its push service.
  useEffect(
    () =>
      onAlertShown((id) => {
        shownByWorker.current.add(id);
        if (!isTestAlert(id)) return;
        got.current = true;
        setTest((was) => (was.step === "sent" && was.by === "push" ? { ...was, got: "yes" } : was));
      }),
    [],
  );

  /**
   * Pushed here, the service worker shows each ask, and the page makes none of its own. Unless
   * Autopilot's push for it did not go out, Autopilot knows of none for it (`again` is false
   * once it was asked twice), or Autopilot no longer pushes here: then the page's own is the
   * one alert there is, and in the last case the browser subscribes anew.
   */
  const confirm = useCallback(
    async (fresh: readonly ShellAsk[], again: boolean): Promise<void> => {
      const own = (ask: ShellAsk) => {
        if (!shownByWorker.current.has(ask.id)) show(ask);
      };
      const waiting: ShellAsk[] = [];
      for (let from = 0; from < fresh.length; from += PUSH_STATE_IDS) {
        const some = fresh.slice(from, from + PUSH_STATE_IDS);
        const stands = await pushState(some.map((ask) => ask.id));
        if (stands === null || !live.current) return;
        if (!stands.listed) {
          some.forEach(own);
          void check();
          continue;
        }
        if (stands.last !== null) setLast(stands.last);
        for (const ask of some) {
          if (!stands.results) {
            // An older API knows only the last alert: the page makes its own when that was this ask's and did not go out.
            if (stands.last?.id === ask.id && !stands.last.ok) own(ask);
            continue;
          }
          const result = stands.results.find((one) => one.id === ask.id);
          if (result === undefined && again) waiting.push(ask);
          else if (!result?.ok) own(ask);
        }
      }
      if (waiting.length === 0) return;
      window.setTimeout(() => {
        if (live.current) void confirm(waiting, false);
      }, RESULT_WAIT_MS);
    },
    [check],
  );

  useEffect(() => {
    if (!asks) return;
    if (seen.current === null) {
      seen.current = new Set(asks.map((ask) => ask.id));
      return;
    }
    const fresh: ShellAsk[] = [];
    for (const ask of asks) {
      if (seen.current.has(ask.id)) continue;
      seen.current.add(ask.id);
      if (alertState() !== "on") continue;
      if (pushedHere()) fresh.push(ask);
      else show(ask);
    }
    if (fresh.length > 0) void confirm(fresh, true);
  }, [asks, confirm]);

  /** A new test begins: nothing is known of it yet. */
  const begin = () => {
    got.current = false;
    if (waiting.current !== null) window.clearTimeout(waiting.current);
    waiting.current = null;
  };
  /** What a push service said to a pushed test alert: the panel says so, and then whether this browser got it. */
  const pushedTest = (sent: PushSent) => {
    setLast(sent);
    if (!sent.ok) {
      setTest({ step: "failed", words: refusedWords(sent.status) });
      return;
    }
    setTest({ step: "sent", by: "push", got: got.current ? "yes" : "waiting" });
    if (got.current) return;
    waiting.current = window.setTimeout(() => {
      waiting.current = null;
      setTest((was) => (was.step === "sent" && was.by === "push" && was.got === "waiting" ? { ...was, got: "no" } : was));
    }, GOT_WAIT_MS);
  };
  /** Has Autopilot push a test alert here. */
  const testPushed = async () => {
    const answer = await pushTest(Date.now());
    if (!live.current) return;
    setPushed(pushedHere());
    if (answer === null) {
      setTest({ step: "failed", words: "The test alert could not be sent. Try again." });
    } else if (!answer.listed || answer.last === null) {
      setTest({
        step: "failed",
        words: pushedHere()
          ? "Autopilot could not push to this browser. Turn alerts off and on again."
          : "Autopilot could not push to this browser. Alerts now come only while Autopilot is open in a tab. Turn them off and on to try again.",
      });
    } else {
      pushedTest(answer.last);
    }
  };

  const turnOn = async () => {
    turnAlertsOff(false);
    const api = notifications();
    if (api && api.permission === "default") await api.requestPermission();
    setState(alertState());
    // Answered, whichever way: the offer goes. Not answered: it stands.
    setOffered(offersAlerts());
    if (alertState() !== "on") return;
    // The first alert, so that the person sees one at once, or learns that it does not show.
    // Autopilot pushes one to a browser new to it, and a test to one it knows. Else this tab makes one.
    begin();
    setTest({ step: "sending" });
    const on = await pushOn(Date.now());
    if (!live.current) return;
    setPushed(on.pushed);
    if (!on.pushed) setTest(tabTest());
    else if (on.first !== null) pushedTest(on.first);
    else await testPushed();
  };
  const turnOff = () => {
    turnAlertsOff(true);
    setOffered(false);
    begin();
    setState(alertState());
    setPushed(false);
    setTest(IDLE);
    setLast(null);
    void pushOff();
  };
  const sendTest = async () => {
    if (alertState() !== "on") return;
    begin();
    setTest({ step: "sending" });
    if (pushedHere()) await testPushed();
    else setTest(tabTest());
  };
  // The panel opens: an earlier test's result goes, and where alerts stand is read again.
  const opened = useCallback(() => {
    setTest((was) => (was.step === "sending" ? was : IDLE));
    void check();
  }, [check]);
  const reach: AlertReach = (state === "on" ? pushed : canPush()) ? "computer" : "tab";
  const later = () => {
    declineAlertsOffer();
    setOffered(false);
  };
  return { state, reach, turnOn, turnOff, test, sendTest, last, opened, offered, later };
}
