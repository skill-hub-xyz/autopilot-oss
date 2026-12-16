import { useState } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords } from "../../api/resource";
import { useSignedIn } from "../../api/signed-in";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { Link } from "../../lib/router";
import { ownTokenPath } from "../held";
import { ProofMark, SaidLine, TokenForm, TokenSteps, TokenTest, testLine, useTokenActs } from "../settings/OwnToken";
import { dismissTokenWelcome, isTokenWelcome } from "../settings/team-api";

/**
 * Home's welcome for a person whose tickets run on their own Claude plan and who has no token
 * yet (Team, step 3): one card at the top of Home that says why, gives the two steps, and takes
 * the token right there, with Settings, Your account's own field and Test. Once it is saved, the
 * card is one line that it is set, for the rest of that day, or until Dismiss. Dismissed while
 * there is still none, one quiet line stays, since none of their tickets can start without it.
 * The server says which (TokenWelcome); nothing for anyone the shared token runs.
 */

/** Whether two moments fall on the same day, here. */
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

export function TokenWelcome({ welcome, now }: { welcome: unknown; now: number }) {
  const acts = useTokenActs();
  const role = useSignedIn()?.role ?? "member";
  const [dismissing, setDismissing] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  if (welcome === undefined || !isTokenWelcome(welcome)) return null;
  const { show, token } = welcome;

  async function dismiss() {
    setDismissing(true);
    setFailed(null);
    try {
      // Answered, Home reads again (api/client.ts): the card goes, or becomes the quiet line.
      await dismissTokenWelcome();
    } catch (cause) {
      if (!(cause instanceof SignedOutError)) setFailed(failureWords(cause));
    } finally {
      setDismissing(false);
    }
  }

  const dismissButton = (
    <Button variant="tertiary" size="compact" disabled={dismissing || acts.busy !== null} onClick={() => void dismiss()}>
      {dismissing ? "Dismissing…" : "Dismiss"}
    </Button>
  );
  const failure = failed !== null && (
    <p className="tool-form__error" role="alert">
      {failed}
    </p>
  );

  if (show === "line") {
    return (
      <p className="no-link-line" role="note">
        Your tickets run on your own Claude plan, so none of them starts until you add your Claude token.{" "}
        <Link className="text-link" href={ownTokenPath(role)}>
          Add it in Settings, Your account
        </Link>
      </p>
    );
  }

  if (show === "saved") {
    // The day it was saved only: the next day it has gone by itself.
    if (token.changedAt === null || !sameDay(Date.parse(token.changedAt), now)) return null;
    const test = testLine(token, now);
    return (
      <Card tone="tint">
        <div className="token-welcome__set" role="group" aria-label="Your Claude token">
          <p className="token-welcome__line">
            Your token is set · <span className="token-welcome__last4">ends with ••••{token.last4 ?? ""}</span>
          </p>
          <ProofMark token={token} />
          <div className="tool-form__actions">
            <TokenTest token={token} acts={acts} />
            {dismissButton}
          </div>
        </div>
        {test !== null && <span className="caption">{test}</span>}
        <SaidLine said={acts.said} />
        {failure}
      </Card>
    );
  }

  return (
    <Card tone="tint" title="Add your Claude token" end={dismissButton}>
      <div className="token-welcome">
        <p className="token-welcome__why">Your tickets run on your own Claude plan, so none of them starts until Autopilot has your token.</p>
        <TokenSteps />
        <TokenForm token={token} acts={acts} shortHint />
        <SaidLine said={acts.said} />
        {failure}
      </div>
    </Card>
  );
}
