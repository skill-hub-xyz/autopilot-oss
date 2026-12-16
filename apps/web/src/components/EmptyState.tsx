import type { ReactNode } from "react";
import "./empty-state.css";

/**
 * What a region shows when it has nothing: an icon, one line, and one action at most.
 * `detail` is for the reason, when there is one worth a second line.
 */
export function EmptyState({
  icon,
  line,
  detail,
  action,
  heading = false,
  role,
}: {
  icon: ReactNode;
  line: string;
  detail?: string;
  action?: ReactNode;
  /** Makes the line the page's heading, for a screen that is nothing but this. */
  heading?: boolean;
  role?: "status" | "alert";
}) {
  const Line = heading ? "h1" : "p";
  return (
    <div className="empty-state" role={role}>
      <div className="empty-state__icon">{icon}</div>
      <div className="empty-state__words">
        <Line className="empty-state__line">{line}</Line>
        {detail !== undefined && <p className="empty-state__detail">{detail}</p>}
      </div>
      {action}
    </div>
  );
}
