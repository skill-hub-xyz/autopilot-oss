import { useEffect, useId, useRef, useState } from "react";
import type { FocusEvent } from "react";
import type { PushSent } from "../api/types";
import { Button } from "../components/Button";
import { BellIcon } from "../components/icons";
import { formatAgo } from "../lib/format";
import { hiddenHelp, platformHere, type AlertReach, type AlertState, type AlertTest } from "./alerts";

/** Alerts for what Claude asks, as the top bar shows and switches them (useAskAlerts). */
export interface AlertsControl {
  state: AlertState;
  reach?: AlertReach;
  onTurnOn: () => void;
  onTurnOff: () => void;
  /** Where a test alert stands. Left out: no test is offered. */
  test?: AlertTest;
  onTest?: () => void;
  /** What the browser's push service said to the last alert Autopilot pushed here. Null: none yet, or not known. */
  last?: PushSent | null;
  /** Called when the panel opens: the frame checks where alerts stand, and reads `last` again. */
  onOpen?: () => void;
  /** A new number opens the panel: alerts were turned on elsewhere, and their first alert's steps show in it. */
  openNow?: number;
}

/**
 * What alerts. Pushed, Autopilot sends all three; the page's own, made while a tab is open, are
 * only for what Claude asks.
 */
export const ALERT_KINDS: Record<AlertReach, string> = {
  computer: "when Claude asks, when a run stops or does not start, when a ticket is ready to merge, and when a scan finds something critical",
  tab: "when Claude asks",
};

const WHAT: Record<"on" | "off", Record<AlertReach, string>> = {
  on: {
    computer: `An alert comes to this computer ${ALERT_KINDS.computer}, with Autopilot open or not.`,
    tab: `A browser alert comes ${ALERT_KINDS.tab}, while Autopilot is open in a tab.`,
  },
  off: {
    computer: `Get an alert on this computer ${ALERT_KINDS.computer}, with Autopilot open or not.`,
    tab: `Get a browser alert ${ALERT_KINDS.tab}, while Autopilot is open in a tab.`,
  },
};

const BLOCKED =
  "This browser blocks Autopilot's alerts. Allow notifications for this site in the browser's settings, then load Autopilot again.";

/** What became of the last alert Autopilot pushed here, in a line. Null when its time cannot be read. */
function lastLine(last: PushSent, now: number): string | null {
  const ago = formatAgo(last.at, now);
  if (ago === "") return null;
  if (last.ok) return `The last alert went out ${ago}, and the browser's push service took it.`;
  const why = last.status === 0 ? "could not be reached" : `answered ${last.status}`;
  return `The last alert, ${ago}, did not go out: the browser's push service ${why}.`;
}

/** What a test alert that was handed over came to, in a line. */
function sentLine(test: Extract<AlertTest, { step: "sent" }>): string {
  if (test.by === "tab") return "This tab made a test alert. It should be on screen now.";
  if (test.got === "yes") return "This browser got the test alert and passed it to the computer. It should be on screen now.";
  if (test.got === "waiting") return "The test alert went out. Waiting for this browser to get it.";
  return "The test alert went out, but this browser has not got it. It may be cut off from its push service: check the network or VPN, load Autopilot again, and send another.";
}

/**
 * The top bar's alerts: a button that says where they stand, and under it a panel that turns
 * them on and off, says what became of the last one, and sends a test alert. A test is the one
 * way to see that alerts reach the computer. It says each step it can see: the push service
 * took it, the browser got it. The computer may then hide a browser's alerts and tell nobody,
 * so the panel says where to look when nothing showed. Escape or a click elsewhere closes it.
 * A browser without alerts shows nothing.
 */
export function AlertsMenu({ state, reach = "tab", onTurnOn, onTurnOff, test, onTest, last = null, onOpen, openNow = 0 }: AlertsControl) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openNow > 0) setOpen(true);
  }, [openNow]);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      root.current?.querySelector("button")?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Turned on or off from the panel, the button that was pressed is gone: the panel takes focus.
  const shown = useRef(state);
  useEffect(() => {
    if (shown.current === state) return;
    shown.current = state;
    if (open) panel.current?.focus({ preventScroll: true });
  }, [state, open]);

  if (state === "unsupported") return null;

  // Closed when focus goes on to another part of the page. Focus that leaves the page, as it
  // does while the browser asks whether to allow alerts, leaves the panel open.
  const closeWhenFocusMovesOn = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && !event.currentTarget.contains(next)) setOpen(false);
  };
  const toggle = () => {
    if (!open) onOpen?.();
    setOpen(!open);
  };

  const label = state === "on" ? "Alerts on" : state === "blocked" ? "Alerts blocked" : "Alerts off";
  const sending = test?.step === "sending";
  // A test's result says what became of the last alert: the line about it gives way.
  const tested = test?.step === "sent" || test?.step === "failed";
  const line = state === "on" && last !== null && !tested ? lastLine(last, Date.now()) : null;
  // Where to look when nothing showed, once the browser has the alert: until then the computer has had no say.
  const handedOver = test?.step === "sent" && (test.by === "tab" || test.got === "yes");
  return (
    <div className="alerts-menu" ref={root} onBlur={closeWhenFocusMovesOn}>
      <Button
        variant="ghost"
        size="compact"
        icon={<BellIcon />}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={toggle}
      >
        {/* On a phone the bell alone shows; the words stay for a screen reader. */}
        <span className="alerts-menu__label">{label}</span>
      </Button>
      {open && (
        // The panel takes focus on a click inside it, so that such a click does not close it.
        <div id={panelId} ref={panel} className="alerts-menu__panel" role="group" aria-label="Alerts" tabIndex={-1}>
          <p>{state === "blocked" ? BLOCKED : WHAT[state][reach]}</p>
          {line !== null && <p className="caption">{line}</p>}
          {state === "on" && test !== undefined && (
            <div className="alerts-menu__test" role="status">
              {test.step === "sent" && <p>{sentLine(test)}</p>}
              {handedOver && <p className="caption">{hiddenHelp(platformHere())}</p>}
              {test.step === "failed" && <p className="alerts-menu__failed">{test.words}</p>}
            </div>
          )}
          {state !== "blocked" && (
            <div className="alerts-menu__actions">
              {state === "off" && (
                <Button variant="secondary" size="compact" onClick={onTurnOn}>
                  Turn on alerts
                </Button>
              )}
              {state === "on" && onTest && (
                <Button variant="secondary" size="compact" disabled={sending} onClick={onTest}>
                  {sending ? "Sending" : "Send a test alert"}
                </Button>
              )}
              {state === "on" && (
                <Button variant="ghost" size="compact" onClick={onTurnOff}>
                  Turn off alerts
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
