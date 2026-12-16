import { useState } from "react";
import { SIGN_IN_PROVIDER, type Refused } from "../api/client";
import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { LockIcon } from "../components/icons";
import { useDocumentTitle } from "../lib/hooks";
import { Panel } from "./Panel";

/**
 * Why this account may not come in, and who to ask, in plain words. The organization's members
 * come in; an account that is not one (or left it) is told so. While Autopilot cannot see the
 * organization's members, only the accounts set at install come in, and it says that instead; and
 * so while the sign-in provider does not answer for over an hour. A server from before the team gives no reason,
 * and the words are the ones it always had.
 */
export function noAccessWords({ login, org, why }: Refused): string {
  const who = login === null ? "You are signed in" : `You are signed in as ${login}`;
  if (why === "not-member" && org !== undefined) {
    return (
      `${who}, but this account is not a member of ${org} on ${SIGN_IN_PROVIDER}, and Autopilot lets in only its members. ` +
      `Ask an owner of ${org} to add you, then sign in again.`
    );
  }
  if (why === "install-only" && org !== undefined) {
    return (
      `${who}. Autopilot cannot see who is in ${org} yet, so only the accounts set at install can sign in. ` +
      `Ask an owner of ${org} to approve Autopilot's new permission in ${SIGN_IN_PROVIDER}, then sign in again.`
    );
  }
  if (why === "unread" && org !== undefined) {
    return (
      `${who}. Autopilot cannot read who is in ${org} from ${SIGN_IN_PROVIDER} right now, so only the accounts set at install can sign in. ` +
      `Try again in a few minutes.`
    );
  }
  return `${who}, but this account is not on Autopilot's list. Ask an admin to add it, or sign out and use another account.`;
}

/** Shown to an account that signed in but may not use Autopilot. */
export function NoAccess({ refused, onSignOut }: { refused: Refused; onSignOut: () => void }) {
  useDocumentTitle("No access · Autopilot");
  const [leaving, setLeaving] = useState(false);
  return (
    <Panel>
      <EmptyState
        heading
        icon={<LockIcon />}
        line="No access"
        detail={noAccessWords(refused)}
        action={
          <Button
            variant="tertiary"
            disabled={leaving}
            onClick={() => {
              setLeaving(true);
              onSignOut();
            }}
          >
            {leaving ? "Signing out" : "Sign out"}
          </Button>
        }
      />
    </Panel>
  );
}
