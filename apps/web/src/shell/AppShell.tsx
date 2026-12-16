import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { DestinationKey, Session, ShellData } from "../api/types";
import { useNarrowLayout } from "../lib/hooks";
import { AlertsContext, useAskAlerts, type AlertsHere } from "./alerts";
import { AlertsOffer } from "./AlertsOffer";
import { Sidebar } from "./Sidebar";
import { TopBar } from "./TopBar";
import "./shell.css";

/** The frame around every signed-in screen: the sidebar, the top bar, and the page. */
export function AppShell({
  session,
  path,
  current,
  shell,
  topStart,
  onSignOut,
  children,
}: {
  session: Session;
  path: string;
  /** The sidebar entry the page belongs under. */
  current: DestinationKey | "new" | null;
  /** The frame's data: badges, agent slots, decisions waiting. Null while it is not known. */
  shell: ShellData | null;
  /** What the page puts at the start of the top bar, such as Home's search. */
  topStart?: ReactNode;
  onSignOut: () => void;
  children: ReactNode;
}) {
  // The sidebar starts collapsed in a narrow window. A person can change it, and it
  // follows the window again when the width crosses the breakpoint.
  const narrow = useNarrowLayout();
  const [collapsed, setCollapsed] = useState(narrow);
  useEffect(() => setCollapsed(narrow), [narrow]);

  // An alert for each new thing Claude asks: pushed to this computer, or made by this tab.
  const alerts = useAskAlerts(shell?.asks);
  // Turned on from a line on the page, the top bar's panel opens to show the first alert's steps.
  const [panelNow, setPanelNow] = useState(0);
  const turnOnHere = () => {
    setPanelNow((n) => n + 1);
    void alerts.turnOn();
  };
  const here: AlertsHere = { state: alerts.state, offered: alerts.offered, turnOn: turnOnHere };

  // A new page moves focus to the page, so a screen reader starts reading there.
  const main = useRef<HTMLElement>(null);
  const shownPath = useRef(path);
  useEffect(() => {
    if (shownPath.current === path) return;
    shownPath.current = path;
    main.current?.focus({ preventScroll: true });
  }, [path]);

  return (
    <div className="shell" data-sidebar={collapsed ? "collapsed" : "expanded"}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Sidebar
        current={current}
        shell={shell}
        collapsed={collapsed}
        onToggle={() => setCollapsed(!collapsed)}
      />
      <div className="shell__body">
        <TopBar
          session={session}
          needsYou={shell?.needsYou ?? null}
          start={topStart}
          onSignOut={onSignOut}
          alerts={{
            state: alerts.state,
            reach: alerts.reach,
            onTurnOn: () => void alerts.turnOn(),
            onTurnOff: alerts.turnOff,
            test: alerts.test,
            onTest: () => void alerts.sendTest(),
            last: alerts.last,
            onOpen: alerts.opened,
            openNow: panelNow,
          }}
        />
        <main id="main" className="shell__main" ref={main} tabIndex={-1}>
          <div className="page">
            {alerts.offered && <AlertsOffer reach={alerts.reach} onTurnOn={turnOnHere} onLater={alerts.later} />}
            <AlertsContext.Provider value={here}>{children}</AlertsContext.Provider>
          </div>
        </main>
      </div>
    </div>
  );
}
