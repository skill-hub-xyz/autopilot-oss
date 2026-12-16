import { Button } from "../components/Button";
import { BellIcon } from "../components/icons";
import type { AlertReach } from "./alerts";
import { ALERT_KINDS } from "./AlertsMenu";

/**
 * The line under the top bar that offers alerts, while this browser has never been asked
 * (offersAlerts): the top bar's button is easy to miss, and without alerts nothing tells a person
 * that Claude asked, that a run stopped, or that a ticket is ready to merge. Turn on alerts asks
 * the browser, and opens the top bar's panel, where the first alert's steps show. Not now is kept
 * in this browser: the button in the top bar still turns them on.
 */
export function AlertsOffer({ reach, onTurnOn, onLater }: { reach: AlertReach; onTurnOn: () => void; onLater: () => void }) {
  return (
    <section className="alerts-offer" aria-label="Alerts">
      <span className="alerts-offer__icon">
        <BellIcon />
      </span>
      <p className="alerts-offer__text">
        {reach === "computer"
          ? `Get an alert on this computer ${ALERT_KINDS.computer}, with Autopilot open or not.`
          : `Get a browser alert ${ALERT_KINDS.tab}, while Autopilot is open in a tab.`}
      </p>
      <div className="alerts-offer__actions">
        <Button variant="secondary" size="compact" onClick={onTurnOn}>
          Turn on alerts
        </Button>
        <Button variant="ghost" size="compact" onClick={onLater}>
          Not now
        </Button>
      </div>
    </section>
  );
}

/**
 * The ticket page's line while a run goes and alerts are off in this browser: said where it
 * matters, as nothing will tell the person when Claude asks or the run stops.
 */
export function AlertsOffHere({ onTurnOn }: { onTurnOn: () => void }) {
  return (
    <section className="alerts-offer" aria-label="Alerts are off">
      <span className="alerts-offer__icon">
        <BellIcon />
      </span>
      <p className="alerts-offer__text">
        Alerts are off in this browser, so nothing tells you when Claude asks or the run stops. Keep this page open, or turn them on.
      </p>
      <div className="alerts-offer__actions">
        <Button variant="secondary" size="compact" onClick={onTurnOn}>
          Turn on alerts
        </Button>
      </div>
    </section>
  );
}
