import type { ReactNode } from "react";
import { SAMPLE_DATA } from "../api/client";
import type { Session } from "../api/types";
import { Chip } from "../components/Chip";
import { StatusMark } from "../components/StatusPill";
import { plural } from "../lib/format";
import { Link } from "../lib/router";
import { PATHS } from "../routes";
import { AlertsMenu, type AlertsControl } from "./AlertsMenu";
import { UserMenu } from "./UserMenu";

/**
 * The bar across the top of every screen: alerts and their panel, how many decisions
 * wait on a person, and the account menu. The count links to Home, where the Needs you cards are. `start` is what a
 * screen puts on the left, such as Home's search.
 */
export function TopBar({
  session,
  needsYou,
  onSignOut,
  start,
  alerts,
}: {
  session: Session;
  start?: ReactNode;
  /** How many gates are open. Null while that is not known. */
  needsYou: number | null;
  onSignOut: () => void;
  /** Alerts for what Claude asks, and their panel. Left out: none. */
  alerts?: AlertsControl;
}) {
  return (
    <header className="topbar">
      <div className="topbar__start">
        {start}
        {SAMPLE_DATA && <Chip>Sample data</Chip>}
      </div>
      <div className="topbar__end">
        {alerts && <AlertsMenu {...alerts} />}
        {needsYou !== null && (
          <Link
            href={PATHS.home}
            className="needs-you-count"
            aria-label={`Needs you, ${plural(needsYou, "decision")} waiting`}
          >
            <StatusMark
              variant="pill"
              tone={needsYou > 0 ? "attention" : "neutral"}
              label="Needs you"
              count={needsYou}
            />
          </Link>
        )}
        <UserMenu session={session} onSignOut={onSignOut} />
      </div>
    </header>
  );
}
