import { Link } from "../../lib/router";
import { teamPath } from "../mine";

/**
 * An admin's one line on Home while people who have signed in have no Linear account linked:
 * Autopilot could not match them, so they see only the unassigned tickets. It leads to Settings,
 * Team, where an admin links them. Nothing while everyone is linked, and for a member.
 */
export function UnlinkedLine({ count }: { count: number | undefined }) {
  if (count === undefined || count < 1) return null;
  return (
    <p className="no-link-line" role="note">
      {count === 1 ? "1 person has" : `${count} people have`} no Linear account linked yet, so they see only unassigned tickets.{" "}
      <Link className="text-link" href={teamPath()}>
        Link {count === 1 ? "it" : "them"} in Settings, Team
      </Link>
    </p>
  );
}
