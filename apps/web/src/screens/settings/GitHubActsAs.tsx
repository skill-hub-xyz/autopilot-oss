import { useId, useState } from "react";
import { SignedOutError, beginSignIn } from "../../api/client";
import { failureWords } from "../../api/resource";
import type { PersonGitHub } from "../../api/types";
import { Button } from "../../components/Button";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { SaidLine } from "./OwnToken";
import { disconnectGitHub } from "./team-api";
import "./team.css";

/**
 * Settings, Your account: "Autopilot acts as you on GitHub". Sign-in keeps the person's GitHub
 * permission, so that the reviews, merges and pull requests they make here are theirs on GitHub.
 * Connected: as whom, since when, when GitHub last answered as them, and Disconnect. Not
 * connected, or no longer taken by GitHub: one line and Sign in again, which is the normal
 * sign-in. The permission itself never reaches the page. Each person sees only their own.
 */

/** The one line when nothing is kept. */
function offLine(github: PersonGitHub): string {
  if (github.canKeep === "no-permission") {
    return "This install cannot keep it yet: its AWS permissions lack it. An admin applies the change in the install guide.";
  }
  if (github.canKeep === "no-place") return "This install does not keep people's GitHub permission.";
  if (github.state === "sign-in-again") {
    return `GitHub no longer takes the permission Autopilot held${github.login ? ` for ${github.login}` : ""}. Sign in again to connect it.`;
  }
  return "Not connected. Sign in again so that what you do here is yours on GitHub.";
}

export function GitHubActsAs({ github }: { github: PersonGitHub }) {
  const ids = useId();
  const now = useNow();
  const [busy, setBusy] = useState<"disconnecting" | "leaving" | null>(null);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);

  async function disconnect() {
    setBusy("disconnecting");
    setSaid(null);
    try {
      const answer = await disconnectGitHub();
      setSaid({ text: answer.said, bad: false });
    } catch (cause) {
      if (!(cause instanceof SignedOutError)) setSaid({ text: failureWords(cause), bad: true });
    } finally {
      setBusy(null);
    }
  }

  function signInAgain() {
    setBusy("leaving");
    setSaid(null);
    beginSignIn().catch((cause: unknown) => {
      setBusy(null);
      setSaid({ text: failureWords(cause), bad: true });
    });
  }

  const connected = github.state === "connected";
  const canSignIn = !connected && github.canKeep === "yes";
  return (
    <section className="account" aria-labelledby={`${ids}-title`}>
      <h2 className="team__title" id={`${ids}-title`}>
        Autopilot acts as you on GitHub
      </h2>
      <div className="own-token" role="group" aria-labelledby={`${ids}-line`}>
        {connected ? (
          <>
            <div className="connector-field__head">
              <p className="person-row__value" id={`${ids}-line`}>
                As {github.login}
                {github.since !== null && (
                  <>
                    {" · "}
                    <span className="acts-as__since">connected {formatAgo(github.since, now)}</span>
                  </>
                )}
              </p>
              <StatusMark tone="success" label="Connected" />
            </div>
            <span className="caption">Reviews, merges and pull requests you make here are yours on GitHub.</span>
            {github.check !== null && (
              <span className="caption">
                {github.check.ok
                  ? `GitHub answered as you ${formatAgo(github.check.at, now)}.`
                  : `GitHub did not answer as you ${formatAgo(github.check.at, now)}.`}
              </span>
            )}
            <div className="tool-form__actions">
              <Button variant="tertiary" size="compact" disabled={busy !== null} onClick={() => void disconnect()}>
                {busy === "disconnecting" ? "Disconnecting…" : "Disconnect"}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="person-row__value" id={`${ids}-line`}>
              {offLine(github)}
            </p>
            {canSignIn && (
              <div className="tool-form__actions">
                <Button variant="secondary" size="compact" disabled={busy !== null} onClick={signInAgain}>
                  {busy === "leaving" ? "Taking you to GitHub…" : "Sign in again"}
                </Button>
              </div>
            )}
          </>
        )}
        <SaidLine said={said} />
      </div>
    </section>
  );
}
